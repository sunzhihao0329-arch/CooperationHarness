// Advisory mutex keyed by the resource being changed.
//
// What this lock is:
//   * keyed by the normalized path of the resource (target root, manifest,
//     staging root), never by contributor — two contributors writing one staging
//     folder contend for the same lock, which is the property that matters;
//   * published atomically: a private directory is filled with the owner and
//     heartbeat, then renamed onto the lock path in one step. A reader therefore
//     never sees a half-written lock;
//   * honest about what it cannot know. When an existing lock is stale, belongs to
//     another host, cannot be read, or may belong to a live process, this returns
//     `recovery_required` and keeps the evidence. It never takes the lock over,
//     never renames somebody else's token away, and never deletes it.
//   * symmetric on the way out. `release()` re-reads the token and removes ONLY a lock
//     that is still this handle's own; a lock that has since been replaced by another
//     run is left in place and reported. See the long comment on `release()` for the
//     generation bug this prevents and for the window it does not close.
//
// What it is not: a guarantee. It does not stop a person, an editor, or another
// plugin from writing the same files. It only keeps two runs of *this* plugin from
// interleaving, which is the failure mode that loses data in practice.
//
// `withLock` and `treeHashOf` from an earlier attempt are deliberately absent.

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { hostname } from 'node:os'

import { failure } from './errors.js'

/**
 * Fault-injection seam, test-visible only.
 *
 * Null unless a suite sets it; nothing in `src/` assigns it. It can only make an
 * operation FAIL — returning a truthy value turns into a thrown error — so it can never
 * manufacture a success that would not otherwise have happened.
 */
let lockFaultInjector = null

/** Test-only. Returns the previous injector so a suite can restore it. */
export function setLockFaultInjector(injector) {
  const previous = lockFaultInjector
  if (injector !== null && typeof injector !== 'function') {
    throw new TypeError('lock fault injector must be a function or null')
  }
  lockFaultInjector = injector
  return previous
}

async function injectLockFault(point, context) {
  if (typeof lockFaultInjector !== 'function') return null
  const result = await lockFaultInjector(point, context)
  return result ? String(result) : null
}

export const LOCK_KIND = 'cooperation-harness-lock'
export const LOCK_VERSION = 1
export const DEFAULT_STALE_AFTER_MS = 30 * 60 * 1000

/**
 * How long a caller waits for a lock somebody else legitimately holds.
 *
 * The invariant this value has to satisfy: **the wait budget must be at least as long as
 * the longest legitimate critical section**, otherwise the second caller gives up on a
 * holder that is working perfectly normally and gets `lock_timeout` instead of simply
 * taking its turn.
 *
 * It was 5000 ms, and that violated the invariant. Measured on this machine, a single
 * `flushStaged()` holds the staging lock for **6.4–7.1 s** on an idle machine (three
 * consecutive runs: 6888/7148/6397 ms) — already past 5 s before anything competes for
 * the disk. Under the load of a full suite run the same call takes **19–23 s** (suite8's
 * own per-check diagnostics: `check=E1-flush ... gitOps=5 ms=19075` and `ms=22906`).
 * A deterministic probe confirmed the consequence: holding the lock for 7 s and calling
 * `flushStaged()` with no explicit wait returns `lock_timeout` at exactly 5017 ms, even
 * though the holder was going to release 2 s later.
 *
 * That is not a lock doing its job; it is a lock that cannot be used by two ordinary
 * sequential calls. Two DSH instances (desktop + headless) staging or flushing at the
 * same time is a normal situation, and the later one was guaranteed to fail.
 *
 * 120000 ms is chosen to be comfortably larger than every critical section measured here
 * (23 s worst observed) — a factor of about five, which leaves room for a slower disk or
 * a machine under load without reaching the point where waiting is indistinguishable from
 * hanging. It stays far below `DEFAULT_STALE_AFTER_MS` (30 min), so a dead holder is still
 * classified `recovery_required` and never waited on: waiting only ever happens for a
 * lock whose heartbeat says its owner is alive.
 *
 * This does not add retries and does not soften the failure: when the budget expires the
 * caller still gets a structured `lock_timeout` that says nothing was written. Only the
 * budget changed.
 */
export const DEFAULT_WAIT_MS = 120000
const POLL_INTERVAL_MS = 100

/**
 * Normalize a resource path into a stable key.
 *
 * Case is folded and separators are unified because Windows treats the same directory
 * as the same resource regardless of how it was spelled; a lock keyed on spelling
 * would let two spellings of one root run at once.
 */
function resourceKey(resourcePath) {
  return resolve(String(resourcePath)).replace(/\\/g, '/').toLowerCase()
}

/** Directory that holds every lock this plugin takes, created beside the resource. */
export const LOCK_DIR_NAME = '.cooperation-harness-locks'

/**
 * The lock that guards one resource (a skill root, a manifest, a staging root).
 *
 * The lock path must NEVER be the resource path itself. An earlier version returned
 * `resolve(resourcePath)`, so the lock for a skill root *was* the skill root; since
 * release() removes the lock directory recursively, finishing a pull deleted the
 * skills it had just written. The two are now separate by construction: the lock lives
 * in a sibling directory named after a digest of the normalized resource path, so no
 * amount of deleting on the lock can touch the resource.
 *
 * Being a sibling (rather than a child) also means a lock exists for a root that does
 * not exist yet, which is the first-pull case.
 */
export function lockPathFor(resourcePath) {
  const normalized = resourceKey(resourcePath)
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
  return join(dirname(normalized), LOCK_DIR_NAME, digest + '.lock')
}

/**
 * Refuse to ever release a path that is (or contains, or is contained by) a protected
 * resource. This is the last line of defence for B1: even a future mistake in the
 * lock-path derivation cannot turn release into "delete the user's skills".
 */
export function isSafeLockPath(lockPath, protectedResources = []) {
  const normalized = resourceKey(lockPath)
  if (normalized === '/') return { ok: false, error: 'refusing to treat the filesystem root as a lock path' }
  for (const resource of protectedResources) {
    if (!resource) continue
    const target = resourceKey(resource)
    if (normalized === target) {
      return { ok: false, error: 'the lock path equals a protected resource: ' + lockPath }
    }
    if (normalized.startsWith(target + '/')) {
      return { ok: false, error: 'the lock path is inside a protected resource: ' + lockPath }
    }
    if (target.startsWith(normalized + '/')) {
      return { ok: false, error: 'the lock path contains a protected resource: ' + lockPath }
    }
  }
  return { ok: true }
}

/**
 * The lock file for the staging area; stage and flush must agree on this one name.
 * Derived by the same rule as every other lock, so it can never coincide with the
 * staging tree it protects.
 */
export function stagingLockPath(stagingRoot) {
  return lockPathFor(stagingRoot)
}

/** Salted hash of a token, so a snapshot can prove ownership without storing the token. */
export function tokenDigest(token) {
  return createHash('sha256').update('cooperation-harness-lock:' + String(token), 'utf8').digest('hex').slice(0, 16)
}

/** Age of the lock's heartbeat; infinity when it carries no usable date. */
function heartbeatMs(payload) {
  const parsed = Date.parse(String(payload?.heartbeatAt || ''))
  return Number.isFinite(parsed) ? Date.now() - parsed : Number.POSITIVE_INFINITY
}

/**
 * Read the lock's payload.
 *
 * The published lock is a *directory* holding `owner.json`, so the payload is read
 * from the file inside it. A plain file at the lock path is somebody else's lock —
 * the path is a public name and any tool may have created it — so it is read as-is
 * and classified as `foreign` by its missing `kind`. A directory with no
 * `owner.json` is a lock whose publication did not complete.
 */
async function readLockPayload(lockPath) {
  try {
    const info = await stat(String(lockPath))
    if (info.isDirectory()) {
      const raw = await readFile(join(String(lockPath), 'owner.json'), 'utf8')
      return { ok: true, raw, form: 'directory' }
    }
    const raw = await readFile(String(lockPath), 'utf8')
    return { ok: true, raw, form: 'file' }
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: false, missing: true, error: String(error.message || error) }
    }
    return { ok: false, error: String(error.message || error) }
  }
}

/**
 * Assign an existing lock to one of five classes.
 * Only `absent` and `held-by-self` are safe to continue from.
 */
export async function classifyExistingLock(lockPath, selfToken) {
  if (!existsSync(lockPath)) return { state: 'absent' }
  const prepareDir = String(lockPath) + '.prepare-' + String(selfToken || 'unknown')
  const read = await readLockPayload(lockPath)
  if (!read.ok) {
    return {
      state: 'unknown',
      lockPath,
      prepareDir,
      reason: 'lock exists but cannot be read: ' + read.error,
    }
  }
  let payload
  try {
    payload = JSON.parse(read.raw)
  } catch {
    return { state: 'unknown', lockPath, prepareDir, reason: 'lock exists but is not valid JSON' }
  }
  if (!payload || payload.kind !== LOCK_KIND) {
    return { state: 'foreign', lockPath, prepareDir, payload, reason: 'lock is not a cooperation-harness lock' }
  }

  if (payload.token === selfToken) {
    return { state: 'held-by-self', lockPath, prepareDir, payload }
  }
  const owner = payload.owner || {}
  if (owner.host && hostname() && owner.host !== hostname()) {
    return {
      state: 'foreign',
      lockPath,
      prepareDir,
      payload,
      reason: 'lock was taken on another host (' + owner.host + '); its liveness cannot be judged from here',
    }
  }
  if (typeof payload.heartbeatAt !== 'string' || !Number.isFinite(Date.parse(payload.heartbeatAt))) {
    return { state: 'unknown', lockPath, prepareDir, payload, reason: 'lock has no usable heartbeat' }
  }
  const staleAfter = Number.isFinite(payload.staleAfterMs) ? payload.staleAfterMs : DEFAULT_STALE_AFTER_MS
  if (heartbeatMs(payload) > staleAfter) {
    return {
      state: 'stale',
      lockPath,
      prepareDir,
      payload,
      reason: 'lock heartbeat is older than ' + staleAfter + ' ms',
    }
  }
  return { state: 'held-by-live-owner', lockPath, prepareDir, payload }
}

/**
 * The holder information a release may report, with the token itself omitted.
 *
 * The token is the secret that proves ownership; printing it in a report would let
 * anything that reads the report act as the owner. Everything a person needs in order
 * to decide what to do (which host, which process, when) is kept.
 */
function publicHolder(payload) {
  if (!payload || typeof payload !== 'object') return null
  const owner = payload.owner && typeof payload.owner === 'object' ? payload.owner : {}
  return {
    host: typeof owner.host === 'string' ? owner.host : null,
    pid: typeof owner.pid === 'number' ? owner.pid : null,
    purpose: typeof owner.purpose === 'string' ? owner.purpose : null,
    contributor: typeof owner.contributor === 'string' ? owner.contributor : null,
    createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : null,
    heartbeatAt: typeof payload.heartbeatAt === 'string' ? payload.heartbeatAt : null,
    tokenDigest: typeof payload.token === 'string' ? tokenDigest(payload.token) : null,
  }
}

/**
 * Read what is at the lock path right now, without classifying it against a live owner.
 *
 * `release()` needs one question answered — "is this still MY lock?" — and it must be
 * answered from the disk at that moment rather than from anything remembered. The five
 * answers below are deliberately distinct, because three of them are reasons NOT to
 * delete and one of them is a reason to delete:
 *
 *   absent            nothing is there; release has nothing to do
 *   held-by-self      the token on disk is this handle's — safe to remove
 *   held-by-other     a valid cooperation-harness lock with another token
 *   foreign           not a cooperation-harness lock at all
 *   unknown           present but not readable as one (corrupt, half-published, locked)
 *
 * A read error and absence are kept apart on purpose: `ENOENT` means "gone", anything
 * else means "it is there and I cannot see inside it", which must never be treated as
 * permission to remove it.
 */
export async function describeCurrentLock(lockPath, selfToken) {
  const read = await readLockPayload(lockPath)
  if (!read.ok) {
    if (read.missing) return { state: 'absent' }
    return { state: 'unknown', writeError: read.error }
  }
  let payload
  try {
    payload = JSON.parse(read.raw)
  } catch {
    return { state: 'unknown', reason: 'the lock payload is not valid JSON' }
  }
  if (!payload || payload.kind !== LOCK_KIND) {
    return { state: 'foreign', reason: 'the lock is not a cooperation-harness lock' }
  }
  const holder = publicHolder(payload)
  if (typeof payload.token === 'string' && payload.token === String(selfToken)) {
    return { state: 'held-by-self', holder }
  }
  return { state: 'held-by-other', holder }
}

/**
 * Acquire the lock for one resource.
 *
 * Resolves to `{ ok: true, handle }` or a failure carrying one of
 * `recovery_required` (kept evidence, do not retry) or `lock_timeout` (transient).
 * An existing lock is never removed or renamed here.
 */
export async function acquireLock(lockPath, options = {}) {
  const {
    owner = {},
    waitMs = DEFAULT_WAIT_MS,
    staleAfterMs = DEFAULT_STALE_AFTER_MS,
    pollIntervalMs = POLL_INTERVAL_MS,
    now = () => new Date(),
    // The resource this lock protects, and anything else release() must never touch.
    // They are recorded on the handle so release() can refuse a dangerous deletion.
    resource = null,
    protectedResources = [],
  } = options
  const path = String(lockPath)
  const selfToken = randomUUID()
  const prepareDir = path + '.prepare-' + selfToken
  const deadline = Date.now() + Math.max(0, waitMs)

  // Refuse to even take a lock whose release could delete a protected resource.
  const safe = isSafeLockPath(path, [resource, ...protectedResources].filter(Boolean))
  if (!safe.ok) {
    return failure('recovery_required', 'unsafe lock path: ' + safe.error, { lockPath: path, prepareDir })
  }

  for (;;) {
    const existing = await classifyExistingLock(path, selfToken)
    if (existing.state === 'held-by-self') {
      return {
        ok: true,
        handle: makeHandle({ path, token: selfToken, prepareDir, now, payload: existing.payload, resource, protectedResources }),
      }
    }
    if (existing.state === 'stale' || existing.state === 'foreign' || existing.state === 'unknown' ||
        existing.state === 'held-by-live-owner') {
      // A live owner is waited for; the other three are not retried at all.
      if (existing.state === 'held-by-live-owner' && Date.now() < deadline) {
        await sleep(pollIntervalMs)
        continue
      }
      return failure(
        existing.state === 'held-by-live-owner' ? 'lock_timeout' : 'recovery_required',
        (existing.state === 'held-by-live-owner'
          ? 'another run still holds the lock: '
          : 'the lock needs a person to inspect it: ') + (existing.reason || existing.state),
        {
          lockPath: path,
          state: existing.state,
          prepareDir,
          ...(existing.payload ? { existing: existing.payload } : {}),
        },
      )
    }

    // Absent: build the token privately, write it completely, then publish it with a
    // single rename. A reader sees either no lock or a complete one.
    const payload = {
      kind: LOCK_KIND,
      version: LOCK_VERSION,
      token: selfToken,
      resource: path,
      createdAt: now().toISOString(),
      heartbeatAt: now().toISOString(),
      staleAfterMs,
      owner: {
        pid: typeof process.pid === 'number' ? process.pid : null,
        host: hostname(),
        ...owner,
      },
    }
    try {
      await mkdir(dirname(path), { recursive: true })
      await rm(prepareDir, { recursive: true, force: true })
      await mkdir(prepareDir, { recursive: true })
      await writeFile(join(prepareDir, 'owner.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8')
      // `rename` onto an existing directory fails on Windows and on POSIX the target
      // must be empty, so this is a compare-and-swap: if somebody else published
      // first, we lost the race and loop back to classification.
      await rename(prepareDir, path)
    } catch (error) {
      // Losing the race is ordinary. Anything else is reported, not swallowed, and
      // the private directory is cleaned up because nobody can have seen it.
      await rm(prepareDir, { recursive: true, force: true }).catch(() => {})
      const code = error && error.code
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EACCES' || code === 'EISDIR') {
        if (Date.now() < deadline) {
          await sleep(pollIntervalMs)
          continue
        }
        return failure('lock_timeout', 'could not publish the lock before the wait expired', {
          lockPath: path,
          prepareDir,
        })
      }
      return failure('recovery_required', 'could not publish the lock: ' + String(error.message || error), {
        lockPath: path,
        prepareDir,
      })
    }

    // The rename succeeded. Re-read to make sure the token on disk is ours — a
    // rename replaces only when the target is absent, so this is belt and braces.
    const confirmed = await classifyExistingLock(path, selfToken)
    if (confirmed.state !== 'held-by-self') {
      return failure('recovery_required', 'lock published but ownership could not be confirmed', {
        lockPath: path,
        prepareDir,
        state: confirmed.state,
      })
    }
    return { ok: true, handle: makeHandle({ path, token: selfToken, prepareDir, now, payload, resource, protectedResources }) }
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/**
 * The object returned to callers. `assertHeld()` is what a destructive step calls
 * immediately before it starts; `release()` reports rather than swallows.
 */
function makeHandle({ path, token, prepareDir, now, payload, resource = null, protectedResources = [] }) {
  let released = false
  return {
    path,
    token,
    prepareDir,
    payload,
    resource,
    protectedResources,
    get released() {
      return released
    },
    /**
     * Verify the lock is still ours right before a destructive step. A lock that
     * was replaced or removed by somebody else would mean two writers; the caller
     * must stop rather than continue and corrupt the tree.
     */
    async assertHeld() {
      if (released) {
        return failure('recovery_required', 'the lock was already released', { lockPath: path })
      }
      const state = await classifyExistingLock(path, token)
      if (state.state === 'held-by-self') return { ok: true }
      return failure(
        'recovery_required',
        'the lock is no longer held by this run (' + state.state + '); refusing to continue',
        { lockPath: path, state: state.state },
      )
    },

    /** Refresh the heartbeat so another run does not misread us as stale. */
    async touch() {
      if (released) return { ok: false, code: 'recovery_required', error: 'the lock was already released' }
      const refreshed = {
        ...payload,
        heartbeatAt: now().toISOString(),
      }
      try {
        await writeFile(join(path, 'owner.json'), JSON.stringify(refreshed, null, 2) + '\n', 'utf8')
        return { ok: true }
      } catch (error) {
        return { ok: false, code: 'lock_release_failed', error: String(error.message || error), lockPath: path }
      }
    },
    /**
     * Release the lock. Returns `{ released, code?, error?, lockPath }` — an error is
     * reported to the caller, never discarded, because a lock left behind blocks
     * every later run.
     *
     * B1' — ownership is VERIFIED, not assumed. `isSafeLockPath` only proves the path
     * is not a protected resource; it says nothing about *whose* lock is sitting there
     * right now. The sequence that broke it: run A takes the lock, a person recovers by
     * deleting A's lock directory, run B takes a fresh lock at the same path, and A's
     * late `release()` deleted B's lock. A third run could then enter the resource while
     * B believed it was the only writer.
     *
     * So the current payload is read and its token compared with this handle's before
     * anything is removed. A lock that is gone, carries another token, cannot be read,
     * or is not a cooperation-harness lock is LEFT EXACTLY AS IT IS and reported as
     * `lock_release_skip_not_owner` with whatever is known about the holder.
     *
     * What this is not: an atomic compare-and-delete. Between the read and the `rm()`
     * another process can publish its lock at the same path, and that lock would then
     * be removed by the `rm()` that follows. The window is two filesystem calls wide
     * and no portable primitive on Windows closes it (there is no compare-and-delete,
     * and the only atomic publish available — `rename` onto a missing name — is already
     * used by `acquireLock`). It is far narrower than the bug it replaces, which had no
     * check at all, but it is real and it is written down rather than claimed away.
     */
    async release() {
      if (released) return { released: true, already: true, lockPath: path }
      released = true
      // B1 guard: never delete anything that is, contains, or sits inside a resource
      // this lock exists to protect. A violation is reported, not silently skipped.
      const safe = isSafeLockPath(path, [resource, ...protectedResources].filter(Boolean))
      if (!safe.ok) {
        return {
          released: false,
          code: 'lock_release_failed',
          error: 'refused to release: ' + safe.error,
          lockPath: path,
        }
      }
      try {
        // The injectable point sits before the real removal, so a suite can force the
        // "release failed" outcome without a real locked file — which this machine could
        // not construct. It can only fail, never succeed.
        const fault = await injectLockFault('release', { lockPath: path, resource })
        if (fault) {
          return { released: false, code: 'lock_release_failed', error: fault, lockPath: path }
        }

        // Read before delete: whose lock is this now?
        const snapshot = await describeCurrentLock(path, token)
        const skip = (reason, extra = {}) => ({
          released: false,
          code: 'lock_release_skip_not_owner',
          skipReason: reason,
          error: reason + (snapshot.state === 'absent' ? '' : '; the lock at ' + path + ' was left untouched'),
          lockPath: path,
          lockState: snapshot.state,
          ...(snapshot.holder ? { holder: snapshot.holder } : {}),
          ...extra,
        })

        if (snapshot.writeError) {
          // The lock path exists but could not be read (locked file, permissions), so
          // ownership cannot be proven. Deleting it would be a guess.
          return {
            released: false,
            code: 'lock_release_failed',
            error: 'could not read the lock to confirm ownership: ' + snapshot.writeError,
            lockPath: path,
          }
        }
        if (snapshot.state === 'absent') {
          // Somebody already removed it (the recovery-by-hand case). Nothing to delete:
          // there is no lock of ours any more, and nothing of anybody else's either.
          return { released: true, lockPath: path, removed: false, alreadyGone: true }
        }
        if (snapshot.state !== 'held-by-self') {
          return skip(
            'the lock no longer belongs to this run (' + snapshot.state +
            (snapshot.holder && snapshot.holder.pid ? ', now held by pid ' + snapshot.holder.pid : '') +
            '), so it was not deleted',
          )
        }

        // `force: true` makes a *missing* path succeed silently, which is correct — a
        // lock somebody already removed is not this run's problem. What must never be
        // silent is a path that is still there afterwards, so existence is checked
        // rather than inferred from the absence of a thrown error.
        await rm(path, { recursive: true, force: true })
        await rm(prepareDir, { recursive: true, force: true }).catch(() => {})
        if (existsSync(path)) {
          return {
            released: false,
            code: 'lock_release_failed',
            error: 'the lock path still exists after it was removed',
            lockPath: path,
          }
        }
        return { released: true, lockPath: path, removed: true }
      } catch (error) {
        return {
          released: false,
          code: 'lock_release_failed',
          error: String(error.message || error),
          lockPath: path,
        }
      }
    },
  }
}
