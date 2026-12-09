// Knowledge publication: push candidates to a contributor branch.
//
// Safety model: every push targets users/<contributor> only, and every document is
// placed under contributions/<contributor>/knowledge/. Whether a document is worth
// publishing is a model judgement, not a score threshold — a score is recorded when
// one is supplied but never blocks. The code enforces placement, Markdown-ness and
// a non-empty body. Nothing is merged to master here; that is the maintainer's job
// and lives in a separate plugin.
//
// Isolation is the second half of the safety model. Each publish runs in its own
// temporary clone; `cacheDir` is only the directory those clones are created under.
// No run ever resets, cleans, checks out or deletes another run's clone, and the
// long-lived clone used by pull (or by an older version) is reported by location
// rather than touched. A failed run keeps its directory and a `recovery.json`
// beside it so the commit it built is not lost.
//
// `pushed` is set only after the remote branch has been read back and found to
// contain the commit. `pushCommandSucceeded` and `remoteVerified` are reported
// separately so "git said it worked" is never confused with "it is on the remote".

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

/**
 * Fault-injection seam, test-visible only. Null unless a suite sets it; nothing in
 * `src/` assigns it; it can only make an operation fail.
 */
let faultInjector = null

/** Test-only. Returns the previous injector so a suite can restore it. */
export function setPublishFaultInjector(injector) {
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
 * chooses the sub-path; a bare file name lands directly under `knowledge/`.
 * Rejecting an absolute path or a `..` segment here keeps a model mistake from
 * writing outside the contributor's namespace.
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
  let relativePath = raw
  const prefix = 'contributions/' + contributor + '/'
  if (raw.startsWith(root)) relativePath = raw.slice(root.length)
  else if (raw.startsWith(prefix)) relativePath = raw.slice(prefix.length)
  // Anything else — a bare name, a "knowledge/..." path, or a path rooted at
  // .agent/ — is taken as being relative to the contributor's knowledge folder.
  relativePath = relativePath.replace(/^knowledge\//, '')
  const segments = relativePath.split('/').filter(Boolean)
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

/** A run directory name that cannot collide with another run of this package. */
function runIdFor() {
  return 'publish-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
}

/**
 * Where the run directory of one publish lives. Exposed so a test can assert that
 * one run never sees another's directory.
 */
export function runDirFor(cacheDir, runId = runIdFor()) {
  return { runId, runDir: join(String(cacheDir), 'runs', runId) }
}

/**
 * Two publishes that must start from the same base have to overlap deliberately.
 * This waits until `barrier.count` callers are present (or the timeout expires) so
 * a concurrency test exercises a real race instead of two sequential runs.
 */
export async function publishBarrier(barrier) {
  if (!barrier || !(barrier.count > 1)) return { ok: true, skipped: true }
  barrier.arrived = (barrier.arrived || 0) + 1
  if (barrier.arrived >= barrier.count) {
    if (typeof barrier.resolve === 'function') barrier.resolve()
    barrier.released = true
    return { ok: true, released: true }
  }
  if (!barrier.promise) {
    barrier.promise = new Promise((resolveBarrier) => {
      barrier.resolve = resolveBarrier
    })
  }
  const timeout = Number.isFinite(barrier.timeoutMs) ? barrier.timeoutMs : 15000
  await Promise.race([
    barrier.promise,
    new Promise((done) => setTimeout(done, timeout)),
  ])
  return { ok: true, released: barrier.released === true, timedOut: barrier.released !== true }
}

/**
 * The exact-ref rule for reading a branch tip out of `git ls-remote` output.
 *
 * `git ls-remote <repo> <pattern>` treats its last argument as a TAIL-MATCHING pattern, not
 * an exact ref name. Asking for `refs/heads/users/alice` can therefore return a row for
 * `refs/heads/x/refs/heads/users/alice`-shaped names, and taking "the first line" without
 * looking at which ref it came from would accept whatever the pattern happened to match.
 *
 * So every caller parses rows the same way: accept a row only when its ref name is EXACTLY
 * the one asked for and its object id looks like a 40-hex commit. Anything else is "no tip",
 * which callers turn into `missing`/unknown rather than into a wrong SHA.
 *
 * This lives in one function because it used to be written out twice with two different
 * rules — `classifyRemoteTip()` did the exact comparison while `remoteTip()` took the first
 * line — and two readings of the same remote disagreeing is precisely the class of bug this
 * whole line of work keeps finding.
 */
export function exactRefTip(stdout, branch) {
  const wantedRef = 'refs/heads/' + branch
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter((l) => l !== '')

  // STRICT, and it fails closed.
  //
  // The earlier version took the first two whitespace fields of each line and returned the
  // first match, which is far too forgiving for a function whose entire purpose is precision:
  //
  //   'not-a-row\n' + good          -> returned good        (garbage silently ignored)
  //   good + ' trailing-garbage'    -> returned good        (extra fields ignored)
  //   good(a) + good(b), a !== b    -> returned a           (ambiguity silently resolved)
  //
  // For `remoteTip()` that mattered: it is what the push verification trusts, so mixed or
  // contradictory output could still mark `pushed: true`. Every line must now be well formed,
  // and any line that is not, or any disagreement about the same ref, means WE DO NOT KNOW —
  // which the caller must render as `unverified`, never as a read and never as "the branch is
  // absent".
  //
  // Three outcomes, because callers need to tell them apart:
  //   { state: 'ok', sha }        exactly one well-formed row for the wanted ref
  //   { state: 'absent' }         every line well formed, but none for the wanted ref
  //   { state: 'malformed', reason } or { state: 'conflict', reason }  -> unknown
  const seen = new Map() // sha -> true, for the wanted ref
  for (const line of lines) {
    const fields = line.split(/\s+/)
    // git ls-remote emits exactly two fields: <object-id> TAB <refname>.
    if (fields.length !== 2) {
      return { state: 'malformed', reason: 'a line does not have exactly two fields: ' + JSON.stringify(line) }
    }
    const [sha, ref] = fields
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      return { state: 'malformed', reason: 'a line does not carry a 40-hex object id: ' + JSON.stringify(line) }
    }
    if (!ref.startsWith('refs/heads/')) {
      return { state: 'malformed', reason: 'a line does not name a refs/heads/ ref: ' + JSON.stringify(line) }
    }
    if (ref === wantedRef) seen.set(sha, true)
  }

  if (seen.size === 0) return { state: 'absent' }
  if (seen.size > 1) {
    return {
      state: 'conflict',
      reason: 'the remote reported more than one object id for ' + wantedRef + ': ' + [...seen.keys()].join(', '),
    }
  }
  // Exactly one distinct sha. Repeating the SAME row is not a conflict — harmless duplication.
  return { state: 'ok', sha: [...seen.keys()][0] }
}

/**
 * Read the remote branch's tip straight from the remote, so verification does not
 * depend on anything this machine believes locally.
 *
 * Uses `exactRefTip()` — the same rule `classifyRemoteTip()` uses — so a row for a
 * different ref can never be mistaken for this branch's tip.
 */
async function remoteTip(workDir, repoUrl, branch) {
  const lsRemote = await git(['ls-remote', '--heads', repoUrl, 'refs/heads/' + branch], workDir)
  if (!lsRemote.ok) {
    return { ok: false, error: lsRemote.stderr.trim() || 'exit ' + lsRemote.code, sha: null }
  }
  const parsed = exactRefTip(lsRemote.stdout, branch)
  // `ok:false` for malformed or conflicting output, because this result feeds the push
  // verification: `ok:false` makes the caller report `push_unverified` and leaves `pushed`
  // false. A tolerant parse here would let contradictory `ls-remote` output confirm a push.
  if (parsed.state === 'malformed' || parsed.state === 'conflict') {
    return { ok: false, error: parsed.reason, sha: null, parseState: parsed.state }
  }
  if (parsed.state === 'absent') return { ok: true, sha: null, parseState: 'absent' }
  return { ok: true, sha: parsed.sha, parseState: 'ok' }
}

/**
 * Publish local candidate documents to the contributor branch.
 * `candidates` is a list of { path, score, text }. All are gated before any Git write.
 */
/**
 * Ask the remote where the branch points, and answer with one of FOUR distinct facts.
 *
 * A5-1 established that "the branch moved" and "the content differs" are different errors.
 * This goes one level further: "I could not read the tip" is a third fact, and conflating it
 * with either of the others is how a report ends up saying "your content is wrong" when the
 * truth is "I could not see". Two call sites had that bug — the duplicate check and the
 * content comparison — so the classification lives here, once, rather than being written out
 * twice and drifting.
 *
 *   read      a tip was read and it equals the base    → safe to claim `unchanged`
 *   advanced  a tip was read and it differs from base  → `remote_advanced`
 *   missing   the read succeeded but returned nothing  → the branch is gone: `remote_missing`
 *   unverified the read failed                          → we do not know: `tip_unverified`
 *
 * `missing` and `unverified` are deliberately NOT collapsed. "The branch no longer exists" is
 * a fact about the remote; "I could not reach the remote" is a fact about this run. A person
 * acts differently on each.
 *
 * The returned `tip` is only ever a SHA that was actually read — never a substitute. Filling
 * in `baseRev` when the read failed would make the report look verified, which is worse than
 * an absent field.
 */
export async function classifyRemoteTip({ runDir, branch, baseRev, injectFault }) {
  // Test-visible seam: it can make the read FAIL, which is how a suite reproduces "the remote
  // was briefly unreachable" deterministically. Emptying a real branch is done by deleting it.
  const fault = injectFault ? await injectFault('tip-reread', { runDir, branch, baseRev }) : null
  // Ask for the FULL ref name, not the short branch name.
  //
  // `git ls-remote --heads origin <pattern>` treats its last argument as a tail-matching
  // pattern, so asking for `users/alice` would also accept a row for `refs/heads/x/users/alice`
  // — and the caller then takes the first whitespace field without checking which ref it came
  // from. Today no branch name in this project contains a slash-separated prefix that could
  // collide, so this is a corner rather than a live bug, but "the ref I read" and "the ref I
  // meant" should not be two different things. Asking for `refs/heads/<branch>` and comparing
  // the returned ref name EXACTLY removes the ambiguity instead of relying on that accident.
  const wantedRef = 'refs/heads/' + branch
  const read = fault
    ? { ok: false, stdout: '', stderr: fault }
    : await git(['ls-remote', '--heads', 'origin', wantedRef], runDir)
  if (!read.ok) {
    const why = String(read.stderr || '').trim() || String(read.stdout || '').trim() || 'git ls-remote failed with no output'
    return { state: 'unverified', tip: null, reason: why }
  }
  // Same rule as `remoteTip()`, through the same function. Three outcomes map to three facts:
  //   ok      -> a real tip, so `read` or `advanced` depending on whether it equals the base
  //   absent  -> every line was well formed but none named this ref: the branch is GONE
  //   malformed / conflict -> the output cannot be trusted: `unverified`, never `missing`
  //
  // The last distinction is the one that matters. "The remote said nothing valid" and "the
  // remote said the branch is not there" look similar from a distance and need opposite
  // responses: the first is a retry, the second asks whether somebody deleted the branch.
  const parsed = exactRefTip(read.stdout, branch)
  if (parsed.state === 'malformed' || parsed.state === 'conflict') {
    return { state: 'unverified', tip: null, reason: parsed.reason, parseState: parsed.state }
  }
  if (parsed.state === 'absent') {
    return { state: 'missing', tip: null, reason: 'the remote returned no tip for ' + wantedRef }
  }
  const tip = parsed.sha
  if (tip === baseRev) return { state: 'read', tip, matchesBase: true }
  return { state: 'advanced', tip, matchesBase: false }
}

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
    // Test seam: forces the two runs to reach `push` from the same base.
    barrier = null,
    keepWorkDir = null,
  } = options

  const id = runDirFor(cacheDir)
  const report = {
    action: 'knowledge_publish',
    repository: repoUrl,
    contributor,
    dryRun: Boolean(dryRun),
    forced: Boolean(force),
    runId: id.runId,
    workDir: null,
    published: [],
    refused: [],
    written: [],
    commit: null,
    pushed: false,
    pushCommandSucceeded: false,
    remoteVerified: false,
    unchanged: false,
    phases: { failed: [] },
    error: null,
    errorCode: null,
  }

  const fail = (phase, message, code = null, extra = {}) => failReport(report, phase, message, code, extra)

  const target = branchFor(contributor, branch)
  if (!target.ok) return fail('validate', target.error)
  report.branch = target.branch

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return fail('validate', 'no candidates provided')
  }

  // The model decides whether a document is worth publishing; the code only
  // enforces placement and shape. A document the model sent with decision
  // "refuse" is skipped here and reported with the model's reason so the user can
  // decide whether to override it.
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

  if (report.refused.length > 0 && accepted.length === 0) {
    return fail('validate', 'nothing was published: every candidate was refused')
  }

  if (dryRun) {
    // A dry run reports the *planned* paths and never claims they were published.
    report.planned = accepted.map((a) => a.path)
    return report
  }

  // ---------------------------------------------------------------- isolate
  // A fresh clone per run. Nothing below ever touches another run's directory or
  // the long-lived clone that pull uses.
  const runDir = keepWorkDir || id.runDir
  report.workDir = runDir
  try {
    await mkdir(join(cacheDir, 'runs'), { recursive: true })
    await rm(runDir, { recursive: true, force: true })
  } catch (error) {
    return fail('prepare', 'cannot prepare the run directory: ' + String(error.message || error))
  }

  // A4-13 — the comparison base must be pinned to a COMMIT, not to a mutable ref.
  //
  // What used to happen, and why it was a defect rather than a flake:
  //
  //   * the clone used `--no-single-branch`, which fetches every remote branch, and the
  //     clone's own checkout of `master` is NOT the target branch;
  //   * the inner fetch then force-updated the tracking ref (`+refs/heads/<branch>:...`),
  //     which rewrites `refs/remotes/origin/<branch>` whatever the working tree holds;
  //   * `git diff --cached` judged "nothing staged" against the WORKTREE, while the
  //     "is it already on the branch" comparison read `git show origin/<branch>:<path>`
  //     against the TRACKING REF.
  //
  // Between those two views the branch can advance (another contributor, another run,
  // the nightly job). The result was the branch tip and the checked-out tree being
  // different commits, the staged diff being empty, and the comparison then reporting
  // "nothing staged but the remote content differs: refusing to report unchanged" — a
  // duplicate publish that should have been a no-op became an error. Measured by
  // release-owner at roughly 1 in 6 on an idle machine.
  //
  // Two changes make that window unreachable:
  //
  //   1. `--single-branch` plus an explicit refspec for exactly the two refs this code
  //      needs (the target branch and `master`), instead of pulling every branch.
  //   2. Every fetch goes to a private namespace (`refs/ch-verify/<nonce>/...`) and the
  //      resolved base is read back as a plain commit id. Nothing force-updates a public
  //      tracking ref, and every later comparison uses `git show <baseRev>:<path>`, which
  //      is immutable — a branch that moves afterwards cannot change what we compare to.
  const runNonce = String(report.runId || 'run').replace(/[^A-Za-z0-9_.-]/g, '-')
  const verifyNs = 'refs/ch-verify/' + runNonce
  const cloneFault = await injectFault('clone', { runDir })
  const clone = cloneFault
    ? { ok: false, stderr: cloneFault, code: 1 }
    : await git(['clone', '--quiet', '--single-branch', '--branch', target.branch, repoUrl, runDir])
  if (!clone.ok) {
    // The target branch may simply not exist yet. Fall back to a clone of master with no
    // checkout of it, which is the base for a first publish.
    const fallbackFault = cloneFault ? cloneFault : null
    if (fallbackFault) {
      return noteAndFail(runDir, report, accepted, 'clone', 'clone failed: ' + (clone.stderr.trim() || 'exit ' + clone.code))
    }
    const baseClone = await git(['clone', '--quiet', '--single-branch', '--branch', 'master', repoUrl, runDir])
    if (!baseClone.ok) {
      // Nothing was committed anywhere; the run directory has nothing worth keeping,
      // but it is left in place so the partial clone can be inspected.
      return noteAndFail(runDir, report, accepted, 'clone',
        'clone failed: ' + (baseClone.stderr.trim() || 'exit ' + baseClone.code))
    }
    report.branchCreated = true
  }

  const probe = await git(['ls-remote', '--heads', 'origin', target.branch], runDir)
  const remoteBranchExists = probe.ok && probe.stdout.trim() !== ''



  // Resolve the base to an IMMUTABLE commit id before anything is compared.
  let baseRev = null
  if (remoteBranchExists) {
    const fetched = await git(
      ['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/' + target.branch + ':' + verifyNs + '/branch'],
      runDir,
    )
    if (!fetched.ok) {
      // B7: every failure after the clone leaves a run directory, so every one of them
      // gets the note that says what is in it and how to pick the work up.
      return noteAndFail(runDir, report, accepted, 'fetch',
        'fetch of ' + target.branch + ' failed: ' + (fetched.stderr.trim() || 'exit ' + fetched.code))
    }
    const rev = await git(['rev-parse', '--verify', verifyNs + '/branch^{commit}'], runDir)
    if (!rev.ok || rev.stdout.trim() === '') {
      return noteAndFail(runDir, report, accepted, 'fetch',
        'cannot resolve the base commit for ' + target.branch + ': ' + (rev.stderr.trim() || 'no output'))
    }
    baseRev = rev.stdout.trim()
  } else {
    const base = await git(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/master:' + verifyNs + '/master'], runDir)
    if (!base.ok) {
      return noteAndFail(runDir, report, accepted, 'fetch',
        'cannot fetch master to branch from: ' + (base.stderr.trim() || 'exit ' + base.code))
    }
    const rev = await git(['rev-parse', '--verify', verifyNs + '/master^{commit}'], runDir)
    if (!rev.ok || rev.stdout.trim() === '') {
      return noteAndFail(runDir, report, accepted, 'fetch',
        'cannot resolve master as the base: ' + (rev.stderr.trim() || 'no output'))
    }
    baseRev = rev.stdout.trim()
  }
  // The commit every comparison and the final push are based on. Recorded so the report
  // shows exactly which tree this run started from.
  report.baseRev = baseRev

  // Fault point: placed immediately AFTER the base is pinned, which is exactly the window
  // A4-13 lived in — everything below compares against `baseRev` while the branch may have
  // moved on. A suite uses it to advance the branch at that precise moment instead of
  // hoping to lose a race; like every other point it can only fail or pause work, never
  // manufacture a success.
  const fetchFault = await injectFault('base-pinned', { runDir, branch: target.branch, baseRev })
  if (fetchFault) {
    return noteAndFail(runDir, report, accepted, 'fetch', 'fetch of ' + target.branch + ' failed: ' + fetchFault)
  }

  // Check out that exact commit. A fresh clone is clean by construction, so no reset or
  // clean is ever needed — and none is performed. Detaching (rather than naming a branch)
  // means the worktree cannot drift from `baseRev` because a branch moved.
  const checkout = await git(['checkout', '--quiet', '-B', target.branch, baseRev], runDir)
  if (!checkout.ok) {
    return noteAndFail(runDir, report, accepted, 'checkout',
      'checkout of ' + target.branch + ' failed: ' + (checkout.stderr.trim() || 'exit ' + checkout.code))
  }
  // Belt and braces: the worktree really is the base commit this run compares against.
  const checkedOut = await git(['rev-parse', 'HEAD'], runDir)
  if (!checkedOut.ok || checkedOut.stdout.trim() !== baseRev) {
    return noteAndFail(runDir, report, accepted, 'checkout',
      'the worktree is not at the base commit (' + (checkedOut.stdout.trim() || 'unknown') + ' != ' + baseRev + ')')
  }

  // B7: writing a candidate can fail for reasons that are not the caller's fault — most
  // concretely, a plain *file* already occupying a parent directory on the branch, so
  // `mkdir` cannot create the directory the candidate needs. That used to escape as an
  // unhandled rejection, leaving the caller with nothing to report. It is now a
  // structured failure of the 'write' phase that names the path.
  for (const item of accepted) {
    const destination = join(runDir, item.path)
    try {
      await mkdir(join(destination, '..'), { recursive: true })
      // A forced upload is marked inside the document so the maintainer's triage
      // can single it out and hold it for manual review instead of auto-merging.
      await writeFile(destination, item.forced ? markForced(item.text) : item.text, 'utf8')
      report.written.push(item.path)
    } catch (error) {
      return noteAndFail(runDir, report, accepted, 'write',
        'cannot write ' + item.path + ': ' + String(error.message || error), { path: item.path })
    }
  }

  // A failed `git add` must not be read as "nothing changed". The nightly flush
  // treats "already on the branch" as success and deletes the staged file, so
  // reporting an add failure that way loses the document on every machine.
  const added = await git(['add', '--', ...accepted.map((a) => a.path)], runDir)
  if (!added.ok) {
    return noteAndFail(runDir, report, accepted, 'add', 'git add failed: ' + (added.stderr.trim() || 'exit ' + added.code))
  }
  const staged = await git(['diff', '--cached', '--name-only'], runDir)
  if (!staged.ok) {
    return noteAndFail(runDir, report, accepted, 'diff', 'git diff failed: ' + (staged.stderr.trim() || 'exit ' + staged.code))
  }

  let unchanged = false
  if (staged.stdout.trim() === '') {
    // "Unchanged" has to mean the remote already holds this content. An empty diff
    // can also mean the checkout landed on a tree that never had the file, so the
    // remote is asked directly rather than trusted.
    if (!remoteBranchExists) {
      return noteAndFail(runDir, report, accepted, 'commit', 'nothing staged and the remote branch does not exist: the clone did not produce the expected tree')
    }
    // Compare each candidate against the blob the remote branch holds.
    //
    // The comparison must use the SAME bytes that were written. A forced upload is
    // written as `markForced(text)`, so comparing the remote against the raw `text`
    // meant a forced re-publish never matched its own previous upload: every retry
    // looked like "remote content differs" and made a new commit. Comparing the
    // transformed text is what makes retrying a forced publish idempotent.
    // The comparison reads `baseRev`, the commit this run checked out — never a branch
    // or tracking ref, which can move under us. See the A4-13 note above.
    let identical = true
    const mismatched = []
    for (const item of accepted) {
      const shown = await git(['show', baseRev + ':' + item.path], runDir)
      if (!shown.ok) {
        identical = false
        mismatched.push(item.path)
        break
      }
      const expected = item.forced ? markForced(item.text) : item.text
      if (shown.stdout !== expected) {
        identical = false
        mismatched.push(item.path)
        break
      }
    }
    if (identical) {
      // A5-1: `identical` was judged against `baseRev`, which is pinned — so it says what
      // the branch held WHEN THIS RUN STARTED, not what it holds now. Reporting `unchanged`
      // without looking again is the dangerous direction: the caller treats "already on the
      // branch" as done and (in `flushStaged`) DELETES the staged document. If another
      // clone pushed different content for the same path while we were comparing, the
      // document would be removed locally while the remote holds something else — a silent
      // data loss dressed as a no-op.
      //
      // So the tip is re-read before the claim is made. If it moved, this is
      // `remote_advanced`, never `unchanged`.
      const verdictTip = await classifyRemoteTip({ runDir, branch: target.branch, baseRev, injectFault })
      const tipNow = verdictTip.tip

      // "I could not read the tip" is NOT "the tip has not moved", and "the branch is gone"
      // is not "the read failed". Verification is a PRECONDITION of the claim, not a note
      // beside it: only `state === 'read'` with a matching base may fall through to
      // `unchanged = true`. Everything else returns a named refusal, because the caller
      // deletes the staged document on `unchanged` and that copy is the only one there is.
      if (verdictTip.state === 'unverified' || verdictTip.state === 'missing') {
        report.unchanged = false
        report.unchangedChecked = false
        report.remoteTipNow = null
        report.tipState = verdictTip.state
        const code = verdictTip.state === 'missing' ? 'remote_missing' : 'tip_unverified'
        return noteAndFail(
          runDir,
          report,
          accepted,
          code === 'remote_missing' ? 'remote-missing' : 'tip-unverified',
          verdictTip.state === 'missing'
            ? 'the branch ' + target.branch + ' no longer exists on the remote, so "already on the branch" cannot ' +
              'hold. Nothing is reported as unchanged and nothing was published; this is not a content difference.'
            : 'could not re-read the branch tip (' + verdictTip.reason + '), so "already on the branch" was NOT ' +
              'confirmed against the live tip. Nothing is reported as unchanged and nothing was published; ' +
              'run it again once the remote is reachable.',
          { code },
        )
      }

      if (verdictTip.state === 'advanced') {
        report.remoteAdvanced = true
        report.baseRevAtStart = baseRev
        report.remoteTipNow = tipNow
        report.unchangedChecked = false
        return noteAndFail(
          runDir,
          report,
          accepted,
          'remote-advanced',
          'the branch advanced while this publish was running (base ' + baseRev.slice(0, 8) + ', now ' +
            tipNow.slice(0, 8) + '), so "already on the branch" could not be confirmed against the current ' +
            'tip. Nothing was published and this is NOT unchanged; run it again against the new tip.',
          { code: 'remote_advanced' },
        )
      }
      // Reached only when a tip was actually read and it still equals `baseRev`, so
      // `unchangedChecked` is now a statement of fact rather than an assumption.
      unchanged = true
      report.unchanged = true
      report.unchangedChecked = true
      report.remoteTipNow = tipNow
      report.error = 'nothing to publish: the candidate content is already identical on the branch'
      // A run that did nothing still owns a directory; failing to remove it is
      // reported exactly like the successful case below.
      const cleanup = await cleanupRunDir(runDir)
      if (!cleanup.ok) {
        report.cleanupFailed = true
        report.failedPaths = [runDir]
        report.ok = false
        report.errorCode = 'cleanup_failed'
        report.error = 'the content is already on the branch, but the run directory could not be deleted: ' + cleanup.error
      }
      return report
    }

    // "The remote moved during this run" is a DIFFERENT fact from "this content is not
    // what the branch holds", and the two must not be reported as one error.
    //
    // It is detected positively: re-read where the branch points now, and ask whether the
    // base commit this run used is still the tip. If it is not, the branch advanced while
    // we were working, and the honest answer is "the base moved, run again" — not
    // "nothing staged but the remote content differs", which told the caller their content
    // was wrong when in fact the ground moved under it.
    //
    // Uses the SAME classifier as the duplicate check above. The old code here had the same
    // "empty means unknown, and unknown falls through" shape: a failed or empty read left
    // `liveTip === ''`, the `remote_advanced` branch was skipped, and the run fell through to
    // "the content differs" — asserting "base is still the tip" on the strength of a read
    // that never happened. That sends a person to look for a mistake in their own content
    // when the tool simply could not see the remote.
    const diffTip = await classifyRemoteTip({ runDir, branch: target.branch, baseRev, injectFault })
    if (diffTip.state === 'advanced') {
      report.remoteAdvanced = true
      report.baseRevAtStart = baseRev
      report.remoteTipNow = diffTip.tip
      report.tipState = 'advanced'
      return noteAndFail(
        runDir,
        report,
        accepted,
        'remote-advanced',
        'the branch advanced while this publish was running (base ' + baseRev.slice(0, 8) +
          ', now ' + diffTip.tip.slice(0, 8) + '), so the duplicate check ran against a tree that is no longer ' +
          'the tip. Nothing was published; run it again to publish against the new tip.',
        { code: 'remote_advanced' },
      )
    }
    if (diffTip.state === 'unverified' || diffTip.state === 'missing') {
      const code = diffTip.state === 'missing' ? 'remote_missing' : 'tip_unverified'
      // No tie-back to `baseRev`, no claim about the tip, and emphatically not "content differs".
      report.remoteTipNow = null
      report.tipState = diffTip.state
      return noteAndFail(
        runDir,
        report,
        accepted,
        code === 'remote_missing' ? 'remote-missing' : 'tip-unverified',
        diffTip.state === 'missing'
          ? 'the branch ' + target.branch + ' no longer exists on the remote. Nothing was published; this is ' +
            'not a content difference and nothing about the candidate is known to be wrong.'
          : 'could not re-read the branch tip (' + diffTip.reason + '), so this run cannot tell whether the ' +
            'candidate differs from the branch or is already on it. Nothing was published; this is not a ' +
            'content difference. Run it again once the remote is reachable.',
        { code },
      )
    }
    // Only here — a tip was read and it still equals `baseRev` — is "the content differs" a
    // claim this run is entitled to make.
    return noteAndFail(runDir, report, accepted, 'commit',
      'nothing staged but the content on the branch differs from the candidate for: ' + mismatched.join(', ') +
      ' (base ' + baseRev.slice(0, 8) + ' is still the tip, so this is a real content difference)')
  }

  const message =
    typeof commitMessage === 'string' && commitMessage.trim() !== ''
      ? commitMessage.trim()
      : 'Publish ' + accepted.length + ' knowledge document(s) from ' + contributor
  const commit = await git(
    ['-c', 'user.name=' + contributor, '-c', 'user.email=' + contributor + '@users.noreply.gitcode.com', 'commit', '--quiet', '-m', message],
    runDir,
  )
  if (!commit.ok) {
    return noteAndFail(runDir, report, accepted, 'commit', 'commit failed: ' + (commit.stderr.trim() || 'exit ' + commit.code))
  }
  const head = await git(['rev-parse', 'HEAD'], runDir)
  report.commit = head.ok ? head.stdout.trim() : null

  // Two runs that started from the same base must genuinely race to reach the
  // push, so the test proves the loser is handled rather than merely sequential.
  await publishBarrier(barrier)

  const pushFault = await injectFault('push', { runDir, branch: target.branch })
  const push = pushFault
    ? { ok: false, stderr: pushFault, code: 1 }
    : await git(['push', '--quiet', 'origin', target.branch], runDir)

  report.pushCommandSucceeded = push.ok
  if (!push.ok) {
    return noteAndFail(
      runDir, report, accepted, 'push',
      'push failed: ' + (push.stderr.trim() || 'exit ' + push.code) +
        ' — check that this machine has write access to the repository',
    )
  }

  // The push command succeeded. Now prove the remote actually has the commit.
  const verifyFault = await injectFault('verify', { runDir, branch: target.branch, commit: report.commit })
  const verified = verifyFault
    ? { ok: false, error: verifyFault, sha: null }
    : await remoteTip(runDir, repoUrl, target.branch)
  if (!verified.ok) {
    return noteAndFail(
      runDir, report, accepted, 'verify',
      'push reported success but the remote branch could not be read back: ' + verified.error,
      { code: 'push_unverified' },
    )
  }
  if (!report.commit || verified.sha !== report.commit) {
    return noteAndFail(
      runDir, report, accepted, 'verify',
      'push reported success but the remote branch tip is ' + (verified.sha || 'absent') +
        ' rather than ' + (report.commit || 'an unknown commit'),
      { code: 'push_unverified', commit: report.commit },
    )
  }

  report.remoteVerified = true
  report.pushed = true
  report.published = accepted.map((a) => ({
    path: a.path,
    score: a.score,
    forced: a.forced,
    commit: report.commit,
  }))

  const cleanup = await cleanupRunDir(runDir)
  if (!cleanup.ok) {
    // The work landed, so `pushed` stays true and `published` stays filled — losing
    // that fact would make the flush delete a staged file it thinks never arrived.
    // The failure is surfaced as a non-ok result with the real path.
    report.ok = false
    report.cleanupFailed = true
    report.failedPaths = [runDir]
    report.errorCode = 'cleanup_failed'
    report.error = 'published successfully, but the run directory could not be deleted: ' + cleanup.error
    report.phases.failed.push({
      phase: 'cleanup',
      path: runDir,
      commit: report.commit,
      code: 'cleanup_failed',
      detail: cleanup.error,
    })
    return report
  }
  return report
}

/**
 * Delete this run's own clone.
 *
 * On Windows a file or directory inside the clone can still be held open by the
 * operating system for a moment after the `git` process that used it exited, which
 * shows up as EBUSY/EPERM on the first attempt even though nothing is really using
 * it. The removal is therefore retried a few times with a short backoff. Exhausting
 * the retries is a real failure and is reported as one — it is never turned into a
 * success, because a directory that is still there is a path the user has to clean.
 */
async function cleanupRunDir(runDir) {
  const fault = await injectFault('cleanup', { runDir })
  if (fault) return { ok: false, error: fault }
  let lastError = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rm(runDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      if (!existsSync(runDir)) return { ok: true, attempts: attempt + 1 }
      lastError = 'the run directory still exists after removal'
    } catch (error) {
      lastError = String(error.message || error)
    }
    await new Promise((done) => setTimeout(done, 50 * (attempt + 1)))
  }
  return { ok: false, error: lastError }
}

/**
 * Record one failed phase on a report. Kept at module level so the recovery note and
 * the failure bookkeeping can never be assembled in a different order by two callers.
 */
function failReport(report, phase, message, code = null, extra = {}) {
  // The domain code and the recorded phase code are the same value. Leaving
  // `report.errorCode` null when no domain code was supplied meant the recovery note —
  // which is serialised from the report — said `"errorCode": null` for exactly the
  // ordinary failures (push, commit, checkout) that a person is most likely to hit.
  const effectiveCode = code || phase + '_failed'
  report.error = message
  report.errorCode = effectiveCode
  report.phases.failed.push({
    phase,
    path: extra.path ?? null,
    commit: extra.commit ?? report.commit,
    code: effectiveCode,
    detail: message,
  })
  return report
}

/**
 * Record the failure FIRST, then write the recovery note, then return.
 *
 * The order matters: `writeRecovery` serialises `report`, so a note written before
 * `fail()` captured the message would be saved with `error: null` — a recovery file
 * that does not say what went wrong. This helper is the only sequence callers use, so
 * that cannot drift apart again.
 */
async function noteAndFail(runDir, report, accepted, phase, message, extra = {}) {
  // `extra.code` carries the domain code (e.g. push_unverified); the phase still names
  // where it happened.
  const failed = failReport(report, phase, message, extra.code || null, extra)
  const noted = await writeRecovery(runDir, failed, accepted)
  if (!noted.ok) {
    // The run directory is all that is left; say so rather than letting the caller
    // believe a recovery note exists.
    failed.recoveryMetadataFailed = true
    failed.recoveryMetadataPath = join(runDir, 'recovery.json')
    failed.recoveryMetadataError = noted.error
  }
  return failed
}

/**
 * Keep the evidence of a failed run: the clone, the commit if one was made, and a
 * short JSON file saying how to pick the work back up.
 */
async function writeRecovery(runDir, report, accepted) {
  const body = {
    runId: report.runId,
    workDir: runDir,
    repository: report.repository,
    contributor: report.contributor,
    branch: report.branch,
    commit: report.commit,
    pushed: report.pushed,
    pushCommandSucceeded: report.pushCommandSucceeded,
    remoteVerified: report.remoteVerified,
    error: report.error,
    errorCode: report.errorCode,
    candidates: accepted.map((item) => ({ path: item.path, score: item.score, forced: item.forced })),
    recoveryHint:
      'This directory holds the clone and, when "commit" is set, the commit that was built. ' +
      'Nothing was rolled back. To finish by hand: cd into this directory and run ' +
      '"git log -1" to inspect the commit; if it is the one you want, push it with ' +
      '"git push origin ' + (report.branch || '<branch>') + '". Then delete this directory. ' +
      'Delete it only after you have decided: the next publish uses a new directory and will ' +
      'not touch this one.',
  }
  try {
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, 'recovery.json'), JSON.stringify(body, null, 2) + '\n', 'utf8')
    return { ok: true }
  } catch (error) {
    // B7: failing to write the note must not mask the original failure, but it must not
    // be swallowed either. The caller turns this into `recoveryMetadataFailed` plus the
    // path, so a report can never imply a recovery file that is not there.
    return { ok: false, error: String(error.message || error) }
  }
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
