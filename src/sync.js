import { credentialHint } from './transport.js'
// Knowledge repository transport: pull a Git branch into the skill root.
// The knowledge base lives in Git; this module only moves files and normalizes
// the flat, one-level skill layout that dsh-skill-filesystem can discover.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

const GIT_TIMEOUT_MS = 180000

function git(args, cwd, timeout = GIT_TIMEOUT_MS) {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0
        resolvePromise({
          ok: !error,
          code,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        })
      },
    )
  })
}

/** Walk a directory tree and return repository-relative POSIX paths of .md files. */
async function walkMarkdown(base, current = base, out = [], limit = 500) {
  let dirents
  try {
    dirents = await readdir(current, { withFileTypes: true })
  } catch {
    return out
  }
  for (const dirent of dirents) {
    if (out.length >= limit) return out
    if (dirent.name.startsWith('.')) continue
    const full = join(current, dirent.name)
    if (dirent.isDirectory()) {
      await walkMarkdown(base, full, out, limit)
    } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
      out.push(relative(base, full).split(sep).join('/'))
    }
  }
  return out
}

function toKebab(value) {
  const cleaned = String(value)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, '')
    // Anything that is not a-z or 0-9 becomes a separator: underscore and CJK both collapse.
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned
}

function decodeReading(p) {
  return p.split('/').filter((part) => part !== '' && part !== 'README.md' && part !== 'INDEX.md').join('-')
}

/** Derive a stable, discoverable skill name from a repository path. */
export function skillNameFor(relPath, index) {
  const parts = relPath.split('/')
  const stem = basename(parts[parts.length - 1]).replace(/\.md$/i, '')

  // Generic document names repeat across folders; always qualify them by folder.
  if (/^(index|readme)$/i.test(stem)) {
    const qualified = contextNameFor(relPath)
    if (qualified) return qualified
  }

  let candidate = toKebab(stem)
  // Non-ASCII (for example Chinese) filenames collapse to nothing; fall back to a folder-qualified name.
  if (candidate.length < 3) {
    const qualified = contextNameFor(relPath)
    if (qualified) return qualified
    const context = parts.slice(0, -1).slice(-2).join('-')
    candidate = toKebab(context)
  }
  if (candidate.length < 3) candidate = 'entry-' + index
  if (!candidate.startsWith('ch-')) candidate = 'ch-' + candidate
  return candidate
}

/**
 * Folder-only name used to disambiguate generic documents named INDEX.md or README.md,
 * so `display/cases/INDEX.md` does not collide with `INDEX.md`.
 */
function contextNameFor(relPath) {
  const parts = relPath.split('/')
  const folder = parts.slice(0, -1).filter((p) => p !== '' && p !== 'cases').join('-')
  const stem = basename(parts[parts.length - 1]).replace(/\.md$/i, '')
  const joined = toKebab(folder + '-' + stem)
  return joined.length >= 3 ? 'ch-' + joined : null
}

function escapeYaml(value) {
  return String(value).replace(/\s+/g, ' ').trim()
}

/**
 * The description of a document, preferring the curated index title.
 *
 * Two sources describe the same entry: the document frontmatter, written when the
 * capture was staged, and the index record, derived from the document's own first
 * heading by the maintainer's tool. Measured on the real base, 31% of documents
 * carried a frontmatter description of the form "沉淀：<english slug>" — no Chinese at
 * all — while the index title for the same entry was a Chinese sentence. Using the
 * frontmatter there makes the entry unfindable by the words a user would search for.
 *
 * So a weak frontmatter description is replaced by the index title. A description
 * that already reads well is kept: it was written deliberately for this purpose and
 * is usually tighter than the heading it would be replaced with.
 */
export function isWeakDescription(value) {
  const text = String(value || '').trim()
  if (text === '') return true
  // The staging prefix marks an automatically generated description.
  if (/^(沉淀|会话沉淀)[：:]/.test(text)) return true
  // A description with no Chinese cannot match how this base is searched.
  if (!/[\u4e00-\u9fff]/.test(text)) return true
  return false
}


/** One field of every index record, keyed by repository path. */
export async function loadIndexField(indexPath, field) {
  const values = new Map()
  try {
    const text = await readFile(indexPath, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line)
        if (record && typeof record.path === 'string' && typeof record[field] === 'string') {
          values.set(record.path, record[field])
        }
      } catch {
        // One bad line must not discard the rest of the index.
      }
    }
  } catch {
    return values
  }
  return values
}

/** Load index titles keyed by repository path. Missing or unreadable index yields an empty map. */
export async function loadIndexTitles(indexPath) {
  const titles = new Map()
  try {
    const text = await readFile(indexPath, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line)
        if (record && typeof record.path === 'string' && typeof record.title === 'string') {
          titles.set(record.path, record.title)
        }
      } catch {
        // One bad line must not discard the rest of the index.
      }
    }
  } catch {
    return titles
  }
  return titles
}

/** Extract a one-line description: frontmatter value, else first heading, else first paragraph. */
export function deriveDescription(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (fm) {
    const m = /^description:\s*(.+)$/m.exec(fm[1])
    if (m) return escapeYaml(m[1])
  }
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    const h = /^#{1,3}\s+(.+)$/.exec(line.trim())
    if (h) return escapeYaml(h[1])
  }
  for (const line of lines) {
    const t = line.trim()
    if (t !== '' && !t.startsWith('>') && !t.startsWith('|')) return escapeYaml(t)
  }
  return 'Cooperation Harness knowledge entry'
}

/**
 * Ensure the document carries valid frontmatter; return the final file content.
 * When `replaceWeak` is set, a description that cannot match a real query is
 * swapped for the better one supplied here instead of being left in place.
 */
export function withFrontmatter(text, name, description, options = {}) {
  const replaceWeak = options.replaceWeak === true
  const hasFm = /^---\r?\n[\s\S]*?\r?\n---/.test(text)
  if (hasFm) {
    const fmMatch = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(text)
    const body = text.slice(fmMatch[0].length)
    let inner = fmMatch[2]
    if (!/^name:/m.test(inner)) inner += '\nname: ' + name
    if (!/^description:/m.test(inner)) {
      inner += '\ndescription: ' + description
    } else if (replaceWeak) {
      const current = /^description:\s*(.*)$/m.exec(inner)
      if (!current || isWeakDescription(current[1])) {
        inner = inner.replace(/^description:.*$/m, 'description: ' + description)
      }
    }
    return fmMatch[1] + inner + fmMatch[3] + body
  }
  const header = '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n'
  return header + text.replace(/^\uFEFF/, '')
}

/**
 * Reject a branch name that git could read as an option or that cannot be a ref.
 * Returns an explanation string, or null when the name is usable.
 */
export function validateBranchName(branch) {
  const text = String(branch ?? '')
  if (text.trim() === '') return 'branch must not be empty'
  if (text.startsWith('-')) return 'branch must not start with "-": ' + text
  if (/\s/.test(text)) return 'branch must not contain whitespace: ' + text
  if (!/^[A-Za-z0-9._\/-]+$/.test(text)) return 'branch contains characters that are not allowed: ' + text
  const segments = text.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return 'branch has an empty, "." or ".." segment: ' + text
  }
  if (text.includes('..')) return 'branch must not contain "..": ' + text
  if (text.endsWith('/') || text.endsWith('.') || text.endsWith('.lock')) {
    return 'branch has an invalid ending: ' + text
  }
  return null
}

/**
 * Pull a Git branch and materialize its markdown documents as flat skills.
 * Returns a structured report; never throws for ordinary failures.
 */
export async function pullKnowledge(options) {
  const { repoUrl, branch = 'master', targetRoot, sources, cacheDir, dryRun = false, manifestPath,
    // Statuses whose documents stay out of the skill folder. See the note at the skip.
    excludeStatuses = ['historical'] } = options
  const skipStatuses = new Set((Array.isArray(excludeStatuses) ? excludeStatuses : []).map(String))
  // The branch name reaches `git fetch origin <branch>`. A value starting with "-"
  // would be parsed as an option rather than a refspec — with the SSH transport that
  // includes --upload-pack, which runs a command on the remote. Validate before any
  // Git call rather than trusting the caller.
  const branchProblem = validateBranchName(branch)
  if (branchProblem) {
    return {
      action: 'knowledge_pull',
      repository: repoUrl,
      branch,
      error: branchProblem,
      steps: [],
      written: [],
      removed: [],
      skipped: [],
    }
  }
  const report = {
    action: 'knowledge_pull',
    repository: repoUrl,
    branch,
    targetRoot,
    cacheDir,
    dryRun: Boolean(dryRun),
    steps: [],
    written: [],
    skipped: [],
    removed: [],
    error: null,
  }

  if (!existsSync(join(cacheDir, '.git'))) {
    const clone = await git(['clone', '--quiet', '--branch', branch, '--depth', '1', repoUrl, cacheDir], undefined)
    report.steps.push({ step: 'clone', ok: clone.ok, code: clone.code })
    if (!clone.ok) {
      report.error = 'clone failed: ' + (clone.stderr.trim() || 'exit ' + clone.code)
      // A credential failure reads the same for both transports; say which one is
      // missing so the fix is obvious.
      const hint = credentialHint(repoUrl, clone.stderr)
      if (hint) report.credentialHint = hint
      return report
    }
  } else {
    const fetch = await git(['fetch', '--quiet', '--depth', '1', 'origin', branch], cacheDir)
    report.steps.push({ step: 'fetch', ok: fetch.ok, code: fetch.code })
    if (!fetch.ok) {
      report.error = 'fetch failed: ' + (fetch.stderr.trim() || 'exit ' + fetch.code)
      return report
    }
    const reset = await git(['reset', '--hard', '--quiet', 'origin/' + branch], cacheDir)
    report.steps.push({ step: 'reset', ok: reset.ok, code: reset.code })
    if (!reset.ok) {
      report.error = 'reset failed: ' + (reset.stderr.trim() || 'exit ' + reset.code)
      return report
    }
  }

  const head = await git(['rev-parse', 'HEAD'], cacheDir)
  report.head = head.ok ? head.stdout.trim() : null

  const files = []
  for (const source of sources) {
    const abs = join(cacheDir, source)
    if (!existsSync(abs)) {
      report.skipped.push({ source, reason: 'source directory absent' })
      continue
    }
    for (const rel of await walkMarkdown(abs)) {
      files.push({ source, rel: rel, abs: join(abs, rel) })
    }
  }
  report.steps.push({ step: 'scan', ok: true, files: files.length })

  // The curated index, when present, describes each document better than the
  // frontmatter written at capture time. An older repository has no index; the
  // frontmatter is used then, so this stays backward compatible.
  const indexTitles = await loadIndexTitles(join(cacheDir, '.agent', 'knowledge', 'index.jsonl'))
  const indexStatus = await loadIndexField(join(cacheDir, '.agent', 'knowledge', 'index.jsonl'), 'status')
  if (indexTitles.size > 0) {
    report.steps.push({ step: 'index', ok: true, titles: indexTitles.size })
  }

  if (dryRun) {
    report.planned = files.map((f, i) => ({
      source: f.source,
      from: f.source + '/' + f.rel,
      to: skillNameFor(f.rel, i),
    }))
    return report
  }

  // A pull that brings nothing back must not clear what is already installed. That
  // case is not hypothetical: a branch can exist but contain no knowledge folder, a
  // repository can be restructured, and the model can pass any branch name. Clearing
  // first and writing nothing afterwards leaves every user with an empty knowledge
  // base while the report says the run succeeded.
  if (files.length === 0) {
    report.error =
      'branch ' + branch + ' contains no knowledge documents under ' +
      sources.join(' or ') + '; refusing to clear the local skill folder'
    report.removed = []
    return report
  }

  // Remove only what this plugin wrote on the previous pull, not every ch-* folder:
  // the skill root is shared with other plugins and personal skills, and README
  // promises this plugin cleans only its own entries. Without a manifest from a
  // previous run, nothing is removed — writing over an existing name updates it in
  // place, which covers the first-run case.
  const previous = await readSyncManifest(manifestPath).catch(() => ({ entries: [] }))
  const previouslyWritten = new Set(
    (Array.isArray(previous.entries) ? previous.entries : [])
      .map((e) => (typeof e === 'string' ? e : e && e.name))
      .filter((name) => typeof name === 'string' && name !== ''),
  )
  if (existsSync(targetRoot) && previouslyWritten.size > 0) {
    for (const dirent of await readdir(targetRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory() || !dirent.name.startsWith('ch-')) continue
      if (!previouslyWritten.has(dirent.name)) continue
      await rm(join(targetRoot, dirent.name), { recursive: true, force: true })
      report.removed.push(dirent.name)
    }
  }
  await mkdir(targetRoot, { recursive: true })

  const used = new Set()
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    let name = skillNameFor(file.rel, i)
    let suffix = 2
    while (used.has(name)) {
      name = skillNameFor(file.rel, i) + '-' + suffix
      suffix += 1
    }
    used.add(name)

    let text
    try {
      text = await readFile(file.abs, 'utf8')
    } catch (error) {
      report.skipped.push({ from: file.rel, reason: 'unreadable: ' + String(error.message || error) })
      continue
    }
    // The curated index knows what each document is about in the words the base is
    // searched with; the frontmatter was written at capture time and is often just
    // an English slug. Prefer the index title whenever the frontmatter is weak.
    const repoPath = file.source + '/' + file.rel
    const indexTitle = indexTitles.get(repoPath) || null
    // A historical entry is a fixed point-in-time snapshot: a test report, a status
    // page. It answers "what did this look like then", which a reader reaches by
    // searching rather than by browsing the catalogue. Leaving it out of the skill
    // folder keeps the catalogue for things that describe the present, and the
    // document stays reachable through the repository.
    if (skipStatuses.has(indexStatus.get(repoPath) || '')) {
      report.skipped.push({ from: repoPath, reason: 'status ' + indexStatus.get(repoPath) + ' excluded' })
      continue
    }
    const description = indexTitle || deriveDescription(text)
    const content = withFrontmatter(text, name, description, { replaceWeak: Boolean(indexTitle) })
    const dir = join(targetRoot, name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), content, 'utf8')
    report.written.push({ name, from: repoPath })
  }

  // Persist the skill-to-repository-path mapping. The local skill tree loses the
  // repository layout, so without this a later backfill cannot find the commit
  // that wrote a given document.
  if (manifestPath) {
    try {
      await mkdir(dirname(manifestPath), { recursive: true })
      await writeFile(
        manifestPath,
        JSON.stringify(
          {
            syncedAt: head.ok ? head.stdout.trim() : null,
            branch,
            repository: repoUrl,
            entries: report.written,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )
    } catch (error) {
      report.skipped.push({ source: 'manifest', reason: 'cannot write mapping: ' + String(error.message || error) })
    }
  }

  report.steps.push({ step: 'write', ok: true, written: report.written.length })
  return report
}

/** Read the mapping written by the last pull; empty when no pull has run. */
export async function readSyncManifest(manifestPath) {
  try {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8'))
    return {
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      syncedAt: parsed.syncedAt || null,
      branch: parsed.branch || null,
      repository: parsed.repository || null,
    }
  } catch {
    return { entries: [], syncedAt: null, branch: null, repository: null }
  }
}
