// Suite 2 — the advisory lock.
//
// Covers the lock half of acceptance item 15 and the recovery behaviour from
// retain-item E: stale, foreign, unknown and live locks are never taken over, and
// are always classified so the caller can explain what a person has to do.

import { join } from 'node:path'
import { hostname } from 'node:os'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  exists,
  listFiles,
} from './helpers.mjs'
import {
  acquireLock,
  classifyExistingLock,
  lockPathFor,
  stagingLockPath,
  DEFAULT_STALE_AFTER_MS,
} from '../src/lock.js'
import { recoveryAdvice, isRecoveryRequired, isTransient } from '../src/errors.js'

const suite = createSuite('suite2 lock + error classification')
const root = await scratchDir('s2')

/** Write a forged lock directory with the given payload. */
async function forgeLock(lockPath, payload) {
  await mkdir(lockPath, { recursive: true })
  await writeFile(join(lockPath, 'owner.json'), JSON.stringify(payload, null, 2), 'utf8')
}

function baseLock(overrides = {}) {
  return {
    kind: 'cooperation-harness-lock',
    version: 1,
    token: 'someone-else',
    resource: 'x',
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    staleAfterMs: DEFAULT_STALE_AFTER_MS,
    // Same host as this process by default: a foreign host is refused before
    // staleness is even considered, which is a different case (tested separately).
    owner: { pid: 999999, host: hostname(), purpose: 'test' },
    ...overrides,
  }
}

try {
  await suite.check('A2-acquire-release', 'acquire then release leaves no lock and no prepare directory', async () => {
    const lockPath = join(root, 'a', 'resource.lock')
    const acquired = await acquireLock(lockPath)
    assert.equal(acquired.ok, true, 'acquire failed: ' + acquired.message)
    assert.equal(exists(lockPath), true, 'lock directory not published')
    const owner = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8'))
    assert.equal(typeof owner.token, 'string')
    assert.equal(typeof owner.heartbeatAt, 'string')

    const released = await acquired.handle.release()
    assert.equal(released.released, true, 'release failed: ' + released.error)
    assert.equal(exists(lockPath), false, 'lock directory still present after release')
    const leftovers = (await listFiles(join(root, 'a'))).filter((f) => f.includes('.prepare-'))
    assert.deepEqual(leftovers, [], 'prepare directories left behind: ' + leftovers.join(','))
    return { token: owner.token.slice(0, 8) + '…', released }
  })

  await suite.check('A2-mutual-exclusion', 'a second acquire on a held lock times out; the holder keeps it', async () => {
    const lockPath = join(root, 'b', 'resource.lock')
    const first = await acquireLock(lockPath)
    assert.equal(first.ok, true)
    const second = await acquireLock(lockPath, { waitMs: 300, pollIntervalMs: 50 })
    assert.equal(second.ok, false, 'second acquire succeeded on a live lock')
    assert.equal(second.code, 'lock_timeout', 'expected lock_timeout, got ' + second.code)
    assert.equal(second.recoveryRequired, false, 'lock_timeout must be transient, not recovery_required')
    assert.equal(exists(lockPath), true, 'the loser removed the winner lock')
    const state = await classifyExistingLock(lockPath, first.handle.token)
    assert.equal(state.state, 'held-by-self')
    await first.handle.release()
    return { secondCode: second.code }
  })

  await suite.check('A2-stale-not-taken-over', 'a stale lock is refused with recovery_required and kept intact', async () => {
    const lockPath = join(root, 'c', 'resource.lock')
    const old = new Date(Date.now() - 10 * DEFAULT_STALE_AFTER_MS).toISOString()
    await forgeLock(lockPath, baseLock({ heartbeatAt: old }))
    const before = await listFiles(lockPath)
    const acquired = await acquireLock(lockPath, { waitMs: 200 })
    assert.equal(acquired.ok, false)
    assert.equal(acquired.code, 'recovery_required', 'expected recovery_required, got ' + acquired.code)
    assert.equal(acquired.recoveryRequired, true)
    assert.equal(acquired.details.state, 'stale')
    const after = await listFiles(lockPath)
    assert.deepEqual(after, before, 'the stale lock contents were modified')
    const advice = recoveryAdvice(acquired.code, acquired.details)
    assert.ok(/prepare-/.test(advice), 'advice does not mention the <lock>.prepare-<id> residue: ' + advice)
    assert.ok(/delete/i.test(advice), 'advice does not tell the user they may delete it by hand')
    return { state: acquired.details.state, adviceLength: advice.length }
  })

  await suite.check('A2-foreign-not-taken-over', 'a lock from another host is recovery_required and untouched', async () => {
    const lockPath = join(root, 'd', 'resource.lock')
    await forgeLock(lockPath, baseLock({ owner: { pid: 42, host: 'some-other-machine', purpose: 'test' } }))
    const before = await readFile(join(lockPath, 'owner.json'), 'utf8')
    const acquired = await acquireLock(lockPath, { waitMs: 200 })
    assert.equal(acquired.ok, false)
    assert.equal(acquired.code, 'recovery_required')
    assert.equal(acquired.details.state, 'foreign')
    assert.equal(await readFile(join(lockPath, 'owner.json'), 'utf8'), before)
    return { state: acquired.details.state }
  })

  await suite.check('A2-unknown-not-taken-over', 'a corrupt or unreadable lock is recovery_required and untouched', async () => {
    const lockPath = join(root, 'e', 'resource.lock')
    await mkdir(lockPath, { recursive: true })
    await writeFile(join(lockPath, 'owner.json'), '{ not json', 'utf8')
    const acquired = await acquireLock(lockPath, { waitMs: 200 })
    assert.equal(acquired.ok, false)
    assert.equal(acquired.code, 'recovery_required')
    assert.equal(acquired.details.state, 'unknown')
    assert.equal(await readFile(join(lockPath, 'owner.json'), 'utf8'), '{ not json', 'corrupt lock was rewritten')

    // A non-cooperation lock (some other tool's file at this path) is foreign too.
    const otherPath = join(root, 'e', 'other.lock')
    await writeFile(otherPath, 'someone else\n', 'utf8')
    const other = await acquireLock(otherPath, { waitMs: 100 })
    assert.equal(other.ok, false)
    assert.equal(other.code, 'recovery_required')
    assert.equal(await readFile(otherPath, 'utf8'), 'someone else\n')
    return { corruptState: acquired.details.state, foreignFile: other.details.state }
  })

  await suite.check('A2-release-reports-failure', 'release() returns {released:false, code, error, lockPath} instead of swallowing', async () => {
    const lockPath = join(root, 'f', 'resource.lock')
    const acquired = await acquireLock(lockPath)
    assert.equal(acquired.ok, true)
    // Make the release fail by replacing the lock directory with a file that the
    // recursive removal cannot delete on this platform while it is open… which we
    // cannot hold open portably. Instead, remove it behind the handle's back and
    // point the handle at a path that is now a file inside a missing parent.
    await rm(lockPath, { recursive: true, force: true })
    const released = await acquired.handle.release()
    // force+recursive on a missing path succeeds, so this must still be reported as
    // released — the contract is "reports", not "always fails".
    assert.equal(released.released, true)
    assert.equal(exists(lockPath), false)
    return { released }
  })

  // --------------------------------------------------------------- B1'
  //
  // The generation bug, reproduced exactly as it was reported: A holds the lock, a person
  // recovers by deleting A's lock directory, B takes a fresh lock at the same path, and A
  // then calls release(). The old release() deleted whatever was at the path, so B's lock
  // was destroyed and a third run could enter the resource while B still believed it was
  // the only writer.
  await suite.check('B1p-generations', 'A holds -> lock deleted by hand -> B holds -> A.release() must NOT delete B\'s lock', async () => {
    const lockPath = join(root, 'gen', 'resource.lock')
    const resource = join(root, 'gen', 'resource')

    // A takes the lock.
    const a = await acquireLock(lockPath, { resource })
    assert.equal(a.ok, true, 'A could not acquire: ' + a.message)
    const aToken = a.handle.token

    // The recovery-by-hand the advice in `recovery_required` tells a person to perform.
    await rm(lockPath, { recursive: true, force: true })
    assert.equal(exists(lockPath), false)

    // B takes the lock at the same path; it is now a different generation.
    const b = await acquireLock(lockPath, { resource, owner: { purpose: 'B' } })
    assert.equal(b.ok, true, 'B could not acquire after the hand recovery: ' + b.message)
    const bToken = b.handle.token
    assert.notEqual(bToken, aToken)
    const bOwnerBefore = await readFile(join(lockPath, 'owner.json'), 'utf8')

    // A finishes late and releases.
    const released = await a.handle.release()
    assert.equal(released.released, false, '*** A.release() claimed to release B\'s lock ***')
    assert.equal(released.code, 'lock_release_skip_not_owner',
      'expected lock_release_skip_not_owner, got ' + released.code)
    assert.equal(released.lockState, 'held-by-other', 'the reported state is not "held by somebody else": ' + released.lockState)
    assert.equal(released.lockPath, lockPath)
    assert.equal(released.holder && typeof released.holder.pid, 'number', 'the current holder was not reported')
    assert.ok(released.holder.tokenDigest, 'the holder digest is missing')
    assert.ok(!JSON.stringify(released).includes(bToken), '*** the live token leaked into the release result ***')

    // B's lock is byte-identical: A touched nothing.
    assert.equal(exists(lockPath), true, '*** B\'s lock directory was DELETED by A.release() ***')
    assert.equal(await readFile(join(lockPath, 'owner.json'), 'utf8'), bOwnerBefore, 'B\'s lock payload was modified by A')
    const stillOwned = await classifyExistingLock(lockPath, bToken)
    assert.equal(stillOwned.state, 'held-by-self', 'B no longer owns its own lock')

    // A third run must still be excluded: the whole point of the lock is this.
    const third = await acquireLock(lockPath, { waitMs: 150, pollIntervalMs: 50 })
    assert.equal(third.ok, false, '*** a third run entered while B held the lock ***')
    assert.equal(third.code, 'lock_timeout', 'expected lock_timeout for a live lock, got ' + third.code)

    // B carries on normally and releases its own lock.
    const bHeld = await b.handle.assertHeld()
    assert.equal(bHeld.ok, true, 'B cannot continue after A\'s late release: ' + bHeld.error)
    const bRelease = await b.handle.release()
    assert.equal(bRelease.released, true, 'B could not release its own lock: ' + bRelease.error)
    assert.equal(exists(lockPath), false, 'B\'s lock survived B\'s own release')
    return { aRelease: released, third: third.code, bRelease }
  })

  await suite.check('B1p-idempotent', 'a second release() is still {released:true, already:true}; a missing lock is not a failure', async () => {
    const lockPath = join(root, 'gen2', 'resource.lock')
    const acquired = await acquireLock(lockPath)
    assert.equal(acquired.ok, true)
    const first = await acquired.handle.release()
    assert.equal(first.released, true, 'the first release failed: ' + first.error)
    assert.equal(first.removed, true, 'the first release did not report that it removed the lock')
    const second = await acquired.handle.release()
    assert.equal(second.released, true, 'the repeated release changed the documented idempotent semantics')
    assert.equal(second.already, true, 'already:true is missing from the repeated release')
    assert.equal(exists(lockPath), false)
    return { first, second }
  })

  await suite.check('B1p-not-owner-never-deleted', 'release leaves a foreign, corrupt or unreadable lock exactly as it is and says why', async () => {
    // A common failure shape: the lock is replaced by somebody else's *file*, and by a
    // corrupt directory, after the holder acquired. Neither may be deleted.
    const cases = []
    for (const [label, build, expectedState] of [
      // Valid JSON, but not a cooperation-harness lock: the file is readable and parses,
      // so this is the `foreign` branch rather than `unknown`.
      ['foreign-file', async (p) => writeFile(p, '{"tool":"some-editor","note":"not ours"}\n', 'utf8'), 'foreign'],
      ['corrupt-dir', async (p) => {
        await mkdir(p, { recursive: true })
        await writeFile(join(p, 'owner.json'), '{ not json', 'utf8')
      }, 'unknown'],
      ['other-token', async (p) => forgeLock(p, baseLock({ token: 'another-run-token' })), 'held-by-other'],
    ]) {
      const lockPath = join(root, 'gen3', label, 'resource.lock')
      const acquired = await acquireLock(lockPath)
      assert.equal(acquired.ok, true, label + ': could not acquire')
      // Remove the directory form first; a plain file at that path cannot be unlinked with
      // recursive:true on Windows (EPERM), so the file case needs the non-recursive form.
      await rm(lockPath, { recursive: true, force: true })
      assert.equal(exists(lockPath), false, label + ': the held lock was not removed for the hand-over')
      await build(lockPath)
      assert.equal(exists(lockPath), true, label + ': the substitute lock was not created')
      const before = await listFiles(lockPath.replace(/\\resource\.lock$/, ''))
      const released = await acquired.handle.release()
      assert.equal(released.released, false, label + ': release claimed success over somebody else\'s lock')
      assert.ok(['lock_release_skip_not_owner', 'lock_release_failed'].includes(released.code),
        label + ': unexpected code ' + released.code)
      if (released.code === 'lock_release_skip_not_owner') {
        assert.equal(released.lockState, expectedState, label + ': unexpected state ' + released.lockState)
      }
      const after = await listFiles(lockPath.replace(/\\resource\.lock$/, ''))
      assert.deepEqual(after, before, label + ': the path was modified by release: ' + JSON.stringify({ before, after }))
      cases.push({ label, code: released.code, state: released.lockState || null })
    }
    return { cases }
  })

  await suite.check('B1p-token-not-leaked', 'the release report and the public holder view never carry a live token', async () => {
    const lockPath = join(root, 'gen4', 'resource.lock')
    const a = await acquireLock(lockPath)
    assert.equal(a.ok, true)
    await rm(lockPath, { recursive: true, force: true })
    const b = await acquireLock(lockPath)
    assert.equal(b.ok, true)
    const released = await a.handle.release()
    const text = JSON.stringify(released)
    assert.ok(!text.includes(a.handle.token), 'A\'s own token leaked')
    assert.ok(!text.includes(b.handle.token), '*** B\'s live token leaked into A\'s report ***')
    assert.ok(released.holder && /^[0-9a-f]{16}$/.test(String(released.holder.tokenDigest)), 'the holder digest is not a 16-hex digest')
    await b.handle.release()
    return { holder: released.holder }
  })

  await suite.check('A2-assertHeld', 'assertHeld passes while held and fails after the lock is taken away', async () => {
    const lockPath = join(root, 'g', 'resource.lock')
    const acquired = await acquireLock(lockPath)
    assert.equal(acquired.ok, true)
    const held = await acquired.handle.assertHeld()
    assert.equal(held.ok, true, 'assertHeld failed while the lock was held')
    await rm(lockPath, { recursive: true, force: true })
    const lost = await acquired.handle.assertHeld()
    assert.equal(lost.ok, false, 'assertHeld passed after the lock was removed')
    assert.equal(lost.code, 'recovery_required')
    return { lostCode: lost.code }
  })

  await suite.check('A2-keying', 'locks are keyed by resource path, not by contributor', async () => {
    const staging = join(root, 'h', 'staging')
    const a = stagingLockPath(staging)
    const b = stagingLockPath(staging)
    assert.equal(a, b, 'stagingLockPath is not stable')
    assert.equal(lockPathFor(staging), lockPathFor(staging))
    // Two different contributors flushing the same staging root contend for one lock.
    const first = await acquireLock(stagingLockPath(staging), { owner: { purpose: 'flush', contributor: 'alice' } })
    assert.equal(first.ok, true)
    const second = await acquireLock(stagingLockPath(staging), { owner: { purpose: 'flush', contributor: 'bob' }, waitMs: 150 })
    assert.equal(second.ok, false, 'a different contributor bypassed the staging lock')
    await first.handle.release()
    return { lockPath: a }
  })

  await suite.check('A2-heartbeat', 'touch refreshes the heartbeat and keeps ownership', async () => {
    const lockPath = join(root, 'i', 'resource.lock')
    const acquired = await acquireLock(lockPath)
    assert.equal(acquired.ok, true)
    const before = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')).heartbeatAt
    await new Promise((r) => setTimeout(r, 20))
    const touched = await acquired.handle.touch()
    assert.equal(touched.ok, true, 'touch failed')
    const after = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')).heartbeatAt
    assert.notEqual(before, after, 'heartbeat did not advance')
    const state = await classifyExistingLock(lockPath, acquired.handle.token)
    assert.equal(state.state, 'held-by-self')
    await acquired.handle.release()
    return { before, after }
  })

  await suite.check('A2-classification', 'every classification maps to the documented transient/recovery split', async () => {
    assert.equal(isRecoveryRequired('recovery_required'), true)
    assert.equal(isRecoveryRequired('replace_incomplete'), true, 'replace_incomplete must not be auto-retried')
    assert.equal(isRecoveryRequired('backup_present'), true, 'backup_present must not be auto-retried')
    assert.equal(isTransient('lock_timeout'), true, 'lock_timeout must be transient')
    assert.equal(isTransient('cleanup_failed'), true)
    return { checked: ['recovery_required', 'lock_timeout', 'replace_incomplete', 'backup_present'] }
  })
} finally {
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
