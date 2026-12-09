// Guided setup for the two scheduled jobs.
//
// Creating a schedule unreviewed would skip a confirmation boundary, so the
// plugin never installs one by itself. Instead this reports what the two jobs
// need, checks that the path they depend on actually works, and answers the
// question a new user actually has: does my branch already exist, and does it
// already contain knowledge this machine never saw?

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

const GIT_TIMEOUT_MS = 120000

/**
 * A private temporary clone used for read-only inspection.
 *
 * Setup used to `git clone` into the shared publish cache and `fetch --prune` into
 * it. That made a diagnostics tool rewrite a directory other runs depend on, and a
 * failed setup could leave the shared clone on a detached or half-fetched state.
 * A throwaway clone gives the same answers and touches nothing else.
 */
async function withTemporaryClone(cacheDir, repoUrl, fn) {
  const tempRoot = join(String(cacheDir), 'setup-runs')
  const runDir = join(tempRoot, 'setup-' + process.pid + '-' + Date.now())
  try {
    await mkdir(tempRoot, { recursive: true })
    const clone = await git(['clone', '--quiet', '--no-single-branch', repoUrl, runDir], undefined)
    if (!clone.ok) {
      return { ok: false, error: 'cannot clone for inspection: ' + (clone.stderr.trim() || 'exit ' + clone.code) }
    }
    const fetched = await git(
      ['fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*'],
      runDir,
    )
    if (!fetched.ok) {
      return { ok: false, error: 'branch refresh failed: ' + (fetched.stderr.trim() || 'exit ' + fetched.code) }
    }
    return await fn(runDir)
  } finally {
    // A clone that `git` has only just finished with can still be held open by Windows
    // for a moment, and the first `rm` fails with EBUSY/EPERM. A single attempt therefore
    // leaves the temporary clone behind intermittently; the removal is retried, bounded,
    // rather than ignored.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(runDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
        if (!existsSync(runDir)) break
      } catch {
        // retried below
      }
      await new Promise((done) => setTimeout(done, 50 * (attempt + 1)))
    }
  }
}

/** Report the shared cache's state without changing it. */
async function describeSharedCache(cacheDir) {
  if (!existsSync(cacheDir)) {
    return { path: cacheDir, exists: false, detail: 'no shared cache on this machine; setup does not create one' }
  }
  let names = []
  try {
    names = await readdir(cacheDir)
  } catch (error) {
    return { path: cacheDir, exists: true, detail: 'cannot read: ' + String(error.message || error) }
  }
  const isRepo = names.includes('.git')
  return {
    path: cacheDir,
    exists: true,
    isClone: isRepo,
    entries: names.slice(0, 20),
    detail: isRepo
      ? 'a shared clone exists here; setup only reads that fact and never resets, cleans or checks it out'
      : 'no shared clone here; setup leaves this directory alone',
  }
}

function git(args, cwd) {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0
        resolvePromise({ ok: !error, code, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

// Only the contributor's own folder counts. The repository's own .agent/knowledge
// tree is master content that every branch inherits; counting it would tell a new
// user their branch is full of documents they never wrote.
function isContributorDoc(branch, path) {
  const owner = branch.replace(/^users\//, '')
  return path.includes('/knowledge/') && path.startsWith('contributions/' + owner + '/')
}

/** Count knowledge documents a branch carries, and list the newest few. */
async function branchKnowledge(repoDir, branch) {
  const tree = await git(
    ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'origin/' + branch],
    repoDir,
  )
  if (!tree.ok) return { ok: false, count: 0, samples: [], error: tree.stderr.trim() || 'exit ' + tree.code }
  const files = tree.stdout
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter(Boolean)
    .filter((p) => p.toLowerCase().endsWith('.md'))
    .filter((p) => isContributorDoc(branch, p))
  return { ok: true, count: files.length, samples: files.slice(0, 5), all: files }
}

/**
 * Report everything a user needs before scheduling the two jobs.
 *
 * `localNames` is the set of skills already synced on this machine; the caller
 * supplies it so this module does not need to know how the skill folder works.
 */
export async function setupReport(options) {
  const {
    repoUrl,
    contributor,
    branch,
    cacheDir,
    stagingRoot,
    localNames = [],
    reportPath,
  } = options

  const report = {
    action: 'knowledge_setup',
    repository: repoUrl,
    contributor,
    stagingRoot,
    reportPath,
    steps: [],
    ready: false,
    questions: [],
    error: null,
  }

  // 1. Is the repository reachable with the credentials this machine has?
  const reach = await git(['ls-remote', '--heads', repoUrl, 'master'], undefined)
  const reachable = reach.ok && reach.stdout.trim() !== ''
  report.checks = report.checks || {}
  report.checks.repositoryReachable = {
    ok: reachable,
    detail: reachable
      ? 'reached the repository with the credentials on this machine'
      : 'cannot reach the repository: ' + (reach.stderr.trim() || 'exit ' + reach.code),
  }
  if (!reachable) {
    report.error = report.checks.repositoryReachable.detail
    report.questions.push(
      'The repository could not be reached. Configure Git credentials for it once (for example ' +
        'git clone ' + repoUrl + '), then run this again.',
    )
    return report
  }

  // 2. Inspect through a private temporary clone. Nothing is written to the shared
  // cache; whether one exists is only reported.
  report.checks.sharedCache = await describeSharedCache(cacheDir)

  const inspected = await withTemporaryClone(cacheDir, repoUrl, async (repoDir) => {
    report.checks.branchListFetched = { ok: true, detail: 'branches refreshed in a temporary clone' }

    // 3. Does the contributor branch already exist?
    const exists = await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + branch], repoDir)
    const branchExists = exists.ok
    report.checks.branch = {
      name: branch,
      exists: branchExists,
      detail: branchExists
        ? 'branch already exists; new documents will be added to it'
        : 'branch does not exist yet; the first upload creates it',
    }
    const knowledge = branchExists ? await branchKnowledge(repoDir, branch) : null
    return { branchExists, knowledge }
  })

  if (!inspected.ok) {
    report.error = inspected.error
    report.checks.branchListFetched = { ok: false, detail: inspected.error }
    return report
  }
  const { branchExists, knowledge } = inspected

  if (branchExists && knowledge) {
    report.checks.branchKnowledge = knowledge
    // A document on the branch that this machine has never synced is knowledge the
    // model has not seen, so it may already cover what the user is about to add.
    // The comparison has to be tolerant: the sync layer renames a new case file to
    // ch-<slug>, so `ARCHITECTURE.md` on the branch arrives as `ch-architecture`.
    const known = new Set(localNames)
    // The skill layer lowercases the whole name and turns every separator into a
    // hyphen, so 001_AdjustStrideFromFormat.md arrives as ch-001-adjuststridefromformat.
    const normalize = (value) =>
      String(value)
        .toLowerCase()
        .replace(/\.md$/i, '')
        .replace(/[^a-z0-9]+/g, '')
        .replace(/^ch/, '')
    const knownNormalized = new Set([...known].map(normalize))
    const unknown = knowledge.ok
      ? (knowledge.all || knowledge.samples).filter((path) => {
          const stem = path.split('/').pop() || ''
          return !known.has(stem) && !known.has('ch-' + stem) && !knownNormalized.has(normalize(stem))
        })
      : []
    report.checks.unsyncedOnBranch = { count: unknown.length, samples: unknown }
    if (knowledge.ok && unknown.length > 0) {
      report.questions.push(
        'Your branch ' + branch + ' holds documents this machine has not synced, for example ' +
          unknown.slice(0, 3).join(', ') + '. Confirm whether what you are about to add duplicates ' +
          'one of them before uploading.',
      )
    }
    if (knowledge.ok && knowledge.count > 0) {
      report.questions.push(
        'Your branch ' + branch + ' already holds ' + knowledge.count + ' Markdown documents. ' +
          'Confirm whether the knowledge you are about to add is already covered by one of them, ' +
          'or whether it is new. New documents are added alongside; nothing on the branch is replaced.',
      )
    }
  } else {
    report.questions.push(
      'No branch named ' + branch + ' exists yet. Confirm with the user that this is the right ' +
        'name (it should match their GitCode account) before the first upload creates it.',
    )
  }

  // 4. Is the local staging area usable?
  report.checks.staging = {
    path: stagingRoot,
    exists: existsSync(stagingRoot),
    detail: existsSync(stagingRoot)
      ? 'staging area present'
      : 'staging area will be created on the first staged document',
  }

  // 5. The two jobs, with the exact wording to create them.
  report.jobs = [
    {
      purpose: 'upload staged knowledge every night',
      say: '每晚 12 点调用 knowledge_flush，把上传结果告诉我',
      note: 'DSH must be running at that time; a missed run is delivered on the next start.',
    },
    {
      purpose: 'pull the latest knowledge every morning',
      say: '每天早上 8 点调用 knowledge_pull，汇报同步情况',
      note: 'Keeps local knowledge current with what the maintainer merged.',
    },
  ]
  report.note =
    'This plugin does not create scheduled tasks by itself: registering one is your decision. ' +
    'Ask the agent to create the two jobs with the wording above, or create them yourself.'

  report.ready = reachable
  return report
}
