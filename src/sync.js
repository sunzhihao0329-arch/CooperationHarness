import { credentialHint } from './transport.js'
// Knowledge repository transport: pull a Git branch into the skill root.
// The knowledge base lives in Git; this module only moves files and normalizes
// the flat, one-level skill layout that dsh-skill-filesystem can discover.
//
// Safety model of this file, stated once:
//
//   Every check that can refuse the pull runs *before* the first byte is written.
//   That covers an unreadable source, an explicit truncation, a name already owned
//   by somebody else, and any drift between what the manifest recorded and what is
//   on disk. When one of them fails the skill folder and the manifest are exactly
//   as they were.
//
//   The write phase itself does not try to be recoverable mid-way. Existing
//   directories are moved into a backup directory, the new trees are written, the
//   manifest is written last, and only then is the backup deleted. If any step
//   fails the run stops and reports where the backup is — it does not roll back.
//   A crash in the middle therefore leaves a backup directory that the next run
//   refuses to work around (`backup_present`) until a person decides what to do.
//   That is the whole of the "how do you recover" story in this version.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { failure, recoveryAdvice } from './errors.js'
import { contentHashOf, treeDifferences, treeManifest, treeManifestsEqual } from './hashing.js'
import { assignSkillNames, skillNameFor } from './names.js'
import {
  assessManifest,
  managedNames,
  readManifest,
  recordedTrees,
  targetRootKeyOf,
  writeManifest,
} from './manifest.js'

const GIT_TIMEOUT_MS = 180000

/** Marker directory prefix inside the run directory that holds the previous trees. */
export const BACKUP_PREFIX = 'backup-'

/**
 * Fault-injection seam used by the test suites. It is null unless a test sets it,
 * nothing in `src/` ever assigns it, and it can only make a step fail — never
 * succeed — so a test cannot manufacture a false "all good".
 */
let faultInjector = null

/**
 * Test-only. Returns the previous injector so a suite can restore it.
 *
 * Nothing in this package calls this. Only the suites under `test-fault/` do, and
 * they call it with a function that throws or returns an error string, so every
 * injected outcome is a failure. There is no point at which an injector can produce
 * a successful operation that would not otherwise have succeeded.
 */
export function setFaultInjector(injector) {
  const previous = faultInjector
  if (injector !== null && typeof injector !== 'function') {
    throw new TypeError('fault injector must be a function or null')
  }
  faultInjector = injector
  return previous
}

async function injectFault(point, context) {
  if (typeof faultInjector !== 'function') return null
  const result = await faultInjector(point, context)
  return result ? String(result) : null
}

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

/**
 * Walk a directory tree and return repository-relative POSIX paths of .md files.
 *
 * A failure to read a directory is *not* treated as an empty directory: that would
 * make a pull with a half-readable source silently delete the entries it could not
 * see. The error is returned and the caller refuses the whole pull.
 */
async function walkMarkdown(base, current = base, out = [], limit = Infinity) {
  let dirents
  try {
    dirents = await readdir(current, { withFileTypes: true })
  } catch (error) {
    return { ok: false, path: current, error: String(error.message || error) }
  }
  for (const dirent of dirents) {
    if (out.length >= limit) return { ok: true, truncated: true, files: out }
    if (dirent.name.startsWith('.')) continue
    const full = join(current, dirent.name)
    if (dirent.isDirectory()) {
      const nested = await walkMarkdown(base, full, out, limit)
      if (!nested.ok) return nested
      if (nested.truncated) return nested
    } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
      out.push(relative(base, full).split(sep).join('/'))
    }
  }
  return { ok: true, truncated: false, files: out }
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
 * Write phase modes. There is no third mode: the only choices are to refuse on
 * drift (the default), keep the drifted copy, or replace it after proving a
 * complete backup exists.
 */
export const BASELINE_MODES = Object.freeze(['fail', 'keep-local', 'overwrite-with-backup'])

/**
 * List a backup directory's contents as `{ name, files, bytes, tree }`, sorted.
 * Used by both `backup_present` and `replace_incomplete` so the report describes
 * what is really on disk rather than what the run believed it had moved.
 */
export async function describeBackup(backupDir) {
  let dirents
  try {
    dirents = await readdir(backupDir, { withFileTypes: true })
  } catch (error) {
    return { ok: false, error: String(error.message || error), entries: [] }
  }
  const entries = []
  for (const dirent of dirents.map((d) => d.name).sort()) {
    const abs = join(backupDir, dirent)
    const manifest = await treeManifest(abs)
    if (!manifest.ok) {
      entries.push({ name: dirent, files: null, bytes: null, problem: manifest.error })
      continue
    }
    let files = 0
    let bytes = 0
    for (const entry of manifest.entries) {
      if (entry.kind === 'file') {
        files += 1
        bytes += entry.size
      }
    }
    entries.push({ name: dirent, files, bytes, tree: manifest.entries })
  }
  return { ok: true, entries }
}

/**
 * Any backup directory left in the run tree, outermost first.
 *
 * Two kinds are searched for, because both mean the same thing — something may have
 * been replaced and not finished:
 *
 *   * `<runDir>/backup-*`, the transients written when existing directories are
 *     moved aside;
 *   * `<runDir>/backups/<nonce>/…`, the persistent copies of locally changed
 *     directories taken by overwrite-with-backup. These hold the user's own bytes,
 *     so a run that took one and did not finish must not be silently followed by
 *     another run that replaces the same directories.
 *
 * Returning the outer directory (`backups/<nonce>`) rather than each copy keeps one
 * entry per interrupted run; `describeBackup` then lists what it holds.
 */
/**
 * Name of the marker file that says a generation was COMPLETED and is being kept on
 * purpose, rather than left behind by an interrupted run.
 *
 * Without this the two are indistinguishable: both live at `backups/<nonce>/` and both
 * hold the user's pre-overwrite bytes. That distinction now matters, because the owner's
 * ruling keeps a successful overwrite's backup instead of deleting it. If a kept backup
 * were read as a leftover, every later pull would refuse with `backup_present` until a
 * person ran `discard_backup` — turning "keep your version around" into "the tool is
 * bricked until you delete it", which is not what was asked for. So a generation that
 * completed gets `COMPLETE_MARKER` written into it (see step 6d), and only generations
 * without it count as leftovers.
 */
export const BACKUP_COMPLETE_MARKER = '.complete.json'

/**
 * Read a generation's completion marker — a THREE-state answer, not two.
 *
 * BL-1. This used to answer with a single nullable value, and the caller treated `null`
 * as "not retained", i.e. deletable. That conflated three different facts:
 *
 *   retained     the marker is there, parses, and says `complete: true`
 *   absent       the marker file does not exist (ENOENT) — genuinely an unfinished run
 *   unreadable   the file exists but cannot be read, does not parse, or says something else
 *
 * The middle case may be deleted: it is what `discard_backup` is for, and treating it as
 * untouchable would block the documented exit for an interrupted run (B2'').
 *
 * The last case must NEVER be deleted. A marker can be truncated by a crash during a
 * non-atomic write, corrupted by a bad sector, or made unreadable by permissions. The
 * concrete loss path that motivated this: the generation's marker is damaged → the scan
 * reads "not retained" → the pull reports `backup_present` and advises `discard_backup=true`
 * → the person follows the tool's own advice → the retained generation, `notes.md`
 * included, is deleted. Data the owner explicitly asked to keep, destroyed by following the
 * tool's instructions. So `unreadable` is now a hard stop.
 */
export async function readRetainedMarker(generationPath) {
  const markerPath = join(generationPath, BACKUP_COMPLETE_MARKER)
  let raw
  try {
    raw = await readFile(markerPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { state: 'absent', markerPath }
    // Everything else — EACCES, EBUSY, EISDIR, a truncated read — means the file is there
    // and we cannot say what it says. That is not evidence of "unfinished".
    return { state: 'unreadable', markerPath, reason: String(error && error.message ? error.message : error) }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { state: 'unreadable', markerPath, reason: 'the marker is not valid JSON: ' + String(error.message || error) }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { state: 'unreadable', markerPath, reason: 'the marker is not a JSON object' }
  }
  if (parsed.complete === true) return { state: 'retained', markerPath, marker: parsed }
  // A well-formed marker that does not claim completion is not a usable "kept" record;
  // it is also not something to silently delete, so it is treated as unreadable.
  return { state: 'unreadable', markerPath, reason: 'the marker does not record complete: true' }
}

/** Backwards-compatible view: the marker payload when retained, else null. */
export async function isRetainedBackup(generationPath) {
  const read = await readRetainedMarker(generationPath)
  return read.state === 'retained' ? read.marker : null
}

/**
 * Scan the run tree for backups.
 *
 * B1'' — the shape of this result is a SAFETY property, not a convenience.
 *
 * `discard_backup` recursively deletes what this returns. So a path may only appear in
 * `deletable` if it is a backup *entry* — a directory this plugin created to hold
 * somebody's old bytes. A path that merely CONTAINS entries (`runDir`, `backups/`) must
 * never be deletable, and neither must a generation the owner asked to keep.
 *
 * The earlier version violated that: when `readdir` failed it returned the container
 * path itself as if it were an entry (`[{ path: runDir }]`, `[{ path: backupsRoot,
 * kind:'persistent' }]`). With `discard_backup` set, a transient enumeration error would
 * have recursively deleted `backups/` — every retained generation with it — or even the
 * whole run directory. That is the worst possible failure mode for a flag whose job is
 * to clean one unfinished backup, so the container is now structurally unreachable from
 * the deletion set:
 *
 *   * `deletable`  — only real backup entries (transient move-aside dirs, unfinished
 *                    generations). These are the only paths `discard_backup` may remove.
 *   * `retained`   — generations marked complete. Never deletable, whatever else happens.
 *   * `failed`     — enumeration problems, carrying the path and the reason. Never
 *                    deletable: a directory we cannot list is a directory we cannot
 *                    safely reason about.
 *
 * `ok:false` means nothing may be deleted at all this run.
 */
export async function scanBackups(runDir) {
  const result = { ok: true, deletable: [], retained: [], failed: [] }
  if (!existsSync(runDir)) return result

  const fail = (path, stage, error) => {
    result.ok = false
    result.failed.push({ path, stage, error: String(error && error.message ? error.message : error) })
  }

  let dirents
  try {
    dirents = await readdir(runDir, { withFileTypes: true })
  } catch (error) {
    // The CONTAINER could not be listed. Nothing inside it can be named, so nothing may
    // be deleted — and `runDir` itself is certainly not a backup entry.
    fail(runDir, 'runDir', error)
    return result
  }

  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    if (dirent.name.startsWith(BACKUP_PREFIX)) {
      result.deletable.push({ name: dirent.name, path: join(runDir, dirent.name), kind: 'move-aside' })
      continue
    }
    if (dirent.name === 'backups') {
      const backupsRoot = join(runDir, 'backups')
      let generations
      try {
        generations = await readdir(backupsRoot, { withFileTypes: true })
      } catch (error) {
        // Same rule one level down: `backups/` is a container, never an entry.
        fail(backupsRoot, 'backups', error)
        continue
      }
      for (const generation of generations.filter((d) => d.isDirectory())) {
        const generationPath = join(backupsRoot, generation.name)
        // A generation that completed and was kept is NOT a leftover: it is the user's
        // deliberately retained copy, and a later pull must neither stop on it nor
        // delete it. It is listed separately so a caller can still see it exists.
        //
        // BL-1: a marker that EXISTS but cannot be read is not "unfinished" — it is
        // unknown, and an unknown generation must never reach `deletable`. It fails the
        // whole scan instead, which refuses the run with zero deletions. Only a truly
        // absent marker (ENOENT) keeps the "unfinished, discardable" meaning.
        const marker = await readRetainedMarker(generationPath)
        if (marker.state === 'retained') {
          result.retained.push({
            name: 'backups/' + generation.name,
            path: generationPath,
            kind: 'retained',
            retainedFor: Array.isArray(marker.marker.entries) ? marker.marker.entries : [],
          })
          continue
        }
        if (marker.state === 'unreadable') {
          fail(generationPath, 'marker', new Error(marker.reason))
          continue
        }
        result.deletable.push({
          name: 'backups/' + generation.name,
          path: generationPath,
          kind: 'persistent',
        })
      }
    }
  }

  const byName = (a, b) => (String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0)
  result.deletable.sort(byName)
  result.retained.sort(byName)
  return result
}

/**
 * Compatibility view: one flat list of every backup found, in the old shape.
 *
 * Kept because other call sites and tests read a flat list. It is built from
 * `scanBackups()` so the container paths can no longer leak in as entries, and every
 * entry carries `deletable` so a caller can filter without re-deriving the rule.
 * Enumeration failures appear as entries with `kind:'scan-failed'` and `deletable:false`
 * so they are visible but can never be mistaken for something to remove.
 */
/**
 * The ONLY sanctioned way to obtain backup entries this plugin may delete or restore.
 *
 * A6-2 / release-owner: "a filter that lives in a comment is why this failed." The previous
 * bug was not a missing `filter(e => e.deletable)` — it was that a raw diagnostic list was
 * allowed to feed a destructive/restorative decision, so every call site had to remember a
 * predicate. Here the predicate is the accessor:
 *
 *   * `deletableBackups(list)` accepts a raw scan/leftover list and returns ONLY entries with
 *     `deletable === true`, i.e. real entries in a backup this plugin moved aside.
 *   * Anything not explicitly deletable is dropped — retained generations, scan failures, and
 *     `describeBackup()`-shaped items that never had the flag.
 *   * `findLeftoverBackups()` remains available as a DIAGNOSTIC view (it is useful for
 *     reports and for tests that assert on the raw shape) but must not be used to decide what
 *     may be deleted or restored.
 *
 * The check is `=== true` rather than a truthiness test on purpose: an item that forgot to
 * carry the flag is treated as untouchable, so a new caller that bypasses the scan fails
 * closed instead of silently deleting a kept generation.
 */
export function deletableBackups(items) {
  if (!Array.isArray(items)) return []
  return items.filter((item) => item && item.deletable === true)
}

export async function findLeftoverBackups(runDir) {
  const scan = await scanBackups(runDir)
  const flat = []
  for (const item of scan.deletable) flat.push({ ...item, deletable: true })
  for (const item of scan.retained) flat.push({ ...item, deletable: false })
  for (const item of scan.failed) {
    flat.push({ name: null, path: item.path, kind: 'scan-failed', stage: item.stage, error: item.error, deletable: false })
  }
  return flat.sort((a, b) => (String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0))
}

function nonceFor(now) {
  return String(now.getTime()) + '-' + Math.random().toString(36).slice(2, 8)
}

/**
 * Pull a Git branch and materialize its markdown documents as flat skills.
 * Returns a structured report; never throws for ordinary failures.
 *
 * `options.recordBaseline` and `options.discardBackup` are the only two arguments
 * that change what the pull does to disk beyond a normal sync. Both require an
 * explicit human decision and are described as such in the tool schema.
 */
export async function pullKnowledge(options) {
  const {
    repoUrl,
    branch = 'master',
    targetRoot,
    sources,
    cacheDir,
    dryRun = false,
    manifestPath,
    runDir,
    // How to treat a managed directory whose current tree no longer matches the
    // recorded baseline. 'fail' is the default and writes nothing.
    onBaselineChange = 'fail',
    // Explicit, human-confirmed: write the current trees as the baseline instead of
    // pulling (the one-time migration from a 0.5.4 manifest).
    recordBaseline = false,
    // Explicit, human-confirmed and destructive: delete a leftover backup directory.
    discardBackup = false,
    // An explicit cap on how many documents to sync. Exceeding it is an error, not a
    // silent partial sync.
    maxDocuments = null,
    // Statuses whose documents stay out of the skill folder. See the note at the skip.
    excludeStatuses = ['historical'],
    now = new Date(),
  } = options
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
  // Names found in a backup directory, collected before that directory is discarded, so
  // a pull that runs right after discard_backup can tell "the user deleted this" from
  // "an earlier run of this plugin moved it aside".
  const namesInDiscardedBackup = new Set()
  const namesInLiveBackups = new Set()

  const report = {
    action: 'knowledge_pull',
    repository: repoUrl,
    branch,
    targetRoot,
    cacheDir,
    dryRun: Boolean(dryRun),
    ok: false,
    status: 'refused',
    steps: [],
    written: [],
    skipped: [],
    removed: [],
    error: null,
    errorCode: null,
  }

  // ---------------------------------------------------------------------------
  // 0a. A dry run may not carry a destructive switch.
  //
  // `dry_run` means "tell me what would happen"; `discard_backup` and `record_baseline`
  // mean "do this now". Accepting both would either delete or write during a run the
  // caller asked to be read-only, so the combination is refused before anything is
  // read, let alone changed.
  if (dryRun) {
    const conflicts = []
    if (discardBackup) conflicts.push('discard_backup')
    if (recordBaseline) conflicts.push('record_baseline')
    if (conflicts.length > 0) {
      report.ok = false
      report.status = 'refused'
      report.errorCode = 'dry_run_conflict'
      report.conflict = conflicts
      report.error =
        'dry_run cannot be combined with ' + conflicts.join(' or ') + ': a dry run makes no changes, and ' +
        'those switches exist only to change something. Run it once with dry_run to see the plan, then ' +
        'again without dry_run and with the switch if the plan is what you want.'
      report.steps.push({ step: 'validate', ok: false, code: 'dry_run_conflict', conflict: conflicts })
      return report
    }
  }

  // ---------------------------------------------------------------------------
  // 0b. Leftover backup from an earlier, unfinished replacement.
  //
  // This is checked before anything else and before any Git work: if the previous
  // run stopped mid-replacement the tree may be half old and half new, and no
  // further write is safe until a person has decided what to do with the backup.
  // The only in-tool way out is the explicit `discard_backup` argument.
  // ---------------------------------------------------------------------------
  if (runDir) {
    const scan = await scanBackups(runDir)
    // Backup generations the owner asked to keep are reported, never acted on: they are
    // not leftovers, so they neither stop this run nor get swept by `discard_backup`.
    const retained = scan.retained
    if (retained.length > 0) {
      report.retainedBackups = retained.map((item) => ({
        path: item.path,
        entries: item.retainedFor,
        removeBy: 'delete this directory by hand when you no longer need the content it holds',
      }))
      // Top-level scalars, because nobody reads an array they have to look for.
      //
      // The count and the newest generation are the two things a person needs to know
      // that backups are accumulating at all — the array is the detail, this is the
      // notification. It is a report field, not new behaviour: nothing is deleted or
      // changed by it.
      report.retainedBackupGenerations = retained.length
      // Generations are named `<epoch-ms>-<random>`, so the numeric prefix orders them by
      // creation time. Sorted lexically the random suffix would decide, which is why this
      // is computed rather than taken from the array's last element.
      const generationTime = (item) => {
        const base = String(item.path).split(/[\\/]/).pop() || ''
        const ms = Number(String(base).split('-')[0])
        return Number.isFinite(ms) ? ms : 0
      }
      const newest = retained.reduce((best, item) => (generationTime(item) >= generationTime(best) ? item : best), retained[0])
      report.latestRetainedBackup = newest.path
    }

    // B1'': if any part of the scan failed, NOTHING is deleted and nothing is written.
    //
    // A directory that could not be listed is a directory whose contents are unknown, so
    // the tool cannot tell a stale leftover from a retained generation — and the one
    // thing it must never do is guess with a recursive delete. This branch is checked
    // even when `discard_backup` is false: an unlistable run tree also means the drift
    // and recovery logic below cannot be trusted, so the run refuses outright.
    if (!scan.ok) {
      report.ok = false
      report.status = 'failed'
      report.errorCode = 'backup_scan_failed'
      report.error =
        'the backup directories could not be listed, so nothing was deleted and nothing was written: ' +
        scan.failed.map((f) => f.path + ' (' + f.error + ')').join('; ')
      report.recoveryRequired = true
      report.scanFailures = scan.failed
      // Named explicitly so it is obvious these were untouched, not "cleaned up".
      report.notDeleted = [...scan.deletable.map((item) => item.path), ...retained.map((item) => item.path)]
      report.retainedBackupsUntouched = retained.map((item) => item.path)
      report.steps.push({ step: 'backup-scan', ok: false, code: 'backup_scan_failed', failures: scan.failed })
      return report
    }

    // Routed through the accessor rather than read off `scan.deletable` directly, so the
    // deletion set and the restore set are provably the same population. `deletableBackups`
    // requires the flag explicitly; a scan entry that somehow lacks it is dropped instead of
    // deleted.
    const leftovers = deletableBackups(scan.deletable.map((item) => ({ ...item, deletable: true })))
    if (leftovers.length > 0) {
      const described = []
      for (const leftover of leftovers) {
        const contents = await describeBackup(leftover.path)
        described.push({
          backupDir: leftover.path,
          name: leftover.name,
          contents: contents.entries,
          // Carried explicitly: `deletableBackups()` requires the flag, and these items were
          // just produced from a list that passed through it. Losing it here would quietly
          // empty the restore set — the same class of bug, one line lower.
          deletable: true,
          ...(contents.ok ? {} : { error: contents.error }),
        })
      }
      if (!discardBackup || dryRun) {
        // A dry run must not delete the backup it is reporting on, so it takes the same
        // refusal branch as a run that did not ask for discard_backup — with one extra
        // field saying that the dry run would have deleted it.
        report.error =
          dryRun && discardBackup
            ? 'dry run: an earlier replacement left a backup directory behind, and discard_backup was ' +
              'also given. A dry run never deletes it; nothing was changed.'
            : 'an earlier replacement left a backup directory behind; refusing to write anything. ' +
              'Copy out anything you still need from it. knowledge_pull with discard_backup=true deletes it.'
        report.errorCode = 'backup_present'
        report.recoveryRequired = !dryRun
        report.backups = described
        report.backupDir = described[0].backupDir
        if (dryRun) {
          report.status = 'dry-run'
          report.wouldDiscard = described.map((item) => item.backupDir)
          report.note = 'dry run: nothing was deleted'
        }
        // A refused pull still records what is in the backup: nothing is deleted here, so
        // these names are still "moved aside by this plugin", which matters if the run
        // reaches the drift check through some other path.
        for (const item of described) {
          for (const entry of item.contents || []) namesInLiveBackups.add(entry.name)
        }
        report.advice = recoveryAdvice('backup_present', { backupDir: described[0].backupDir })
        report.steps.push({ step: 'backup-present', ok: false, code: 'backup_present' })
        return report
      }
      // Explicitly confirmed: delete it, and report a failure to delete rather than
      // proceeding as if the space had been reclaimed.
      //
      // What was in it is recorded first: those names were moved here by this plugin, so the
      // pull that follows may restore them rather than treating them as the user's deletions.
      //
      // A6-2: ONLY entries that are `deletable` may be recorded — and the names come from
      // `deletableBackups()`, never from the raw scan. A retained generation (or one whose
      // marker could not be read) is the owner's kept copy, not something this plugin moved
      // aside, so restoring its names would silently let a deleted managed directory be
      // reinstalled and reported as `synced` instead of drift. The filter is structural: the
      // accessor cannot return anything else, so there is no call-site filter to forget.
      // IMPORTANT: `describeBackup()` lists the ENTRY directories inside the path it is given.
      // These leftovers are already entry directories — a move-aside backup whose name is the
      // skill directory (`runDir/backup-<nonce>/ch-alpha`) — so the name to restore is the
      // leftover's own name, and it must be added directly. Calling `describeBackup()` on it
      // instead enumerates its CONTENTS and yields `SKILL.md`, which is how a genuine
      // interrupted run stopped being recoverable while still looking correct in code review.
      // The skill names are the entry directories INSIDE the leftover, never the leftover's
      // own name.
      //
      // A move-aside leftover is `<runDir>/backup-<nonce>/`, and the directories that were
      // moved into it are its children (`backup-<nonce>/ch-alpha`). `described[]` already
      // holds exactly those children in `contents`, so they are the restore targets. Taking
      // `item.name` instead records the GENERATION name (`backup-<nonce>`), which matches
      // nothing in the manifest — the set then looks populated while restoring nothing, and a
      // genuine interrupted run silently stopped being recoverable. Measured, not guessed.
      // Iterate `described` (which carries `contents`), not the raw `leftovers`: the raw scan
      // items have no `contents` field at all, so filtering those yields an empty list and the
      // restore set silently stays empty. Caught by the A6-2 inverse case — which is exactly
      // why that case exists.
      for (const item of deletableBackups(described)) {
        for (const entry of item.contents || []) namesInDiscardedBackup.add(entry.name)
      }
      const removed = []
      const failed = []
      for (const leftover of leftovers) {
        const fault = await injectFault('discard-backup', { path: leftover.path })
        if (fault) {
          failed.push({ path: leftover.path, error: fault })
          continue
        }
        try {
          await rm(leftover.path, { recursive: true, force: true })
          if (existsSync(leftover.path)) {
            failed.push({ path: leftover.path, error: 'directory still exists after removal' })
          } else {
            removed.push(leftover.path)
          }
        } catch (error) {
          failed.push({ path: leftover.path, error: String(error.message || error) })
        }
      }
      report.backups = described
      report.discarded = removed
      report.steps.push({ step: 'discard-backup', ok: failed.length === 0, removed: removed.length, failed })
      if (failed.length > 0) {
        report.ok = false
        report.status = 'failed'
        report.errorCode = 'cleanup_failed'
        report.error = 'could not delete the leftover backup directory; nothing else was attempted'
        report.failedPaths = failed.map((item) => item.path)
        report.advice = recoveryAdvice('cleanup_failed')
        report.cleanupFailed = true
        return report
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Refresh the working clone.
  // ---------------------------------------------------------------------------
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

  // ---------------------------------------------------------------------------
  // 2. Scan the source. Any read failure refuses the pull *before* any write.
  // ---------------------------------------------------------------------------
  const scanFault = await injectFault('scan', { cacheDir })
  if (scanFault) {
    report.error = 'cannot read the source repository: ' + scanFault
    report.errorCode = 'source_incomplete'
    report.steps.push({ step: 'scan', ok: false, code: 'source_incomplete' })
    report.advice = recoveryAdvice('source_incomplete')
    return report
  }

  const files = []
  for (const source of sources) {
    const abs = join(cacheDir, source)
    if (!existsSync(abs)) {
      report.skipped.push({ source, reason: 'source directory absent' })
      continue
    }
    const walked = await walkMarkdown(abs)
    if (!walked.ok) {
      report.error =
        'cannot read ' + walked.path + ': ' + walked.error + ' — the source may be incomplete, refusing to write'
      report.errorCode = 'source_incomplete'
      report.steps.push({ step: 'scan', ok: false, code: 'source_incomplete', path: walked.path })
      report.advice = recoveryAdvice('source_incomplete')
      return report
    }
    if (walked.truncated) {
      report.error = 'the scan exceeded its internal limit; refusing a partial sync'
      report.errorCode = 'source_truncated'
      report.steps.push({ step: 'scan', ok: false, code: 'source_truncated' })
      report.advice = recoveryAdvice('source_truncated')
      return report
    }
    for (const rel of walked.files) {
      files.push({ source, rel: rel, abs: join(abs, rel) })
    }
  }
  report.steps.push({ step: 'scan', ok: true, files: files.length })

  // An explicit cap: if the source is bigger than the caller allowed, say so and
  // write nothing. Syncing the first N of M and reporting success would leave a
  // skill folder that silently claims to be the whole base.
  if (Number.isFinite(Number(maxDocuments)) && Number(maxDocuments) > 0 && files.length > Number(maxDocuments)) {
    report.error =
      'the source holds ' + files.length + ' documents but maxDocuments is ' + Number(maxDocuments) +
      '; refusing a partial sync'
    report.errorCode = 'source_truncated'
    report.found = files.length
    report.limit = Number(maxDocuments)
    report.steps.push({ step: 'scan', ok: false, code: 'source_truncated' })
    report.advice = recoveryAdvice('source_truncated')
    return report
  }

  // The curated index, when present, describes each document better than the
  // frontmatter written at capture time. An older repository has no index; the
  // frontmatter is used then, so this stays backward compatible.
  const indexTitles = await loadIndexTitles(join(cacheDir, '.agent', 'knowledge', 'index.jsonl'))
  const indexStatus = await loadIndexField(join(cacheDir, '.agent', 'knowledge', 'index.jsonl'), 'status')
  if (indexTitles.size > 0) {
    report.steps.push({ step: 'index', ok: true, titles: indexTitles.size })
  }

  // Exclusions and document reads happen before the dry-run branch so a dry run
  // reports the same failures a real run would.
  const planned = []
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const repoPath = file.source + '/' + file.rel
    if (skipStatuses.has(indexStatus.get(repoPath) || '')) {
      report.skipped.push({ from: repoPath, reason: 'status ' + indexStatus.get(repoPath) + ' excluded' })
      continue
    }
    const readFault = await injectFault('read-source', { path: file.abs })
    let text
    try {
      if (readFault) throw new Error(readFault)
      text = await readFile(file.abs, 'utf8')
    } catch (error) {
      report.error =
        'cannot read ' + repoPath + ': ' + String(error.message || error) +
        ' — the source may be incomplete, refusing to write'
      report.errorCode = 'source_incomplete'
      report.steps.push({ step: 'read', ok: false, code: 'source_incomplete', path: repoPath })
      report.advice = recoveryAdvice('source_incomplete')
      return report
    }
    planned.push({
      index: i,
      from: repoPath,
      preferred: skillNameFor(file.rel, i),
      text,
      indexTitle: indexTitles.get(repoPath) || null,
    })
  }

  // A pull that brings nothing back must not clear what is already installed. That
  // case is not hypothetical: a branch can exist but contain no knowledge folder, a
  // repository can be restructured, and the model can pass any branch name.
  if (planned.length === 0) {
    report.error =
      'branch ' + branch + ' contains no knowledge documents under ' +
      sources.join(' or ') + '; refusing to clear the local skill folder'
    report.removed = []
    return report
  }

  // ---------------------------------------------------------------------------
  // 3. Name assignment, before touching the disk.
  // ---------------------------------------------------------------------------
  const existingDirs = new Set()
  if (existsSync(targetRoot)) {
    try {
      for (const dirent of await readdir(targetRoot, { withFileTypes: true })) {
        if (dirent.isDirectory()) existingDirs.add(dirent.name)
      }
    } catch (error) {
      report.error = 'cannot read the skill folder: ' + String(error.message || error)
      return report
    }
  }
  const assignment = assignSkillNames(planned)
  if (!assignment.ok) {
    report.error = assignment.error
    report.errorCode = 'duplicate_name'
    return report
  }
  const assignedNames = assignment.names.map((item) => item.name)
  report.planned = assignedNames

  // ---------------------------------------------------------------------------
  // 4. The manifest: what the previous pull installed, and what it contained.
  // ---------------------------------------------------------------------------
  const key = targetRootKeyOf(targetRoot)
  const manifestRead = await readManifest(manifestPath)
  if (!manifestRead.ok) {
    report.error = manifestRead.message
    report.errorCode = 'manifest_unreadable'
    report.advice = 'The record of what was installed cannot be read. It was left in place. Inspect it by hand.'
    return report
  }
  let manifest = manifestRead.manifest
  const assessment = assessManifest(manifest, key, { recordBaseline })
  report.manifestStatus = assessment.status

  if (assessment.status === 'manifest_other_root') {
    report.error =
      'the sync manifest belongs to another skill root (' + (assessment.recordedRoot || 'unknown') +
      '); refusing to take it over. Nothing was written.'
    report.errorCode = 'manifest_other_root'
    report.recoveryRequired = true
    report.affected = assessment.affected
    report.advice = recoveryAdvice('manifest_other_root')
    return report
  }

  if (assessment.status === 'baseline_record_needed') {
    if (!assessment.overridable) {
      report.error =
        'these entries were installed by an older version that did not record their contents, so this ' +
        'pull cannot prove the local copies are unmodified: ' + assessment.affected.join(', ') +
        '. Nothing was written. Run knowledge_pull with record_baseline=true once, after confirming the ' +
        'current skill folders are the state to treat as the baseline.'
      report.errorCode = 'baseline_record_needed'
      report.recoveryRequired = true
      report.affected = assessment.affected
      report.advice = recoveryAdvice('baseline_record_needed')
      return report
    }

    // ---------------------------------------------------------------- migration
    // record_baseline: adopt the current tree as the baseline. This does not write
    // to any skill directory — it only rewrites the manifest — and it requires every
    // recorded name to still exist here, so a manifest from somewhere else cannot
    // be "adopted".
    const missing = manifest.entries.filter((entry) => !existingDirs.has(entry.name)).map((entry) => entry.name)
    if (missing.length > 0) {
      report.error =
        'these entries are recorded in the manifest but missing from ' + targetRoot + ': ' +
        missing.join(', ') + '. Nothing was written.'
      report.errorCode = 'manifest_entry_missing'
      report.recoveryRequired = true
      report.affected = missing
      report.advice = recoveryAdvice('manifest_entry_missing')
      return report
    }
    const trees = []
    for (const entry of manifest.entries) {
      const absolute = join(targetRoot, entry.name)
      const tree = await treeManifest(absolute)
      if (!tree.ok) {
        report.error = 'cannot record a baseline for ' + entry.name + ': ' + tree.error
        report.errorCode = 'unsupported'
        return report
      }
      trees.push({ name: entry.name, from: entry.from, tree: tree.entries })
    }
    const written = await writeManifest(manifestPath, {
      targetRoot,
      targetRootKey: key,
      syncedAt: manifest.syncedAt,
      branch: manifest.branch || branch,
      repository: manifest.repository || repoUrl,
      entries: trees,
    })
    if (!written.ok) {
      report.error = written.message
      report.errorCode = 'manifest_unreadable'
      return report
    }
    report.ok = true
    report.status = 'baseline_recorded'
    report.errorCode = 'baseline_recorded'
    report.recorded = trees.map((entry) => ({ name: entry.name, files: entry.tree.filter((t) => t.kind === 'file').length }))
    report.note =
      'The current skill directories were recorded as the baseline. No skill file was changed. ' +
      'Run knowledge_pull again to sync.'
    report.steps.push({ step: 'record-baseline', ok: true, entries: trees.length })
    return report
  }

  // ---------------------------------------------------------------------------
  // 5. Target checks: unmanaged names, then complete-tree drift.
  // ---------------------------------------------------------------------------
  const managed = managedNames(manifest)
  const incoming = new Set(assignedNames)

  // B5: classify EVERY dirent that carries a name this run will write, not only the
  // real directories.
  //
  // `existingDirs` was built with `isDirectory()`, so a plain file, a symbolic link or
  // a junction sitting at a wanted name was invisible to the unmanaged check. The pull
  // then went ahead: a file was overwritten by a directory, or — worse, with a link —
  // the new skill was written *through* the link into whatever directory it pointed at,
  // outside the skill root entirely. And because the check ran per name it could also
  // fail only after earlier entries had already been written.
  //
  // Every candidate name is therefore classified before anything is touched, and any
  // kind this plugin did not put there is a refusal with zero writes.
  const kindsByName = new Map()
  if (existsSync(targetRoot)) {
    let dirents
    try {
      dirents = await readdir(targetRoot, { withFileTypes: true })
    } catch (error) {
      report.error = 'cannot read the skill folder: ' + String(error.message || error)
      report.errorCode = 'unsupported'
      return report
    }
    for (const dirent of dirents) {
      if (!incoming.has(dirent.name)) continue
      // lstat, not the dirent's own flags: a junction and a symlink both need to be
      // recognised, and `isDirectory()` is true for a junction on Windows.
      let info
      try {
        info = await lstat(join(targetRoot, dirent.name))
      } catch (error) {
        report.error = 'cannot classify ' + dirent.name + ': ' + String(error.message || error)
        report.errorCode = 'unsupported'
        return report
      }
      let kind
      if (info.isSymbolicLink()) kind = 'link'
      else if (info.isDirectory()) kind = 'dir'
      else if (info.isFile()) kind = 'file'
      else kind = 'other'
      kindsByName.set(dirent.name, kind)
    }
  }

  const unmanaged = [...incoming].filter((name) => kindsByName.has(name) && !managed.has(name))
  if (unmanaged.length > 0) {
    report.error =
      'these names are already used by entries this plugin did not install: ' + unmanaged.join(', ') +
      '. Nothing was written or deleted.'
    report.errorCode = 'unmanaged_target'
    report.recoveryRequired = true
    report.unmanaged = unmanaged
    report.advice = recoveryAdvice('unmanaged_target')
    return report
  }

  // A name this plugin *did* record must still be a real directory. A file, a link or a
  // junction at that name means the tree was changed under us, and writing through it
  // would not be "updating a skill" in any safe sense.
  const kindProblems = []
  for (const [name, kind] of kindsByName) {
    if (!managed.has(name) || kind === 'dir') continue
    kindProblems.push({ name, kind })
  }
  if (kindProblems.length > 0) {
    report.error =
      'these recorded skill names are no longer real directories (' +
      kindProblems.map((p) => p.name + ': ' + p.kind).join(', ') +
      '); writing through them could modify files outside the skill folder. Nothing was written or deleted.'
    report.errorCode = 'unsupported_target_kind'
    report.recoveryRequired = true
    report.kindProblems = kindProblems
    report.advice =
      'Replace each of those entries with a real directory again (or remove it) before pulling; ' +
      'this pull will not follow a link or write over a file in place of a skill directory.'
    return report
  }
  const existingRealDirs = new Set([...kindsByName].filter(([, kind]) => kind === 'dir').map(([name]) => name))

  // Every name the manifest records is compared, in full, with what is on disk now.
  //
  // The comparison deliberately covers ALL managed names, not just the ones this run
  // would replace or remove. Those two sets are built from directories that still
  // exist, so a managed directory the user deleted would fall through both of them and
  // be silently reinstalled by what looks like an ordinary pull. Deleting a skill is a
  // local change like any other, and the pull must stop and say so.
  //
  // A file added inside a managed folder is drift just as much as a changed SKILL.md:
  // the pull is about to replace the whole directory, and the user's file lives there.
  const recorded = recordedTrees(manifest)
  // Only real directories participate: the kind check above already refused anything
  // else that carried a wanted or managed name, so this set is exactly the set of
  // managed directories that can be moved aside or replaced.
  // A managed directory that is on disk but no longer upstream is removed — regardless of
  // whether it is a real directory. It may already be missing (removed by hand, or moved
  // into a backup by an earlier run under a policy that accepted that); in both cases it
  // simply leaves the manifest, and `report.removed` distinguishes the two below.
  const toRemove = [...managed].filter((name) => existsSync(join(targetRoot, name)) && !incoming.has(name))
  const toReplace = [...incoming].filter((name) => existingRealDirs.has(name))
  const drifted = []
  const notes = []

  // A directory that is missing locally but is sitting in a leftover backup was moved by
  // this plugin, not deleted by the user. The user has just confirmed (with
  // discard_backup) that they do not need those contents, so the pull that follows must
  // be allowed to restore them instead of refusing forever. Any other case of a missing
  // recorded directory is the user's deletion and still refuses below.
  // A6-2: the restorable set may only contain names this plugin MOVED ASIDE — never names
  // that happen to sit in a backup the owner asked to keep.
  //
  // It used to be built from `findLeftoverBackups()`, which returns deletable entries,
  // retained generations and scan failures together. Nothing filtered them, so a retained
  // generation's entry names landed in the set; deleting that managed directory locally then
  // looked like "the plugin moved it", the drift check was skipped, and the pull silently
  // reinstalled it and reported `ok:true, status:'synced'` — the user never saw
  // `baseline_changed`. The ownership rule is: only a backup this run actually discarded may
  // excuse a locally-missing directory.
  // No re-scan of the run tree happens here any more. The names that may be restored were
  // already collected at the moment `discard_backup` deleted the entry, from the SAME
  // `deletableBackups()` view the deletion itself used (see the discard branch above). A
  // second, independent scan was how retained generations got in: it re-read the tree after
  // the scan-failure refusal path existed, and it had no reason to be filtered.
  //
  // Restoring a name means: this plugin moved it aside AND this run was told to discard it.
  // Both halves come from the discard operation's own evidence, never from a later look.
  const restorableFromBackup = new Set([...namesInDiscardedBackup, ...namesInLiveBackups])

  for (const name of [...managed].sort()) {
    const baseline = recorded.get(name)
    if (!baseline) continue // cannot happen after assessManifest; be explicit anyway.
    const absolute = join(targetRoot, name)
    if (!existsSync(absolute)) {
      if (restorableFromBackup.has(name)) continue
      drifted.push({
        name,
        differences: ['missing locally: the recorded directory is not on disk'],
      })
      continue
    }
    const live = await treeManifest(absolute)
    if (!live.ok) {
      report.error = 'cannot inspect ' + name + ': ' + live.error + ' — refusing to write'
      report.errorCode = 'unsupported'
      return report
    }
    if (!treeManifestsEqual(baseline, live.entries)) {
      drifted.push({ name, differences: treeDifferences(baseline, live.entries) })
    }
  }

  if (drifted.length > 0 && onBaselineChange === 'fail') {
    report.error =
      'the local copies of these entries differ from what was recorded when they were pulled: ' +
      drifted.map((d) => d.name).join(', ') + '. Nothing was written. Run the pull again with ' +
      'overwrite_with_backup=true to replace them and keep a backup, or restore them by hand.'
    report.errorCode = 'baseline_changed'
    report.recoveryRequired = true
    report.drifted = drifted
    report.advice = recoveryAdvice('baseline_changed')
    return report
  }

  const keepLocal = new Set()
  if (drifted.length > 0 && onBaselineChange === 'keep-local') {
    for (const item of drifted) keepLocal.add(item.name)
    notes.push({
      code: 'baseline_kept_local',
      names: [...keepLocal].sort(),
      reason: 'these entries differ from the recorded baseline and were left untouched',
    })
  }

  // 'overwrite-with-backup': prove a complete backup *before* anything is replaced.
  // The source tree is measured, copied, and both the source and the copy are
  // measured again; only if all three agree does the backup count as usable.
  //
  // A dry run measures the source (read-only) but never copies: it reports where the
  // backup would go and what would be in it, so the plan is reviewable without the
  // copy that the plan is about.
  //
  // B2' — a drift entry whose directory is GONE has nothing to preserve. The default
  // policy refuses such an entry as `baseline_changed` and then tells the user to re-run
  // with overwrite_with_backup; that exit has to work. Measuring a missing source used
  // to fail `before.ok` and turn the whole run into `backup_incomplete`, so the advice
  // named an escape hatch that could never open. Now "no source" is its own case:
  // there is no local content to keep, so no backup is owed, the entry is reinstalled
  // from upstream, and the report says which entries were skipped and why.
  // A source that EXISTS but cannot be backed up completely keeps the old
  // `backup_incomplete` refusal, unchanged.
  const provenBackups = []
  const plannedBackups = []
  const skippedNoSource = []
  if (drifted.length > 0 && onBaselineChange === 'overwrite-with-backup') {
    const backupRoot = join(runDir || dirname(manifestPath || targetRoot), 'backups', nonceFor(now))
    for (const item of drifted) {
      const source = join(targetRoot, item.name)
      if (!existsSync(source)) {
        // Nothing local to preserve. Record it instead of silently treating the entry as
        // if it had been backed up — a reader must be able to tell the two apart.
        skippedNoSource.push({
          name: item.name,
          reason: 'the recorded directory does not exist locally, so there was no local content to back up',
          differences: item.differences,
        })
        continue
      }
      if (dryRun) {
        const measured = await treeManifest(source)
        if (!measured.ok) {
          report.error = 'cannot inspect ' + item.name + ': ' + measured.error
          report.errorCode = 'unsupported'
          return report
        }
        plannedBackups.push({
          name: item.name,
          wouldCopyFrom: source,
          wouldCopyTo: join(backupRoot, item.name),
          files: measured.entries.filter((e) => e.kind === 'file').length,
          differences: item.differences,
        })
        continue
      }
      const before = await treeManifest(source)
      const fault = await injectFault('backup-copy', { name: item.name, source })
      const destination = join(backupRoot, item.name)
      let copyError = null
      if (fault) copyError = fault
      else {
        try {
          await mkdir(backupRoot, { recursive: true })
          await cp(source, destination, { recursive: true, errorOnExist: false, force: true })
        } catch (error) {
          copyError = String(error.message || error)
        }
      }
      const afterSource = await treeManifest(source)
      const afterCopy = copyError ? { ok: false } : await treeManifest(destination)
      const complete =
        before.ok && afterSource.ok && afterCopy.ok &&
        treeManifestsEqual(before.entries, afterSource.entries) &&
        treeManifestsEqual(before.entries, afterCopy.entries)
      if (!complete) {
        report.error =
          'a complete backup of ' + item.name + ' could not be proven (' +
          (copyError || 'the directory changed while it was being copied') +
          '); nothing was replaced.'
        report.errorCode = 'backup_incomplete'
        report.recoveryRequired = true
        report.affected = [item.name]
        report.backupDir = backupRoot
        report.advice = recoveryAdvice('backup_incomplete')
        return report
      }
      provenBackups.push({ name: item.name, path: destination, tree: before.entries })
    }
    // Persistent backups hold the user's own changes. They are never swept with the
    // transient move-aside directory below, they are NOT deleted when the run succeeds
    // (owner ruling), and their absolute path is part of the report so a person can
    // find them without reconstructing anything.
    if (provenBackups.length > 0) {
      report.persistentBackups = provenBackups.map((item) => ({
        name: item.name,
        path: resolve(item.path),
        tree: item.tree,
        recoverableInto: resolve(join(targetRoot, item.name)),
        removeBy: 'delete this directory by hand when you no longer need the content it holds',
      }))
      report.persistentBackupDir = resolve(backupRoot)
    }
    if (skippedNoSource.length > 0) {
      report.skippedNoSource = skippedNoSource
      notes.push({
        code: 'backup_skipped_no_source',
        names: skippedNoSource.map((s) => s.name),
        reason: 'nothing existed locally for these entries, so no backup was taken and no local content was lost',
      })
    }
    if (provenBackups.length > 0) {
      notes.push({ code: 'backup_complete', names: provenBackups.map((b) => b.name) })
    }
  }

  if (dryRun) {
    // The preview has to agree with the run it previews. A keep-local run ends
    // partial/ok:false with baseline_kept_local, so a preview that said ok:true would
    // be telling the caller something that is not going to happen.
    report.wouldWrite = [...incoming]
    report.wouldRemove = toRemove
    report.wouldKeepLocal = [...keepLocal].sort()
    report.drifted = drifted
    report.notes = notes
    if (plannedBackups.length > 0) report.wouldBackup = plannedBackups
    if (skippedNoSource.length > 0) report.skippedNoSource = skippedNoSource
    report.plan = {
      copy: [...incoming],
      moveAside: [...new Set([...toReplace, ...toRemove])].filter((name) => !keepLocal.has(name)),
      keepLocal: [...keepLocal].sort(),
      backup: plannedBackups.map((b) => ({ name: b.name, to: b.wouldCopyTo, files: b.files })),
      // A preview of a real run has to say which entries would be replaced without a
      // backup because there is nothing local left to keep — otherwise the plan shows a
      // backup for some entries and silently omits the others.
      backupSkippedNoSource: skippedNoSource.map((s) => s.name),
      discardBackup: false,
      recordBaseline: false,
    }
    report.note = 'dry run: nothing was written, nothing was deleted'
    if (keepLocal.size > 0) {
      report.ok = false
      report.status = 'partial'
      report.errorCode = 'baseline_kept_local'
      report.error =
        'dry run: these entries differ from the recorded baseline and a real run with keep-local would ' +
        'leave them as they are: ' + [...keepLocal].join(', ')
      report.advice = recoveryAdvice('baseline_changed')
    } else {
      report.ok = true
      report.status = 'dry-run'
    }
    return report
  }

  // A managed directory the user deleted is *not* reinstalled by the default policy: the
  // drift check above already refused it. Reaching here with such a name means a policy
  // explicitly chose to rewrite it, and writing a new tree only works once the old name
  // is free — a missing name already is, so it is simply not part of any move.
  const missingLocally = new Set(drifted.filter((d) => d.differences.some((x) => /missing/.test(x))).map((d) => d.name))

  // ---------------------------------------------------------------------------
  // 6. Write phase: move aside, write, manifest last, delete the backup.
  //    A failure here is reported, not repaired.
  // ---------------------------------------------------------------------------
  const runRoot = runDir || dirname(manifestPath || targetRoot)
  const backupName = BACKUP_PREFIX + nonceFor(now)
  const backupDir = join(runRoot, backupName)
  const moved = []
  // Set the instant the new manifest is on disk, so a later failure can report the
  // difference between "the manifest still describes the old tree" and "it already
  // describes the new one".
  let manifestWritten = false

  // B8: an interrupted replacement must describe what really happened on disk.
  //
  // This used to blank `written` and `removed` before reporting, which threw away the
  // only account of the side effects the failed run had already caused — the person
  // repairing the tree then had to guess which directories had moved and which new
  // ones had appeared. No rollback is attempted; the point is a report someone can act
  // on. The fields are explicit about tense:
  //
  //   movedAside      directories that are IN the backup right now (read from the disk)
  //   writtenSoFar    new entries with their SKILL.md already written
  //   attempted       entries this run never got to
  //   manifestWritten whether the new manifest had been written before the failure
  const replaceIncomplete = async (cause, extra = {}) => {
    // Describe the backup by reading it, not by trusting the list built up above.
    const contents = await describeBackup(backupDir)
    const attempted = new Set(
      [...incoming].filter((name) => !keepLocal.has(name) && !report.written.some((w) => w.name === name)),
    )
    report.ok = false
    report.status = 'replace_incomplete'
    report.errorCode = 'replace_incomplete'
    report.error = 'the replacement did not finish: ' + cause
    report.recoveryRequired = true
    report.backupDir = backupDir
    report.backupContents = contents.entries
    report.movedAside = contents.ok ? contents.entries.map((entry) => entry.name) : [...moved]
    report.moved = report.movedAside
    report.writtenSoFar = report.written.map((w) => w.name)
    report.attempted = [...attempted].sort()
    report.keptLocal = [...keepLocal].sort()
    report.manifestWritten = manifestWritten
    report.manifestState = manifestWritten
      ? 'rewritten'
      : await readManifest(manifestPath).then(
        (read) => (read.ok ? (read.manifest ? 'unchanged (not rewritten)' : 'absent') : 'unreadable'),
        () => 'unreadable',
      )
    // `removed` stays honest: nothing was removed, directories were MOVED, and
    // `movedAside` names them.
    report.removed = []
    report.advice = recoveryAdvice('replace_incomplete', { backupDir })
    report.steps.push({ step: 'write', ok: false, code: 'replace_incomplete', cause, ...extra })
    return report
  }

  // 6a. Stage the new trees and the manifest FIRST, in a private sibling directory.
  //
  // Everything that can fail for an ordinary reason — a disk error, a permission, a
  // full volume — is made to fail here, before any existing directory has moved. That
  // matters beyond tidiness: an earlier order wrote the new manifest last *after* moving
  // directories, so a failed run left a manifest that still described the moved-away
  // trees. The next pull then saw every entry as "missing locally", reported
  // baseline_changed over damage this plugin had caused itself, and the tree could not
  // be repaired by any in-tool sequence.
  //
  // Staging first means a failure here is a clean refusal: nothing has moved, the
  // manifest is untouched, and the only residue is a staging directory that is removed
  // on the way out.
  const stagedRoot = join(runRoot, 'stage-' + nonceFor(now))
  const stagedTrees = new Map()
  try {
    for (const item of planned) {
      const name = assignedNames[planned.indexOf(item)]
      if (keepLocal.has(name)) continue
      const description = item.indexTitle || deriveDescription(item.text)
      const content = withFrontmatter(item.text, name, description, { replaceWeak: Boolean(item.indexTitle) })
      const fault = await injectFault('write-new', { name, dir: join(stagedRoot, name) })
      if (fault) {
        await rm(stagedRoot, { recursive: true, force: true }).catch(() => {})
        return noteWriteFailure('cannot write ' + name + ': ' + fault)
      }
      const stagedDir = join(stagedRoot, name)
      await mkdir(stagedDir, { recursive: true })
      await writeFile(join(stagedDir, 'SKILL.md'), content, 'utf8')
      const tree = await treeManifest(stagedDir)
      if (!tree.ok) {
        await rm(stagedRoot, { recursive: true, force: true }).catch(() => {})
        return noteWriteFailure('cannot measure staged ' + name + ': ' + tree.error)
      }
      stagedTrees.set(name, { dir: stagedDir, tree: tree.entries, from: item.from })
    }
  } catch (error) {
    await rm(stagedRoot, { recursive: true, force: true }).catch(() => {})
    return noteWriteFailure('cannot stage the new trees: ' + String(error.message || error))
  }

  // A clean refusal: nothing has moved, the manifest is untouched.
  function noteWriteFailure(cause) {
    report.ok = false
    report.status = 'failed'
    report.errorCode = 'staging_failed'
    report.error = 'the replacement did not start: ' + cause
    report.movedAside = []
    report.writtenSoFar = []
    report.attempted = [...incoming].sort()
    report.manifestWritten = false
    report.steps.push({ step: 'stage', ok: false, code: 'staging_failed', cause })
    return report
  }

  // 6b. Move every current managed directory into the backup, one rename each.
  //
  // A kept-local directory is NOT moved. keep-local exists precisely to leave the
  // user's drifted copy where the user put it; moving it aside would preserve the
  // bytes but take the directory away from under skill discovery. It is left exactly
  // in place and its baseline is carried forward unchanged.
  const directoriesToMove = [...new Set([...toReplace, ...toRemove])]
    .filter((name) => !keepLocal.has(name) && !missingLocally.has(name))
  if (directoriesToMove.length > 0) {
    try {
      await mkdir(backupDir, { recursive: true })
    } catch (error) {
      // Nothing has moved yet, so this is a clean refusal rather than a partial state.
      report.error = 'cannot create the backup directory: ' + String(error.message || error)
      report.errorCode = 'cleanup_failed'
      report.failedPaths = [backupDir]
      return report
    }
    for (const name of directoriesToMove) {
      const from = join(targetRoot, name)
      const to = join(backupDir, name)
      const fault = await injectFault('move-aside', { name, from, to })
      if (fault) return replaceIncomplete('cannot move ' + name + ' aside: ' + fault)
      try {
        await rename(from, to)
        moved.push(name)
      } catch (error) {
        return replaceIncomplete('cannot move ' + name + ' aside: ' + String(error.message || error))
      }
    }
  }

  // 6c. Install the staged trees with one rename each, so a name is either the old
  // directory or the complete new one, never a half-written mix.
  //
  // The skill root has to exist for a rename to land in it. On a first pull it does not
  // yet, and the staging rework above no longer creates it as a side effect of writing
  // files one at a time.
  try {
    await mkdir(targetRoot, { recursive: true })
  } catch (error) {
    return replaceIncomplete('cannot create the skill folder: ' + String(error.message || error))
  }
  for (const [name, staged] of stagedTrees) {
    const fault = await injectFault('install-staged', { name })
    if (fault) return replaceIncomplete('cannot install ' + name + ': ' + fault)
    try {
      await rename(staged.dir, join(targetRoot, name))
      report.written.push({ name, from: staged.from })
    } catch (error) {
      return replaceIncomplete('cannot install ' + name + ': ' + String(error.message || error))
    }
  }
  // B4b: only directories that were actually removed may be reported as removed.
  //
  // A keep-local entry is deliberately left on disk, so listing it would tell the caller
  // a skill disappeared when it did not. And a directory the user had already deleted
  // was not removed by this run either: it left the manifest, which `droppedFromManifest`
  // records separately, so the two facts are not conflated.
  // `existingRealDirs` is the set classified at the start of the run for the names this
  // run WRITES, so a managed name that is upstream-gone is not in it even though it is
  // plainly on disk. The removal ledger is therefore taken from `toRemove` — the names
  // that were actually moved into the backup this run — and nothing else.
  const movedNames = new Set(moved)
  report.removed = toRemove.filter((name) => !keepLocal.has(name) && movedNames.has(name))
  report.droppedFromManifest = toRemove.filter((name) => !keepLocal.has(name) && !movedNames.has(name))

  // 6c. Manifest last, describing what is really installed now.
  if (manifestPath) {
    const entries = []
    for (const item of planned) {
      const name = assignedNames[planned.indexOf(item)]
      if (keepLocal.has(name)) {
        // A kept-local directory is left in place and not rewritten. Its baseline stays
        // exactly what was recorded before this run — that is the whole point of
        // keep-local — so the recorded tree is carried forward verbatim.
        const recorded = recordedTrees(manifest).get(name) || []
        entries.push({ name, from: item.from, tree: recorded, keptLocal: true })
        continue
      }
      // The tree was measured on the staged copy before it was installed, so the record
      // is exactly what was written — not a re-measurement that could differ if anything
      // else touched the directory in between.
      const staged = stagedTrees.get(name)
      if (!staged) return replaceIncomplete('nothing was staged for ' + name)
      entries.push({ name, from: item.from, tree: staged.tree })
    }
    // B4b: a managed entry that this run kept locally but that is no longer upstream
    // must survive too. Iterating only the upstream plan would silently drop it from
    // the manifest, and the next pull would then see it as unmanaged and refuse.
    const plannedNames = new Set(assignedNames)
    for (const name of [...managed].sort()) {
      if (plannedNames.has(name)) continue
      if (keepLocal.has(name)) {
        const previous = manifest.entries.find((entry) => entry.name === name)
        entries.push({
          name,
          from: previous ? previous.from : null,
          tree: recordedTrees(manifest).get(name) || [],
          keptLocal: true,
          note: 'no longer upstream, but kept locally and still recorded',
        })
        continue
      }
      // Not kept local and not upstream: it is genuinely gone, so it leaves the manifest.
    }
    const written = await writeManifest(manifestPath, {
      targetRoot,
      targetRootKey: key,
      syncedAt: head.ok ? head.stdout.trim() : null,
      branch,
      repository: repoUrl,
      entries,
    })
    if (!written.ok) return replaceIncomplete(written.message)
    manifestWritten = true
  }

  report.steps.push({ step: 'write', ok: true, written: report.written.length, removed: toRemove.length })

  // 6d. Success: two different things are removed here, and they must never be
  // confused with each other.
  //
  //   1. TRANSACTIONAL leftovers — `backup-<nonce>/` (the directory the old trees were
  //      renamed into during the swap) and `stage-<nonce>/`. Both exist only so the
  //      replacement can be atomic; once it has succeeded they hold nothing anybody
  //      needs, and leaving them behind would make the NEXT pull stop on them. These
  //      are deleted, and a failure to delete them is reported with the path: it does
  //      not turn a good pull into a bad one, but it must not be silent, because the
  //      next pull will stop on it.
  //
  //   2. PERSISTENT backups — `backups/<nonce>/<entry>/`, made by overwrite-with-backup
  //      from the local copies that were about to be replaced. **These are NOT deleted
  //      on success.** They are the user's own content, saved precisely because
  //      overwrite-with-backup was going to destroy it; a run that deletes them a
  //      single step later has silently turned "keep a backup of your version" into
  //      "replace your version". The owner ruled on this explicitly: they stay, their
  //      absolute paths are reported on every reference, they are removed by hand, the
  //      plugin never cleans them up on its own, and no switch is added for it.
  //
  // The staging directory only exists if something is left in it (a failed install can
  // leave the not-yet-moved trees there); normal completion empties it via the renames.
  await rm(stagedRoot, { recursive: true, force: true }).catch(() => {})

  // `directoriesToMove.length === 0` means the swap moved nothing, so there is no
  // transient directory to remove. `provenBackups` deliberately plays no part here any
  // more: a run that only overwrote (B2' reinstall from upstream) has no `backup-<nonce>`
  // to delete either, and its persistent backups stay.
  if (directoriesToMove.length > 0) {
    const failedPaths = []
    const fault = await injectFault('cleanup-backup', { path: backupDir })
    let cleanupError = fault
    if (!cleanupError) {
      try {
        await rm(backupDir, { recursive: true, force: true })
        if (existsSync(backupDir)) cleanupError = 'the backup directory still exists after removal'
      } catch (error) {
        cleanupError = String(error.message || error)
      }
    }
    if (cleanupError) {
      failedPaths.push(backupDir)
      report.steps.push({ step: 'cleanup', ok: false, code: 'cleanup_failed', path: backupDir, detail: cleanupError })
      report.ok = false
      report.status = 'partial'
      report.cleanupFailed = true
      report.failedPaths = failedPaths
      report.errorCode = 'cleanup_failed'
      report.error = 'the sync succeeded but a backup directory could not be deleted'
      report.advice = recoveryAdvice('cleanup_failed')
      // The persistent copies, if any, are still on disk and still reported. Failing
      // here does not give anyone permission to stop naming them.
      if (provenBackups.length > 0) {
        report.persistentBackupsKept = true
      }
      return report
    }
    report.steps.push({ step: 'cleanup', ok: true, path: backupDir, detail: 'transactional move-aside directory removed' })
  }

  if (provenBackups.length > 0) {
    // Mark the generation as COMPLETE so `findLeftoverBackups` can tell a backup that
    // was finished and kept from one an interrupted run abandoned. Without the marker a
    // later pull would read it as a leftover and refuse with `backup_present` forever.
    //
    // B2'': a failure to write it is a FAILED run, not a note on a successful one.
    // Reporting `ok:true, synced` here would be self-contradicting: this run says the
    // tree is in order, and the very next run stops on a backup this one left. The
    // files themselves are fine, so the status is `partial` rather than `error`, but the
    // caller must not treat the run as finished.
    const generation = provenBackups[0].path.slice(0, provenBackups[0].path.length - provenBackups[0].name.length - 1)
    const markerPath = join(generation, BACKUP_COMPLETE_MARKER)
    let markerError = await injectFault('backup-marker', { path: markerPath })
    try {
      // A suite can force this write to fail through the documented seam (which can only
      // fail, never succeed) because a real permission denial is not constructible for an
      // owner-elevated process on this machine. When no fault is armed `markerError` is
      // null and the write runs normally.
      if (markerError) throw new Error(markerError)
      // BL-1: publish the marker ATOMICALLY. A plain writeFile that is interrupted leaves a
      // truncated file, and a truncated marker reads as `unreadable` — which (after this
      // fix) refuses every later pull. That is the safe direction, but it is avoidable:
      // write a sibling temp file completely, then `rename` it into place. `rename` onto an
      // existing name is atomic, so a reader sees either the old marker or the complete new
      // one, never a half-written one.
      const markerBody = JSON.stringify({
        complete: true,
        completedAt: new Date().toISOString(),
        entries: provenBackups.map((b) => b.name),
        note: 'kept on purpose after a successful overwrite-with-backup; delete this directory by hand when it is no longer needed',
      }, null, 2) + '\n'
      const tempMarker = markerPath + '.tmp-' + process.pid + '-' + Date.now()
      try {
        await writeFile(tempMarker, markerBody, 'utf8')
        await rename(tempMarker, markerPath)
      } catch (error) {
        // Do not leave the temp file behind to be mistaken for a second marker.
        await rm(tempMarker, { force: true }).catch(() => {})
        throw error
      }
      markerError = null
    } catch (error) {
      markerError = String(error.message || error)
    }
    report.persistentBackupMarkerPath = markerPath
    if (markerError !== null) {
      report.persistentBackupMarkerError = markerError
      notes.push({
        code: 'backup_marker_failed',
        names: provenBackups.map((b) => b.name),
        path: markerPath,
        reason: 'the kept backup could not be marked complete, so the next pull will treat it as an unfinished backup and stop',
      })
    }
    // Kept by design, on a successful run, and recorded as such so no reader can think
    // the report forgot them. `persistentBackups` itself is untouched.
    report.persistentBackupsKept = true
    report.persistentBackupNote =
      'Kept. Each entry below holds the local content that was replaced by this pull, at the ' +
      'absolute path shown. This plugin does not delete them automatically and has no switch for ' +
      'it: delete a backup directory by hand once you no longer need what is in it.'
    notes.push({
      code: 'backup_kept',
      names: provenBackups.map((b) => b.name),
      paths: provenBackups.map((b) => b.path),
      reason: 'the pre-overwrite local content was kept on disk; delete it by hand when it is no longer needed',
    })
    report.steps.push({
      step: 'persistent-backup',
      ok: true,
      kept: provenBackups.length,
      paths: provenBackups.map((b) => b.path),
    })
  }

  if (keepLocal.size > 0) {
    // keep-local did its job — the local copy was not overwritten — but the pull is
    // not complete: the user has to redo it once they have decided what to keep. The
    // status says `partial` and `ok` is false so no caller can mistake this for a
    // finished sync.
    report.ok = false
    report.status = 'partial'
    report.errorCode = 'baseline_kept_local'
    report.error =
      'these entries were kept as they are on this machine because they differ from the recorded baseline: ' +
      [...keepLocal].join(', ')
    report.advice = recoveryAdvice('baseline_changed')
  } else if (report.persistentBackupMarkerError) {
    // B2'': everything else finished, but this run left a backup the next pull cannot
    // recognise as finished. `partial` is the honest verdict: the tree is written, and
    // something is still owed — otherwise the run says "synced" now and "backup_present"
    // next time, with nobody told in between.
    report.ok = false
    report.status = 'partial'
    report.errorCode = 'backup_marker_failed'
    report.error =
      'the overwrite succeeded and the backup was kept, but its completion marker could not be written ' +
      '(the next pull will treat that backup as unfinished and stop): ' + report.persistentBackupMarkerError
    report.advice = recoveryAdvice('backup_marker_failed')
  } else {
    report.ok = true
    report.status = 'synced'
  }
  report.notes = notes
  report.syncedAt = report.head
  return report
}

/**
 * Read the mapping written by the last pull; empty when no pull has run.
 * Kept for callers that only need the names and provenance.
 */
export async function readSyncManifest(manifestPath) {
  const read = await readManifest(manifestPath)
  if (!read.ok || !read.manifest) {
    return { entries: [], syncedAt: null, branch: null, repository: null }
  }
  return {
    entries: read.manifest.entries,
    syncedAt: read.manifest.syncedAt,
    branch: read.manifest.branch,
    repository: read.manifest.repository,
    targetRoot: read.manifest.targetRoot,
    targetRootKey: read.manifest.targetRootKey,
  }
}
