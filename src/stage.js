// Local staging for knowledge the model judges worth keeping.
// Nothing here touches Git: this module writes candidate documents to a local
// staging folder so the nightly flush can score and upload them later.
//
// Two properties keep the staged copy safe while it is being written:
//
//   * a document appears under its final name only after it is complete — it is
//     written to a process-private temporary name and renamed into place, so a
//     concurrent flush can never see half a file, and two captures in the same
//     second never overwrite each other;
//   * the temporary name is outside the set `listStaged` reports, so a partially
//     written document is invisible rather than uploaded in truncated form.
//
// The lock belongs to the staging root and is shared with flush (see
// stagingLockPath). Every return path releases it and consumes the result.

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

import { acquireLock, stagingLockPath } from './lock.js'
import { recoveryAdvice } from './errors.js'

/** Prefix of the file being written; `listStaged` skips anything that is not a `.md`. */
export const TEMP_PREFIX = '.tmp-'

/** Filename-safe timestamp for ordering and de-duplication. */
function stamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    now.getFullYear() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    '-' +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds())
  )
}

function dayKey(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
}

/** Turn a free-form topic into a kebab-case slug usable as a file name. */
export function slugFor(topic) {
  const ascii = String(topic)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return ascii.length >= 3 ? ascii.slice(0, 60) : 'entry'
}

/**
 * A stable, collision-resistant discriminator for a document.
 *
 * The slug alone is not unique: a pure-Chinese topic collapses to "entry", and two
 * topics that share their ASCII residue both reduce to the same slug. Derived from
 * the content, so the same document always maps to the same value.
 */
export function fingerprintOf(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 8)
}

/**
 * Write one staged document plus a small sidecar of metadata.
 * Returns the written paths so the tool result can name them.
 *
 * Every return path goes through `finish()`, which is what releases the lock and
 * folds a release failure into the result. An early `return report` that skipped
 * that step would leave the staging area locked for the next flush.
 */
export async function stageEntry(options) {
  const {
    stagingRoot,
    content,
    topic,
    source = null,
    sessionId = null,
    now = new Date(),
    lockWaitMs,
    lockStaleAfterMs,
  } = options
  const report = {
    action: 'knowledge_stage',
    stagingRoot,
    staged: false,
    error: null,
    errorCode: null,
  }

  if (typeof content !== 'string' || content.trim() === '') {
    report.error = 'content is required and must not be empty'
    report.errorCode = 'invalid_content'
    return report
  }
  if (content.length > 200000) {
    report.error = 'content exceeds 200000 characters; stage a focused excerpt instead'
    report.errorCode = 'invalid_content'
    return report
  }

  const lockPath = stagingLockPath(stagingRoot)
  const acquired = await acquireLock(lockPath, {
    owner: { purpose: 'knowledge_stage' },
    resource: stagingRoot,
    // B1: the staging area is the resource; the lock must never be able to remove it.
    ...(Number.isFinite(lockWaitMs) ? { waitMs: lockWaitMs } : {}),
    ...(Number.isFinite(lockStaleAfterMs) ? { staleAfterMs: lockStaleAfterMs } : {}),
  })

  /** Release, and make the result carry the release outcome whatever it was. */
  const finish = async (value) => {
    if (!acquired.ok) return value
    const released = await acquired.handle.release()
    if (!released.released) {
      // B1': "this lock is no longer mine" is reported with its own code. It is still a
      // not-released outcome for this run, but it is not a failure of the write and it
      // needs no repair, so it must not be described as one.
      const code = released.code === 'lock_release_skip_not_owner'
        ? 'lock_release_skip_not_owner'
        : 'lock_release_failed'
      value.ok = false
      value.errorCode = code
      value.lockReleaseFailed = true
      value.lockPath = released.lockPath || lockPath
      value.lockReleaseError = released.error || null
      if (released.lockState) value.lockState = released.lockState
      if (released.holder) value.lockHolder = released.holder
      value.error =
        'the document was written but the staging lock could not be released: ' +
        (released.error || 'unknown error') + '; the lock path is ' + (released.lockPath || lockPath)
      value.advice = recoveryAdvice(code)
    }
    return value
  }

  if (!acquired.ok) {
    report.ok = false
    report.errorCode = acquired.code
    report.error = acquired.message
    report.lockPath = acquired.details?.lockPath || lockPath
    report.recoveryRequired = acquired.recoveryRequired
    report.advice = recoveryAdvice(acquired.code, acquired.details || {})
    return report
  }

  try {
    const day = dayKey(now)
    const dir = join(stagingRoot, day)
    await mkdir(dir, { recursive: true })

    const slug = slugFor(topic || 'entry')
    let name = stamp(now) + '-' + slug
    let path = join(dir, name + '.md')
    let suffix = 2
    while (existsSync(path) || existsSync(join(dir, name + '.md'))) {
      name = stamp(now) + '-' + slug + '-' + suffix
      path = join(dir, name + '.md')
      suffix += 1
    }

    const header = [
      '---',
      'staged_at: ' + now.toISOString(),
      'topic: ' + String(topic || '').replace(/\s+/g, ' ').trim(),
      sessionId ? 'session: ' + sessionId : null,
      source ? 'source: ' + String(source).replace(/\s+/g, ' ').trim() : null,
      '---',
      '',
    ]
      .filter((line) => line !== null)
      .join('\n')

    const body = header + content.replace(/^\uFEFF/, '')
    // Private temporary name, then rename: the final name only ever holds a whole
    // document, and a concurrent stage in the same second cannot claim it first
    // because the rename publishes the complete file in one step.
    const tempPath = join(dir, TEMP_PREFIX + process.pid + '-' + randomUUID() + '.tmp')
    await writeFile(tempPath, body, 'utf8')
    await rename(tempPath, path)

    report.ok = true
    report.staged = true
    report.path = path
    report.bytes = (await stat(path)).size
    report.day = day
    report.topic = topic || ''
    report.name = name
    return await finish(report)
  } catch (error) {
    report.ok = false
    report.errorCode = 'stage_failed'
    report.error = String(error.message || error)
    return await finish(report)
  }
}

/**
 * Every staged document, oldest day first, each with its parsed metadata.
 *
 * A read failure is *returned*, not treated as an empty list. Treating an
 * unreadable staging folder as "nothing staged" would let a flush report success
 * while the documents it could not see are silently never uploaded.
 *
 * Temporary files are excluded by name, so a document being written is never
 * listed.
 */
export async function listStaged(stagingRoot) {
  const entries = []
  if (!existsSync(stagingRoot)) return { ok: true, entries }

  let days
  try {
    days = await readdir(stagingRoot, { withFileTypes: true })
  } catch (error) {
    return { ok: false, code: 'staging_read_failed', path: stagingRoot, error: String(error.message || error), entries }
  }

  for (const day of days.filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = join(stagingRoot, day.name)
    let files
    try {
      files = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      return { ok: false, code: 'staging_read_failed', path: dir, error: String(error.message || error), entries }
    }
    for (const file of files.filter((f) => f.isFile() && f.name.endsWith('.md') && !f.name.startsWith(TEMP_PREFIX))) {
      const path = join(dir, file.name)
      let text
      try {
        text = await readFile(path, 'utf8')
      } catch (error) {
        return { ok: false, code: 'staging_read_failed', path, error: String(error.message || error), entries }
      }
      const meta = {}
      const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
      let body = text
      if (fm) {
        body = text.slice(fm[0].length)
        for (const line of fm[1].split(/\r?\n/)) {
          const sep = line.indexOf(':')
          if (sep > 0) meta[line.slice(0, sep).trim()] = line.slice(sep + 1).trim()
        }
      }
      entries.push({
        path,
        day: day.name,
        name: file.name,
        topic: meta.topic || '',
        stagedAt: meta.staged_at || '',
        session: meta.session || null,
        body,
      })
    }
  }
  return { ok: true, entries }
}

/**
 * Remove staged documents that were uploaded successfully.
 *
 * Returns `{ removed, failed: [{ path, error }] }`. A failure keeps the file, which
 * is correct — the next flush retries it — but it is reported with its real path so
 * the caller can say so instead of quietly claiming the staging area is clean.
 */
export async function removeStaged(paths) {
  let removed = 0
  const failed = []
  for (const path of paths) {
    try {
      await rm(path, { force: true })
      removed += 1
    } catch (error) {
      failed.push({ path, error: String(error.message || error) })
    }
  }
  return { removed, failed }
}
