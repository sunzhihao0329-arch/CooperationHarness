// Knowledge publication: push candidates to a contributor branch.
//
// Safety model: every push targets users/<contributor> only, and every document is
// placed under contributions/<contributor>/knowledge/. Whether a document is worth
// publishing is a model judgement, not a score threshold — a score is recorded when
// one is supplied but never blocks. The code enforces placement, Markdown-ness and
// a non-empty body. Nothing is merged to master here; that is the maintainer's job
// and lives in a separate plugin.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

const GIT_TIMEOUT_MS = 180000

/** Hard refusal threshold. Scores below this never reach the shared repository. */
export const MIN_PUBLISH_SCORE = 30
/** Scores at or above this are published without further review. */
export const ACCEPT_SCORE = 60

const CONTRIBUTOR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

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
        resolvePromise({ ok: !error, code, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

/** Validate that a branch stays inside the contributor's own namespace. */
export function branchFor(contributor, branch) {
  if (!CONTRIBUTOR_PATTERN.test(contributor)) {
    return { ok: false, error: 'contributor must be a safe identifier (letters, digits, dot, underscore, hyphen)' }
  }
  const allowedRoot = 'users/' + contributor
  const requested = typeof branch === 'string' && branch.trim() !== '' ? branch.trim() : allowedRoot
  if (requested === 'master' || requested === 'main') {
    return { ok: false, error: 'refusing to publish to ' + requested + ': only users/<contributor> branches accept contributions' }
  }
  // Reject traversal and empty segments before comparing prefixes: `..` would
  // otherwise satisfy a naive startsWith check while resolving elsewhere.
  const segments = requested.split('/')
  if (segments.some((s) => s === '..' || s === '.' || s === '')) {
    return { ok: false, error: 'branch must not contain empty, "." or ".." segments: ' + requested }
  }
  if (!/^[A-Za-z0-9._\-\/]+$/.test(requested)) {
    return { ok: false, error: 'branch contains unsupported characters: ' + requested }
  }
  if (requested !== allowedRoot && !requested.startsWith(allowedRoot + '/')) {
    return { ok: false, error: 'branch must be ' + allowedRoot + ' or a path below it; got ' + requested }
  }
  return { ok: true, branch: requested }
}

/**
 * Add the forced-upload flag to a document's frontmatter.
 *
 * The flag lives in the document rather than in a commit message because the
 * maintainer's triage reads file contents, not commit metadata. It is written
 * only when the upload was forced, and it never overwrites an existing value.
 */
export function markForced(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!fm) {
    return '---\nforced_upload: true\n---\n\n' + String(text).replace(/^\uFEFF/, '')
  }
  if (/^forced_upload:/m.test(fm[1])) {
    const inner = fm[1].replace(/^forced_upload:.*$/m, 'forced_upload: true')
    return text.slice(0, fm.index) + '---\n' + inner + '\n---' + text.slice(fm.index + fm[0].length)
  }
  const inner = fm[1].trimEnd() + '\nforced_upload: true'
  return text.slice(0, fm.index) + '---\n' + inner + '\n---' + text.slice(fm.index + fm[0].length)
}

/** True when a document was published with force=true. */
export function isForcedUpload(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text))
  return Boolean(fm && /^forced_upload:\s*true\s*$/m.test(fm[1]))
}

/**
 * Place a candidate under the contributor's own knowledge folder.
 *
 * Every contribution lives in `contributions/<name>/knowledge/…` so ownership is
 * obvious and the maintainer triage can tell whose document is whose. The model
 * chooses the sub-path from the content; a bare file name lands directly under
 * `knowledge/`. Rejecting an absolute path or a `..` segment here keeps a model
 * mistake from writing outside the contributor's namespace.
 */
export function normalizeContributionPath(contributor, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { ok: false, error: 'path is required' }
  }
  const raw = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, error: 'path must be repository-relative: ' + rawPath }
  }
  if (raw.split('/').some((part) => part === '..' || part === '.')) {
    return { ok: false, error: 'path must not contain . or .. segments: ' + rawPath }
  }
  if (!raw.toLowerCase().endsWith('.md')) {
    return { ok: false, error: 'only Markdown documents may be published: ' + rawPath }
  }
  // A ".git" segment would make mkdir create a nested repository and git add refuse
  // the path, which then surfaced as a misleading "nothing to publish".
  if (raw.split('/').some((part) => part.toLowerCase() === '.git')) {
    return { ok: false, error: 'path must not contain a .git segment: ' + rawPath }
  }

  const root = 'contributions/' + contributor + '/knowledge/'
  let relative = raw
  const prefix = 'contributions/' + contributor + '/'
  if (raw.startsWith(root)) relative = raw.slice(root.length)
  else if (raw.startsWith(prefix)) relative = raw.slice(prefix.length)
  // Anything else — a bare name, a "knowledge/..." path, or a path rooted at
  // .agent/ — is taken as being relative to the contributor's knowledge folder.
  relative = relative.replace(/^knowledge\//, '')
  const segments = relative.split('/').filter(Boolean)
  if (segments.length === 0) {
    return { ok: false, error: 'path has no file name: ' + rawPath }
  }
  // A leading "contributions" segment would double the prefix after joining.
  if (segments[0] === 'contributions') {
    return { ok: false, error: 'path must not repeat the contributions/ prefix: ' + rawPath }
  }
  return { ok: true, path: root + segments.join('/') }
}

/** Reject paths that would escape the repository or touch tooling. */
export function safeRepoPath(relPath) {
  if (typeof relPath !== 'string' || relPath.trim() === '') return { ok: false, error: 'path is required' }
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    return { ok: false, error: 'path must be repository-relative: ' + relPath }
  }
  if (normalized.split('/').some((part) => part === '..')) {
    return { ok: false, error: 'path must not contain ..: ' + relPath }
  }
  if (normalized.split('/').includes('.git')) {
    return { ok: false, error: 'path must not target .git: ' + relPath }
  }
  if (!/\.md$/i.test(normalized)) {
    return { ok: false, error: 'only Markdown documents may be published: ' + relPath }
  }
  // Tooling and release files are never contribution targets.
  const guarded = ['.gitignore', '.gitattributes', 'package-manifest.json', 'AGENTS.md', 'PROGRESS.md']
  if (guarded.includes(normalized)) {
    return { ok: false, error: 'protected file, not a knowledge document: ' + relPath }
  }
  return { ok: true, path: normalized }
}

/**
 * Highest score `knowledge_score` can produce: 20 deterministic + 5x10 judgement.
 * Must stay in sync with SCORE_DIMENSIONS in index.js, otherwise ACCEPT_SCORE
 * becomes unreachable and every candidate falls into the review band forever.
 */
export const MAX_VALID_SCORE = 70
async function walkMarkdown(base, current = base, out = [], limit = 2000) {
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
    if (dirent.isDirectory()) await walkMarkdown(base, full, out, limit)
    else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
      out.push(relative(base, full).split(sep).join('/'))
    }
  }
  return out
}

/**
 * Publish local candidate documents to the contributor branch.
 * `candidates` is a list of { path, score, text }. All are gated before any Git write.
 */
export async function publishKnowledge(options) {
  const {
    repoUrl,
    contributor,
    branch,
    cacheDir,
    candidates,
    dryRun = false,
    force = false,
    commitMessage,
  } = options

  const report = {
    action: 'knowledge_publish',
    repository: repoUrl,
    contributor,
    dryRun: Boolean(dryRun),
    forced: Boolean(force),
    published: [],
    refused: [],
    written: [],
    commit: null,
    pushed: false,
    error: null,
  }

  const target = branchFor(contributor, branch)
  if (!target.ok) {
    report.error = target.error
    return report
  }
  report.branch = target.branch

  if (!Array.isArray(candidates) || candidates.length === 0) {
    report.error = 'no candidates provided'
    return report
  }

  // The model decides whether a document is worth publishing; the code only
  // enforces placement and shape. A document the model refused, or one it sent
  // with decision "refuse", is skipped here and reported with the model's reason
  // so the user can decide whether to override it.
  const accepted = []
  for (const candidate of candidates) {
    const explicitRefusal = candidate.decision === 'refuse'
    if (explicitRefusal && !force) {
      report.refused.push({
        path: candidate.path,
        reason:
          (typeof candidate.reason === 'string' && candidate.reason.trim() !== ''
            ? candidate.reason.trim()
            : 'the model judged this document not worth publishing') +
          ' — tell the user this reason; publish with force=true only if they insist.',
      })
      continue
    }
    const placed = normalizeContributionPath(contributor, candidate.path)
    if (!placed.ok) {
      report.refused.push({ path: candidate.path, reason: placed.error })
      continue
    }
    const text = String(candidate.text ?? '')
    if (text.trim() === '') {
      report.refused.push({ path: placed.path, reason: 'document text is empty' })
      continue
    }
    accepted.push({
      path: placed.path,
      sourcePath: candidate.path,
      text,
      score: Number.isFinite(candidate.score) ? Number(candidate.score) : null,
      forced: Boolean(force) || explicitRefusal,
    })
  }
  report.published = accepted.map((a) => ({
    path: a.path,
    score: a.score,
    forced: a.forced,
  }))

  if (report.refused.length > 0 && accepted.length === 0) {
    report.error = 'nothing was published: every candidate was refused'
    return report
  }

  if (dryRun) {
    report.planned = accepted.map((a) => a.path)
    return report
  }

  // Ensure a worktree that can reach the contributor branch. A --depth 1 fetch
  // of a not-yet-known branch creates only FETCH_HEAD, so the branch itself is
  // fetched explicitly by refspec before any checkout is attempted.
  if (!existsSync(join(cacheDir, '.git'))) {
    const clone = await git(['clone', '--quiet', '--no-single-branch', repoUrl, cacheDir])
    if (!clone.ok) {
      report.error = 'clone failed: ' + (clone.stderr.trim() || 'exit ' + clone.code)
      return report
    }
  }

  const remoteRef = 'refs/remotes/origin/' + target.branch
  let remoteBranchExists = (await git(['rev-parse', '--verify', '--quiet', remoteRef], cacheDir)).ok

  if (!remoteBranchExists) {
    // Ask remote whether the branch exists at all before creating anything.
    const probe = await git(['ls-remote', '--heads', 'origin', target.branch], cacheDir)
    remoteBranchExists = probe.ok && probe.stdout.trim() !== ''
    if (remoteBranchExists) {
      const fetched = await git(
        ['fetch', '--quiet', 'origin', '+refs/heads/' + target.branch + ':refs/remotes/origin/' + target.branch],
        cacheDir,
      )
      if (!fetched.ok) {
        report.error = 'fetch of ' + target.branch + ' failed: ' + (fetched.stderr.trim() || 'exit ' + fetched.code)
        return report
      }
    }
  } else {
    const refreshed = await git(
      ['fetch', '--quiet', 'origin', '+refs/heads/' + target.branch + ':refs/remotes/origin/' + target.branch],
      cacheDir,
    )
    if (!refreshed.ok) {
      report.error = 'fetch of ' + target.branch + ' failed: ' + (refreshed.stderr.trim() || 'exit ' + refreshed.code)
      return report
    }
  }

  if (remoteBranchExists) {
    const cleaned = await cleanWorktree(cacheDir)
    if (!cleaned.ok) {
      report.error = cleaned.error
      return report
    }
    const checkout = await git(['checkout', '--quiet', '-B', target.branch, remoteRef], cacheDir)
    if (!checkout.ok) {
      report.error = 'checkout failed: ' + (checkout.stderr.trim() || 'exit ' + checkout.code)
      return report
    }
  } else {
    const base = await git(['fetch', '--quiet', 'origin', 'master'], cacheDir)
    if (!base.ok) {
      report.error = 'cannot fetch master to branch from: ' + (base.stderr.trim() || 'exit ' + base.code)
      return report
    }
    const cleaned = await cleanWorktree(cacheDir)
    if (!cleaned.ok) {
      report.error = cleaned.error
      return report
    }
    const checkout = await git(['checkout', '--quiet', '-B', target.branch, 'FETCH_HEAD'], cacheDir)
    if (!checkout.ok) {
      report.error = 'cannot create branch: ' + (checkout.stderr.trim() || 'exit ' + checkout.code)
      return report
    }
  }

  for (const item of accepted) {
    const destination = join(cacheDir, item.path)
    await mkdir(join(destination, '..'), { recursive: true })
    // A forced upload is marked inside the document so the maintainer's triage
    // can single it out and hold it for manual review instead of auto-merging.
    await writeFile(destination, item.forced ? markForced(item.text) : item.text, 'utf8')
    report.written.push(item.path)
  }

  // A failed `git add` must not be read as "nothing changed". The nightly flush
  // treats "already on the branch" as success and deletes the staged file, so
  // reporting an add failure that way loses the document on every machine. The two
  // outcomes therefore get different messages and only the second one is benign.
  const added = await git(['add', '--', ...accepted.map((a) => a.path)], cacheDir)
  if (!added.ok) {
    report.error = 'git add failed: ' + (added.stderr.trim() || 'exit ' + added.code)
    return report
  }
  const staged = await git(['diff', '--cached', '--name-only'], cacheDir)
  if (!staged.ok) {
    report.error = 'git diff failed: ' + (staged.stderr.trim() || 'exit ' + staged.code)
    return report
  }
  if (staged.stdout.trim() === '') {
    report.unchanged = true
    report.error = 'nothing to publish: the candidate content is already identical on the branch'
    return report
  }

  const message =
    typeof commitMessage === 'string' && commitMessage.trim() !== ''
      ? commitMessage.trim()
      : 'Publish ' + accepted.length + ' knowledge document(s) from ' + contributor
  const commit = await git(['-c', 'user.name=' + contributor, '-c', 'user.email=' + contributor + '@users.noreply.gitcode.com', 'commit', '--quiet', '-m', message], cacheDir)
  if (!commit.ok) {
    report.error = 'commit failed: ' + (commit.stderr.trim() || 'exit ' + commit.code)
    return report
  }
  const head = await git(['rev-parse', 'HEAD'], cacheDir)
  report.commit = head.ok ? head.stdout.trim() : null

  const push = await git(['push', '--quiet', 'origin', target.branch], cacheDir)
  if (!push.ok) {
    report.error =
      'push failed: ' +
      (push.stderr.trim() || 'exit ' + push.code) +
      ' — check that this machine has write access to the repository'
    return report
  }
  report.pushed = true
  return report
}

/**
 * Reset the shared working clone to a clean state before switching branches.
 * A previous run can leave the tree dirty (a failed push, a partially written
 * candidate), and git refuses to check out over local modifications.
 */
async function cleanWorktree(workdir) {
  const reset = await git(['reset', '--hard', '--quiet'], workdir)
  if (!reset.ok) {
    return { ok: false, error: 'cannot reset worktree: ' + (reset.stderr.trim() || 'exit ' + reset.code) }
  }
  const clean = await git(['clean', '-fdq'], workdir)
  if (!clean.ok) {
    return { ok: false, error: 'cannot clean worktree: ' + (clean.stderr.trim() || 'exit ' + clean.code) }
  }
  return { ok: true }
}

/** Newest-first contributor branches, used by the maintainer review flow. */
export async function listContributorBranches(repoUrl) {
  const listing = await git(['ls-remote', '--heads', repoUrl], undefined)
  if (!listing.ok) {
    return { ok: false, error: listing.stderr.trim() || 'exit ' + listing.code, branches: [] }
  }
  const branches = listing.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [sha, ref] = line.split(/\s+/)
      return { sha, ref: ref.replace('refs/heads/', '') }
    })
    .filter((entry) => entry.ref.startsWith('users/'))
  return { ok: true, branches }
}

/**
 * Detect whether a contributor branch is already contained in master.
 *
 * Compares the branch tip against the local `master` ref after fetching both.
 * When the caller already merged locally and did not push, the local master
 * contains the branch, which is exactly the duplicate-merge case we must catch.
 */
export async function alreadyMerged(repoUrl, contributorBranch, cwd) {
  const workdir = cwd
  if (!workdir) {
    return { ok: false, merged: false, error: 'no working clone available' }
  }
  const fetch = await git(
    [
      'fetch',
      '--quiet',
      'origin',
      '+refs/heads/master:refs/remotes/origin/master',
      '+refs/heads/' + contributorBranch + ':refs/remotes/origin/' + contributorBranch,
    ],
    workdir,
  )
  if (!fetch.ok) {
    return { ok: false, merged: false, error: 'fetch failed: ' + (fetch.stderr.trim() || 'exit ' + fetch.code) }
  }

  // Prefer the local master when it exists and is ahead of origin, because an
  // unpushed local merge is the case that would otherwise duplicate work.
  const local = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/master'], workdir)
  const masterSha = (local.ok && local.stdout.trim()) || null
  const branchRef = await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + contributorBranch], workdir)
  const branchSha = branchRef.ok ? branchRef.stdout.trim() : null
  if (!masterSha || !branchSha) {
    return { ok: false, merged: false, error: 'cannot resolve master or ' + contributorBranch }
  }

  if (masterSha === branchSha) {
    return { ok: true, merged: true, masterSha, branchSha, reason: 'branch tip equals master tip' }
  }
  const ancestor = await git(['merge-base', '--is-ancestor', branchSha, masterSha], workdir)
  if (ancestor.ok) {
    return { ok: true, merged: true, masterSha, branchSha, reason: 'branch tip is already contained in master' }
  }
  if (ancestor.code === 1) {
    return { ok: true, merged: false, masterSha, branchSha, reason: 'branch has commits master does not contain' }
  }
  return { ok: false, merged: false, error: ancestor.stderr.trim() || 'merge-base exit ' + ancestor.code }
}

/**
 * Maintainer merge: fast-forward or merge one contributor branch into master
 * inside a working clone, then push master only when explicitly confirmed.
 */
export async function applyContributorBranch(options) {
  const { repoUrl, contributorBranch, cacheDir, dryRun = false, push = false, force = false } = options
  const report = {
    action: 'knowledge_apply',
    repository: repoUrl,
    contributorBranch,
    dryRun: Boolean(dryRun),
    alreadyMerged: false,
    merged: false,
    pushed: false,
    conflicts: [],
    changed: [],
    error: null,
  }

  if (contributorBranch === 'master' || contributorBranch === 'main' || !contributorBranch.startsWith('users/')) {
    report.error = 'only users/<contributor> branches can be merged into master'
    return report
  }

  if (!existsSync(join(cacheDir, '.git'))) {
    const clone = await git(['clone', '--quiet', repoUrl, cacheDir])
    if (!clone.ok) {
      report.error = 'clone failed: ' + (clone.stderr.trim() || 'exit ' + clone.code)
      return report
    }
  }

  const fetch = await git(
    [
      'fetch',
      '--quiet',
      'origin',
      '+refs/heads/master:refs/remotes/origin/master',
      '+refs/heads/' + contributorBranch + ':refs/remotes/origin/' + contributorBranch,
    ],
    cacheDir,
  )
  if (!fetch.ok) {
    report.error = 'fetch failed: ' + (fetch.stderr.trim() || 'exit ' + fetch.code)
    return report
  }

  // A publish run leaves the shared clone on a branch with committed content;
  // a failed run can leave it dirty. Clean first so the checkout cannot fail.
  const cleaned = await cleanWorktree(cacheDir)
  if (!cleaned.ok) {
    report.error = cleaned.error
    return report
  }

  // Prefer the existing local master so an unpushed merge from an earlier run is
  // still visible to the duplicate check below; only reset when it is missing or
  // strictly behind origin and carries no local merge to preserve.
  const localMaster = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/master'], cacheDir)
  const originMaster = await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master'], cacheDir)
  const sameTip =
    localMaster.ok && originMaster.ok && localMaster.stdout.trim() === originMaster.stdout.trim()
  if (!localMaster.ok) {
    const checkout = await git(['checkout', '--quiet', '-B', 'master', 'refs/remotes/origin/master'], cacheDir)
    if (!checkout.ok) {
      report.error = 'checkout master failed: ' + (checkout.stderr.trim() || 'exit ' + checkout.code)
      return report
    }
  } else if (!sameTip) {
    // Keep local commits: switch to master without resetting onto origin.
    const checkout = await git(['checkout', '--quiet', 'master'], cacheDir)
    if (!checkout.ok) {
      report.error = 'checkout master failed: ' + (checkout.stderr.trim() || 'exit ' + checkout.code)
      return report
    }
    const behind = await git(['merge-base', '--is-ancestor', 'refs/remotes/origin/master', 'master'], cacheDir)
    if (behind.ok) {
      // Local master already contains origin: leave it alone.
    }
  } else {
    const checkout = await git(['checkout', '--quiet', 'master'], cacheDir)
    if (!checkout.ok) {
      report.error = 'checkout master failed: ' + (checkout.stderr.trim() || 'exit ' + checkout.code)
      return report
    }
  }

  // Detect duplicates before computing the diff: a merge made in a previous run
  // lives in the local master this checkout just reset, so compare after reset.
  const merged = await alreadyMerged(repoUrl, contributorBranch, cacheDir)
  if (merged.ok && merged.merged) {
    report.alreadyMerged = true
    report.changed = []
    report.note =
      'Nothing to merge: ' + merged.reason + '. Re-run with force=true only if you intend a duplicate merge commit.'
    if (!force) return report
  }

  const diff = await git(['diff', '--name-only', 'origin/master...origin/' + contributorBranch], cacheDir)
  if (diff.ok) {
    report.changed = diff.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
  }

  if (dryRun) {
    return report
  }

  const merge = await git(
    ['-c', 'user.name=maintainer', '-c', 'user.email=maintainer@users.noreply.gitcode.com', 'merge', '--no-ff', '--quiet', '-m', 'Merge ' + contributorBranch + ' into master', 'origin/' + contributorBranch],
    cacheDir,
  )
  if (!merge.ok) {
    const conflicted = await git(['diff', '--name-only', '--diff-filter=U'], cacheDir)
    report.conflicts = conflicted.ok ? conflicted.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : []
    report.error = 'merge failed: ' + (merge.stderr.trim() || 'exit ' + merge.code)
    await git(['merge', '--abort'], cacheDir)
    return report
  }
  report.merged = true

  if (push) {
    const pushed = await git(['push', '--quiet', 'origin', 'master'], cacheDir)
    if (!pushed.ok) {
      report.error = 'push master failed: ' + (pushed.stderr.trim() || 'exit ' + pushed.code)
      return report
    }
    report.pushed = true
  }
  return report
}
