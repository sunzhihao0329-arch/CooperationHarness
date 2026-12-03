// Local staging for knowledge the model judges worth keeping.
// Nothing here touches Git: this module writes candidate documents to a local
// staging folder so the nightly flush can score and upload them later.

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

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
 * topics that share their ASCII residue ("hdc 转发" and "hdc 列表") both reduce to
 * "hdc". Without a discriminator those documents overwrite each other on the
 * contributor branch and, because flush deletes a staged file once it believes the
 * upload succeeded, the earlier one is lost.
 *
 * Derived from the content, so the same document always maps to the same value and
 * re-running a flush overwrites its own previous upload rather than creating a
 * second copy.
 */
export function fingerprintOf(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 8)
}

/**
 * Write one staged document plus a small sidecar of metadata.
 * Returns the written paths so the tool result can name them.
 */
export async function stageEntry(options) {
  const { stagingRoot, content, topic, source = null, sessionId = null, now = new Date() } = options
  const report = {
    action: 'knowledge_stage',
    stagingRoot,
    staged: false,
    error: null,
  }

  if (typeof content !== 'string' || content.trim() === '') {
    report.error = 'content is required and must not be empty'
    return report
  }
  if (content.length > 200000) {
    report.error = 'content exceeds 200000 characters; stage a focused excerpt instead'
    return report
  }

  const day = dayKey(now)
  const dir = join(stagingRoot, day)
  await mkdir(dir, { recursive: true })

  const slug = slugFor(topic || 'entry')
  let name = stamp(now) + '-' + slug
  let path = join(dir, name + '.md')
  let suffix = 2
  while (existsSync(path)) {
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

  await writeFile(path, header + content.replace(/^\uFEFF/, ''), 'utf8')

  report.staged = true
  report.path = path
  report.bytes = (await stat(path)).size
  report.day = day
  report.topic = topic || ''
  return report
}

/** Every staged document, oldest day first, each with its parsed metadata. */
export async function listStaged(stagingRoot) {
  const entries = []
  if (!existsSync(stagingRoot)) return entries

  let days
  try {
    days = await readdir(stagingRoot, { withFileTypes: true })
  } catch {
    return entries
  }

  for (const day of days.filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = join(stagingRoot, day.name)
    let files
    try {
      files = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of files.filter((f) => f.isFile() && f.name.endsWith('.md'))) {
      const path = join(dir, file.name)
      let text
      try {
        text = await readFile(path, 'utf8')
      } catch {
        continue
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
  return entries
}

/** Remove staged documents that were uploaded successfully. */
export async function removeStaged(paths) {
  let removed = 0
  for (const path of paths) {
    try {
      await rm(path, { force: true })
      removed += 1
    } catch {
      // Leaving the file in place is safer than losing it; the next flush retries.
    }
  }
  return removed
}
