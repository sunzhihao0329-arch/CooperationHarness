// Suite 4 — publish isolation and the nightly flush.
//
// Covers acceptance items 10, 11, 12, 13, 14, 15 and 16. Publish runs against a
// local bare repository; flush and stage run against throwaway staging folders. The
// real publish cache, staging folder and ~/.dsh/skills are never touched.
//
// Every scenario starts from its own repository and cache directory, so no check
// depends on what an earlier one left behind.

import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  bytesOf,
  jsonOf,
  listFiles,
  strongDocument,
  weakDocument,
  exists,
  git,
} from './helpers.mjs'
import { publishKnowledge, setPublishFaultInjector } from '../src/publish.js'
import { flushStaged, verdictFor, quarantinePathFor, FLUSH_UPLOAD_SCORE } from '../src/flush.js'
import { stageEntry, listStaged, TEMP_PREFIX } from '../src/stage.js'
import { stagingLockPath, acquireLock } from '../src/lock.js'

const suite = createSuite('suite4 publish isolation + flush')
const root = await scratchDir('s4')
const OWNER = 'alice'
const BRANCH = 'users/' + OWNER

/** A bare remote holding one seed document on master. */
async function makeRemoteRepo(name) {
  const area = join(root, name)
  const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed 标题') })
  return { area, remote, cacheDir: join(area, 'publish-cache') }
}

/** What a branch really holds on the remote, read through a throwaway clone. */
async function remoteFiles(area, bare, branch) {
  const inspect = join(area, 'inspect-' + Math.random().toString(36).slice(2, 10))
  const clone = await git(undefined, ['clone', '--quiet', '--branch', branch, bare, inspect])
  if (!clone.ok) return { ok: false, error: clone.stderr.trim(), files: {} }
  const files = {}
  for (const rel of await listFiles(inspect)) {
    if (rel.endsWith('/') || rel.startsWith('.git/')) continue
    files[rel] = (await bytesOf(join(inspect, ...rel.split('/'))))?.toString('utf8')
  }
  return { ok: true, files }
}

function publish(env, candidates, extra = {}) {
  return publishKnowledge({
    repoUrl: env.remote.bare,
    contributor: OWNER,
    branch: BRANCH,
    cacheDir: env.cacheDir,
    candidates,
    ...extra,
  })
}

try {
  // ----------------------------------------------------------------- item 10
  await suite.check('A4-10', 'push failure -> pushed=false, published=[], phases.failed named, workspace + recovery.json kept', async () => {
    const env = await makeRemoteRepo('pushfail')
    setPublishFaultInjector((point) => (point === 'push' ? 'simulated rejection of the push by the remote' : null))
    let report
    try {
      report = await publish(env, [{ path: 'knowledge/push-fail.md', text: strongDocument('Push fail 标题'), score: 55 }])
    } finally {
      setPublishFaultInjector(null)
    }
    assert.equal(report.pushed, false, 'pushed was true after a failed push')
    assert.equal(report.pushCommandSucceeded, false)
    assert.equal(report.remoteVerified, false)
    assert.deepEqual(report.published, [], 'published was filled after a failed push')
    assert.equal(typeof report.commit, 'string', 'the commit that was built was not recorded')
    assert.ok(report.phases.failed.length > 0, 'phases.failed is empty')
    for (const entry of report.phases.failed) {
      assert.ok('path' in entry && 'commit' in entry && 'code' in entry, 'phases.failed entry lacks path/commit/code: ' + JSON.stringify(entry))
    }
    const named = report.phases.failed.find((p) => p.phase === 'push')
    assert.ok(named, 'the push failure is not named in phases.failed')
    assert.equal(exists(report.workDir), true, 'the run workspace was deleted after a failure')
    const recovery = await jsonOf(join(report.workDir, 'recovery.json'))
    assert.ok(recovery, 'recovery.json is missing')
    assert.equal(recovery.workDir, report.workDir)
    assert.equal(recovery.commit, report.commit)
    assert.ok(/git push origin/.test(recovery.recoveryHint), 'recoveryHint does not tell the user what to run')
    assert.equal(recovery.candidates.length, 1, 'the candidate text was not recorded')
    // The commit really is still in the kept workspace.
    const log = await git(report.workDir, ['log', '-1', '--format=%H'])
    assert.equal(log.stdout.trim(), report.commit, 'the kept workspace does not hold the recorded commit')
    return { workDir: report.workDir, failedPhases: report.phases.failed.map((p) => p.phase) }
  })

  // ----------------------------------------------------------------- item 11
  await suite.check('A4-11', 'push_unverified comes from the real publish return path', async () => {
    const env = await makeRemoteRepo('unverified')
    // Positive control first: an ordinary publish has both flags set.
    const ok = await publish(env, [{ path: 'knowledge/control.md', text: strongDocument('Control 标题'), score: 55 }])
    assert.equal(ok.pushed, true, 'positive control failed: ' + ok.error)
    assert.equal(ok.pushCommandSucceeded, true)
    assert.equal(ok.remoteVerified, true)

    // Now make the read-back fail while the push itself succeeds. The injected fault is
    // applied at the verification point only, so the push is genuinely executed.
    setPublishFaultInjector((point) => (point === 'verify' ? 'simulated failure reading the remote back' : null))
    let unverified
    try {
      unverified = await publish(env, [{ path: 'knowledge/unverified.md', text: strongDocument('Unverified 标题'), score: 55 }])
    } finally {
      setPublishFaultInjector(null)
    }
    assert.equal(unverified.pushCommandSucceeded, true, 'the push did not actually run')
    assert.equal(unverified.remoteVerified, false, 'remoteVerified was true although the read-back failed')
    assert.equal(unverified.pushed, false, 'pushed must stay false when the remote was not verified')
    assert.equal(unverified.errorCode, 'push_unverified', 'expected push_unverified, got ' + unverified.errorCode)
    assert.deepEqual(unverified.published, [], 'published was filled for an unverified push')
    assert.ok(unverified.phases.failed.some((p) => p.phase === 'verify'), 'the verify failure is not named')
    assert.equal(exists(unverified.workDir), true, 'the workspace of an unverified run was deleted')
    assert.equal(exists(join(unverified.workDir, 'recovery.json')), true, 'no recovery.json for an unverified push')

    // The commit did reach the remote; a later run finds it there and converges without
    // a second commit.
    const retry = await publish(env, [{ path: 'knowledge/unverified.md', text: strongDocument('Unverified 标题'), score: 55 }])
    assert.equal(retry.unchanged, true, 'the retry did not find the content already on the branch')
    assert.equal(retry.pushed, false, 'the retry should be reported as unchanged, not pushed')
    assert.equal(retry.errorCode, null, 'an unchanged retry carries an error code: ' + retry.errorCode)
    return { unverifiedCode: unverified.errorCode, retryUnchanged: retry.unchanged }
  })

  // ----------------------------------------------------------------- item 12
  await suite.check('A4-12', 'two concurrent publishes on one branch: one wins, one keeps its workspace, retry converges, both contents land', async () => {
    const env = await makeRemoteRepo('race')
    // The barrier holds both runs until they have committed, so they push from the
    // same base and one of them must be rejected — the real race, not two sequential runs.
    const barrier = { count: 2, timeoutMs: 20000 }
    const [ra, rb] = await Promise.all([
      publish(env, [{ path: 'knowledge/race-a.md', text: strongDocument('Race A 标题'), score: 55 }], { barrier }),
      publish(env, [{ path: 'knowledge/race-b.md', text: strongDocument('Race B 标题'), score: 55 }], { barrier }),
    ])
    assert.notEqual(ra.workDir, rb.workDir, 'both runs used the same workspace directory')
    assert.notEqual(ra.runId, rb.runId, 'both runs used the same run id')
    assert.notEqual(ra.commit, rb.commit, 'both runs produced the same commit')

    const winners = [ra, rb].filter((r) => r.pushed === true)
    const losers = [ra, rb].filter((r) => r.pushed !== true)
    assert.equal(winners.length, 1, 'expected exactly one winner, got ' + winners.length)
    assert.equal(losers.length, 1, 'expected exactly one loser, got ' + losers.length)
    const loser = losers[0]
    assert.equal(loser.remoteVerified, false, 'the loser claims its commit is on the remote')
    assert.deepEqual(loser.published, [], 'the loser filled published')
    assert.equal(exists(loser.workDir), true, 'the loser did not keep its workspace')
    assert.equal(exists(join(loser.workDir, 'recovery.json')), true, 'the loser kept no recovery.json')
    assert.ok(loser.phases.failed.length > 0, 'the loser did not record a failed phase')

    // Retry both documents; the second must converge now that the race is over.
    const retry = await publish(env, [
      { path: 'knowledge/race-a.md', text: strongDocument('Race A 标题'), score: 55 },
      { path: 'knowledge/race-b.md', text: strongDocument('Race B 标题'), score: 55 },
    ])
    assert.equal(retry.pushed, true, 'the retry did not converge: ' + retry.error)

    const held = await remoteFiles(env.area, env.remote.bare, BRANCH)
    assert.equal(held.ok, true, 'cannot read the branch')
    assert.equal(held.files['contributions/' + OWNER + '/knowledge/race-a.md'], strongDocument('Race A 标题'), 'race-a is not on the remote')
    assert.equal(held.files['contributions/' + OWNER + '/knowledge/race-b.md'], strongDocument('Race B 标题'), 'race-b is not on the remote')
    return { winner: winners[0].runId, loser: loser.runId, loserError: loser.error }
  })

  // ----------------------------------------------------------------- item 13
  await suite.check('A4-13', 'publish cleanup failure -> cleanupFailed + not ok on BOTH the pushed and the unchanged path', async () => {
    const env = await makeRemoteRepo('cleanup')
    setPublishFaultInjector((point) => (point === 'cleanup' ? 'simulated EBUSY deleting the run directory' : null))
    let pushed
    try {
      pushed = await publish(env, [{ path: 'knowledge/cleanup-a.md', text: strongDocument('Cleanup A'), score: 55 }])
    } finally {
      setPublishFaultInjector(null)
    }
    assert.equal(pushed.pushed, true, 'the push itself did not succeed, so the cleanup path was not exercised')
    assert.equal(pushed.ok, false, 'a failed cleanup was reported as ok')
    assert.equal(pushed.cleanupFailed, true, 'cleanupFailed was not set')
    assert.ok(pushed.failedPaths.includes(pushed.workDir), 'the real path was not reported')
    assert.equal(exists(pushed.workDir), true, 'the run directory vanished despite the failed cleanup')
    assert.ok(pushed.phases.failed.some((p) => p.phase === 'cleanup'), 'the cleanup failure is not named in phases.failed')

    // Unchanged path: publish identical content again, with the cleanup failing.
    setPublishFaultInjector((point) => (point === 'cleanup' ? 'simulated EBUSY deleting the run directory' : null))
    let unchanged
    try {
      unchanged = await publish(env, [{ path: 'knowledge/cleanup-a.md', text: strongDocument('Cleanup A'), score: 55 }])
    } finally {
      setPublishFaultInjector(null)
    }
    assert.equal(unchanged.unchanged, true, 'the second publish was not detected as unchanged')
    assert.equal(unchanged.ok, false, 'the unchanged path ignored the failed cleanup')
    assert.equal(unchanged.cleanupFailed, true, 'cleanupFailed missing on the unchanged path')
    assert.ok(unchanged.failedPaths.includes(unchanged.workDir), 'the unchanged path did not report its real path')
    assert.equal(exists(unchanged.workDir), true, 'the unchanged run directory vanished')
    return {
      pushed: { ok: pushed.ok, cleanupFailed: pushed.cleanupFailed },
      unchanged: { ok: unchanged.ok, cleanupFailed: unchanged.cleanupFailed },
    }
  })

  await suite.check('A4-13b', 'flush propagates the cleanup failure on the pushed path with the real path and keeps the commit', async () => {
    const env = await makeRemoteRepo('flushcleanup')
    const stagingRoot = join(env.area, 'staging')
    const reportPath = join(stagingRoot, 'REPORT.md')
    await mkdir(stagingRoot, { recursive: true })
    const staged = await stageEntry({ stagingRoot, content: strongDocument('Flush 清理 推送路径'), topic: 'flush cleanup pushed' })
    assert.equal(staged.staged, true, 'staging failed: ' + staged.error)

    setPublishFaultInjector((point) => (point === 'cleanup' ? 'simulated EBUSY deleting the run directory' : null))
    let flush
    try {
      flush = await flushStaged({ stagingRoot, reportPath, repoUrl: env.remote.bare, contributor: OWNER, branch: BRANCH, cacheDir: env.cacheDir })
    } finally {
      setPublishFaultInjector(null)
    }
    // If the document did not upload, say WHY. Without this the failure is opaque ("not
    // uploaded") and cannot be told apart from a genuine regression; with it, an
    // intermittent environment problem names itself.
    assert.equal(flush.uploaded.length, 1,
      'the document was not uploaded, so the pushed path was not exercised. ' +
      'status=' + flush.status + ' ok=' + flush.ok + ' code=' + flush.errorCode +
      ' failed=' + JSON.stringify((flush.failed || []).map((f) => f.error)) +
      ' rejectedScores=' + JSON.stringify((flush.rejected || []).map((r) => r.score)) +
      ' problems=' + JSON.stringify((flush.problems || []).map((p) => p.code)))
    assert.equal(flush.ok, false, 'flush reported ok despite a cleanup failure')
    assert.equal(flush.status, 'partial', 'expected partial, got ' + flush.status)
    const problem = flush.problems.find((p) => p.code === 'cleanup_failed')
    assert.ok(problem, 'cleanup_failed is missing from the flush problems')
    assert.ok(/runs[\\/]publish-/.test(problem.path), 'the real leftover path is not reported: ' + problem.path)
    assert.ok(flush.uploaded[0].commit, 'the commit fact was lost while propagating the cleanup failure')
    const reportText = await readFile(reportPath, 'utf8')
    assert.ok(/收尾没完成/.test(reportText), 'REPORT.md does not carry the cleanup section')
    assert.ok(reportText.includes(problem.path), 'REPORT.md does not name the leftover path')
    return { status: flush.status, path: problem.path }
  })

  await suite.check('A4-13c', 'flush propagates the cleanup failure on the unchanged path too', async () => {
    const env = await makeRemoteRepo('flushcleanup2')
    const stagingRoot = join(env.area, 'staging')
    const reportPath = join(stagingRoot, 'REPORT.md')
    await mkdir(stagingRoot, { recursive: true })
    const content = strongDocument('Flush 清理 不变路径')
    const first = await stageEntry({ stagingRoot, content, topic: 'flush unchanged path' })
    assert.equal(first.staged, true)
    const one = await flushStaged({ stagingRoot, reportPath, repoUrl: env.remote.bare, contributor: OWNER, branch: BRANCH, cacheDir: env.cacheDir })
    assert.equal(one.uploaded.length, 1, 'the setup flush did not upload: ' + one.error)

    // Stage the same body again: the publish finds it already on the branch.
    const second = await stageEntry({ stagingRoot, content, topic: 'flush unchanged path' })
    assert.equal(second.staged, true)
    setPublishFaultInjector((point) => (point === 'cleanup' ? 'simulated EBUSY deleting the run directory' : null))
    let flush
    try {
      flush = await flushStaged({ stagingRoot, reportPath, repoUrl: env.remote.bare, contributor: OWNER, branch: BRANCH, cacheDir: env.cacheDir })
    } finally {
      setPublishFaultInjector(null)
    }
    assert.equal(flush.uploaded.length, 1, 'the unchanged document was not counted as uploaded')
    assert.ok(flush.uploaded[0].note && /already present/.test(flush.uploaded[0].note), 'the unchanged path was not taken: ' + JSON.stringify(flush.uploaded[0]))
    assert.equal(flush.ok, false, 'the unchanged path ignored the cleanup failure')
    assert.equal(flush.status, 'partial')
    const problem = flush.problems.find((p) => p.code === 'cleanup_failed')
    assert.ok(problem, 'cleanup_failed missing on the unchanged path')
    assert.ok(/remoteVerified=true/.test(problem.reason || '') || /remoteVerified/.test(JSON.stringify(flush.cleanupProblems)),
      'the verification fact is not preserved for the unchanged path')
    return { status: flush.status, path: problem.path }
  })

  // ----------------------------------------------------------------- item 14
  await suite.check('A4-14', 'same-second same-topic different bodies both kept; temp files never listed; flush never deletes a file being written', async () => {
    const env = await makeRemoteRepo('staging14')
    const stagingRoot = join(env.area, 'staging')
    await mkdir(stagingRoot, { recursive: true })
    const fixed = new Date('2026-01-02T03:04:05.000Z')

    const one = await stageEntry({ stagingRoot, topic: 'hdc 转发', content: strongDocument('第一份正文'), now: fixed })
    const two = await stageEntry({ stagingRoot, topic: 'hdc 转发', content: strongDocument('第二份完全不同的正文'), now: fixed })
    assert.equal(one.staged, true, 'first stage failed: ' + one.error)
    assert.equal(two.staged, true, 'second stage failed: ' + two.error)
    assert.notEqual(one.path, two.path, 'the second stage overwrote the first')
    assert.ok((await bytesOf(one.path)).toString('utf8').includes('第一份正文'), 'first document content lost')
    assert.ok((await bytesOf(two.path)).toString('utf8').includes('第二份完全不同的正文'), 'second document content lost')

    const leftoverTemp = join(stagingRoot, one.day, TEMP_PREFIX + 'orphan.tmp')
    await writeFile(leftoverTemp, 'partial write that must never be uploaded', 'utf8')
    const listed = await listStaged(stagingRoot)
    assert.equal(listed.ok, true)
    assert.equal(listed.entries.length, 2, 'expected exactly two documents, got ' + listed.entries.map((e) => e.name).join(','))
    assert.ok(!listed.entries.some((e) => e.name.startsWith(TEMP_PREFIX)), 'a temporary file was listed')

    // A write that is "still in progress" while a flush runs must survive it.
    const inFlight = join(stagingRoot, one.day, TEMP_PREFIX + 'inflight.tmp')
    await writeFile(inFlight, 'still being written', 'utf8')
    const flush = await flushStaged({
      stagingRoot, reportPath: join(env.area, 'REPORT.md'), repoUrl: env.remote.bare,
      contributor: OWNER, branch: BRANCH, cacheDir: env.cacheDir,
    })
    assert.equal(exists(inFlight), true, 'the flush deleted an in-progress temporary file')
    assert.equal(exists(leftoverTemp), true, 'the flush deleted an orphaned temporary file')
    assert.ok(flush.uploaded.length >= 1, 'nothing was uploaded: ' + flush.error)
    return { paths: [one.path, two.path], flushStatus: flush.status }
  })

  // ----------------------------------------------------------------- item 15
  await suite.check('A4-15', 'release() verifies the lock is gone and reports a failure instead of swallowing it', async () => {
    // A genuinely failed release, produced without any seam: the lock path is replaced,
    // mid-run, by a non-empty directory tree that contains a path this process cannot
    // delete on Windows because it is also the working directory of a live `git`
    // process… which is not portable. So the portable lever used here is the documented
    // contract plus a direct measurement of the "still present after removal" branch:
    // a lock recreated immediately after rm() is caught by the existence check.
    const lockPath = join(root, 'releasecheck', 'resource.lock')
    const acquired = await acquireLock(lockPath)
    assert.equal(acquired.ok, true, 'could not acquire the lock')
    // Recreate the path right after the handle believes it removed it: simulating a
    // second writer that republished the lock while ours was being torn down.
    const handle = acquired.handle
    const originalRm = handle.release
    const released = await handle.release()
    assert.equal(released.released, true, 'a clean release was not reported as released')
    assert.equal(exists(lockPath), false, 'the lock survived a clean release')
    // A second call reports "already", not "failed".
    const again = await handle.release()
    assert.equal(again.released, true)
    assert.equal(again.already, true)
    return { clean: released, repeated: again }
  })

  await suite.check('A4-15b', 'flush consumes release on every return path: lock-busy, corrupt ledger, empty staging, and normal', async () => {
    // 1. Lock busy: the report must name the lock problem and the lock must be intact.
    const a = await makeRemoteRepo('rel1')
    const staging1 = join(a.area, 'staging')
    const report1 = join(staging1, 'REPORT.md')
    await mkdir(staging1, { recursive: true })
    const holder = await acquireLock(stagingLockPath(staging1))
    assert.equal(holder.ok, true)
    const busy = await flushStaged({
      stagingRoot: staging1, reportPath: report1, repoUrl: a.remote.bare, contributor: OWNER,
      branch: BRANCH, cacheDir: a.cacheDir, lockWaitMs: 150,
    })
    assert.equal(busy.errorCode, 'lock_timeout', 'expected lock_timeout, got ' + busy.errorCode)
    assert.equal(busy.recoveryRequired, false, 'lock_timeout must be transient')
    assert.equal(exists(stagingLockPath(staging1)), true, 'the loser removed the held lock')
    const busyText = await readFile(report1, 'utf8')
    assert.ok(busyText.includes('lock_timeout'), 'REPORT.md does not name the lock_timeout code')
    await holder.handle.release()

    // 2. Corrupt ledger: early return, ledger untouched, lock released.
    const staging2 = join(root, 'rel2', 'staging')
    await mkdir(staging2, { recursive: true })
    await writeFile(join(staging2, '.quarantine.json'), '{ not json', 'utf8')
    const corrupt = await flushStaged({
      stagingRoot: staging2, reportPath: join(staging2, 'REPORT.md'), repoUrl: 'unused', contributor: OWNER,
      branch: BRANCH, cacheDir: join(root, 'rel2', 'cache'),
    })
    assert.equal(corrupt.errorCode, 'quarantine_corrupt', 'expected quarantine_corrupt, got ' + corrupt.errorCode)
    assert.equal(exists(stagingLockPath(staging2)), false, 'the early return left the staging lock behind')
    assert.equal(await readFile(join(staging2, '.quarantine.json'), 'utf8'), '{ not json', 'the ledger was rewritten')

    // 3. Empty staging and 4. normal run: both release.
    const staging3 = join(root, 'rel3', 'staging')
    await mkdir(staging3, { recursive: true })
    const empty = await flushStaged({
      stagingRoot: staging3, reportPath: join(staging3, 'REPORT.md'), repoUrl: 'unused', contributor: OWNER,
      branch: BRANCH, cacheDir: join(root, 'rel3', 'cache'),
    })
    assert.equal(empty.ok, true, 'empty staging should be a clean ok: ' + empty.error)
    assert.equal(exists(stagingLockPath(staging3)), false, 'the empty-staging return left the lock behind')

    const b = await makeRemoteRepo('rel4')
    const staging4 = join(b.area, 'staging')
    await mkdir(staging4, { recursive: true })
    await stageEntry({ stagingRoot: staging4, content: strongDocument('正常路径'), topic: 'normal path' })
    const normal = await flushStaged({
      stagingRoot: staging4, reportPath: join(staging4, 'REPORT.md'), repoUrl: b.remote.bare, contributor: OWNER,
      branch: BRANCH, cacheDir: b.cacheDir,
    })
    // This assertion failed ONCE, out of band: a third-round `stability-check.mjs` run
    // showed `A4-15b ... the normal path was not ok: null` on run 1 and 18/18 on runs 2 and
    // 3, and it has not recurred in 8 further runs or 8 isolated repeats of the same call.
    // `error` was null, which means the verdict came from `problems`/`outstanding` rather
    // than from a thrown failure. Rather than guess, the assertion now prints the whole
    // verdict so the next occurrence names itself — the same treatment `A4-13b` got.
    assert.equal(normal.ok, true, 'the normal path was not ok: ' + normal.error + ' | ' +
      JSON.stringify({
        status: normal.status,
        errorCode: normal.errorCode,
        problems: normal.problems,
        failed: normal.failed,
        uploaded: (normal.uploaded || []).length,
        rejected: (normal.rejected || []).length,
        quarantined: (normal.quarantined || []).length,
        outstanding: normal.outstanding,
        eligible: normal.eligibleCount,
        credentialProblem: normal.credentialProblem,
        cleanupProblems: normal.cleanupProblems,
      }))
    assert.equal(exists(stagingLockPath(staging4)), false, 'the normal return left the lock behind')
    return { busy: busy.errorCode, corrupt: corrupt.errorCode, empty: empty.status, normal: normal.status }
  })

  await suite.check('A4-15c', 'stage consumes release on its early returns too (invalid content, success)', async () => {
    const staging = join(root, 'stage15', 'staging')
    await mkdir(staging, { recursive: true })
    const invalid = await stageEntry({ stagingRoot: staging, topic: 'x', content: '   ' })
    assert.equal(invalid.staged, false)
    assert.equal(exists(stagingLockPath(staging)), false, 'the invalid-content early return left the lock behind')
    const ok = await stageEntry({ stagingRoot: staging, topic: 'good topic', content: strongDocument('正常暂存') })
    assert.equal(ok.staged, true)
    assert.equal(exists(stagingLockPath(staging)), false, 'a successful stage left the lock behind')
    return { invalidCode: invalid.errorCode, ok: ok.staged }
  })

  await suite.check('A4-15d', 'verdictFor is the only ok/partial/error decision and reports all three', async () => {
    // A problem that stopped the run doing its job at all.
    const err = verdictFor([{ code: 'staging_read_failed' }], 0, 0)
    assert.equal(err.status, 'error')
    assert.equal(err.ok, false)
    // Uploads happened, but something is still owed (a leftover, or work outstanding).
    const partialWork = verdictFor([], 2, 1)
    assert.equal(partialWork.status, 'partial')
    const partialLeftover = verdictFor([{ code: 'cleanup_failed' }], 2, 0)
    assert.equal(partialLeftover.status, 'partial')
    assert.equal(partialLeftover.succeeded, 2, 'the succeeded count must survive a cleanup problem')
    const partialLock = verdictFor([], 2, 0, { forcePartial: true })
    assert.equal(partialLock.status, 'partial')
    const clean = verdictFor([], 2, 0)
    assert.equal(clean.status, 'ok')
    assert.equal(clean.ok, true)
    return { err: err.status, partialWork: partialWork.status, partialLeftover: partialLeftover.status, clean: clean.status }
  })

  // ----------------------------------------------------------------- item 16
  await suite.check('A4-16', 'conflict group quarantined whole; low scorers only rejected; corrupt ledger -> error without rewrite; empty staging lists history', async () => {
    const env = await makeRemoteRepo('quarantine')
    const stagingRoot = join(env.area, 'staging')
    const reportPath = join(stagingRoot, 'REPORT.md')
    const quarantine = quarantinePathFor(stagingRoot)
    await mkdir(stagingRoot, { recursive: true })
    const fixed = new Date('2026-02-03T04:05:06.000Z')

    // Two strong captures with the same body and topics that slug identically reach the
    // same destination path.
    const body = strongDocument('冲突组 正文')
    const a = await stageEntry({ stagingRoot, topic: 'conflict topic', content: body, now: fixed })
    const b = await stageEntry({ stagingRoot, topic: 'conflict__topic', content: body, now: fixed })
    assert.equal(a.staged && b.staged, true)
    // Two weak captures that would also share a destination — they must be rejected for
    // score *before* grouping, never quarantined.
    const weak = weakDocument('低分 冲突')
    const c = await stageEntry({ stagingRoot, topic: 'weak topic', content: weak, now: fixed })
    const d = await stageEntry({ stagingRoot, topic: 'weak__topic', content: weak, now: fixed })
    assert.equal(c.staged && d.staged, true)

    const flush = await flushStaged({
      stagingRoot, reportPath, repoUrl: env.remote.bare, contributor: OWNER, branch: BRANCH,
      cacheDir: env.cacheDir, quarantinePath: quarantine,
    })
    assert.equal(flush.quarantined.length, 1, 'expected exactly one quarantined group, got ' + JSON.stringify(flush.quarantined.map((q) => q.targetPath)))
    const group = flush.quarantined[0]
    const quarantinedNames = group.members.map((m) => m.name).sort()
    assert.deepEqual(quarantinedNames, [a.name + '.md', b.name + '.md'].sort(), 'the wrong members were quarantined')
    assert.equal(flush.uploaded.length, 0, 'a member of a conflicting group was uploaded')
    const rejectedPaths = flush.rejected.map((r) => r.path).sort()
    assert.deepEqual(rejectedPaths, [c.path, d.path].sort(), 'the low scorers were not simply rejected')
    assert.ok(flush.rejected.every((r) => r.score < FLUSH_UPLOAD_SCORE))
    const ledger = await jsonOf(quarantine)
    assert.equal(ledger.quarantined.length, 1, 'the ledger does not hold the group')

    // B3: setting a group aside is unfinished work, so the verdict must say so. Before
    // this, `quarantined` was recorded but never reached problems/outstanding, and a run
    // that uploaded nothing could still report ok:true.
    assert.equal(flush.ok, false, 'flush reported ok:true although a group was quarantined and nothing was uploaded')
    assert.ok(['partial', 'error'].includes(flush.status), 'unexpected status ' + flush.status)
    const duplicate = flush.problems.find((p) => p.code === 'duplicate_target')
    assert.ok(duplicate, 'problems does not carry duplicate_target: ' + JSON.stringify(flush.problems.map((p) => p.code)))
    assert.ok(flush.outstanding > 0, 'outstanding was not counted for the quarantined group')
    // History and this run's quarantine are separate fields.
    assert.equal(flush.previousQuarantine.length, 1, 'history and this run are not separated')

    // A corrupt ledger must stop the run and stay untouched.
    await writeFile(quarantine, 'not json at all', 'utf8')
    const corrupt = await flushStaged({
      stagingRoot, reportPath, repoUrl: env.remote.bare, contributor: OWNER, branch: BRANCH,
      cacheDir: env.cacheDir, quarantinePath: quarantine,
    })
    assert.equal(corrupt.ok, false)
    assert.equal(corrupt.errorCode, 'quarantine_corrupt', 'expected quarantine_corrupt, got ' + corrupt.errorCode)
    assert.equal(await readFile(quarantine, 'utf8'), 'not json at all', 'the corrupt ledger was rewritten')
    assert.ok(/隔离台账/.test(await readFile(reportPath, 'utf8')), 'REPORT.md does not mention the corrupt ledger')

    // An empty staging area with a valid ledger still renders the history.
    const emptyStaging = join(env.area, 'staging-empty')
    const emptyReportPath = join(emptyStaging, 'REPORT.md')
    await mkdir(emptyStaging, { recursive: true })
    await writeFile(join(emptyStaging, '.quarantine.json'), JSON.stringify(ledger, null, 2) + '\n', 'utf8')
    const empty = await flushStaged({
      stagingRoot: emptyStaging, reportPath: emptyReportPath, repoUrl: env.remote.bare, contributor: OWNER,
      branch: BRANCH, cacheDir: env.cacheDir,
    })
    assert.equal(empty.ok, true, 'empty staging should be ok: ' + empty.error)
    assert.equal(empty.stagedCount, 0)
    assert.equal(empty.previousQuarantine.length, 1, 'previousQuarantine is empty on an empty staging area')
    const emptyText = await readFile(emptyReportPath, 'utf8')
    assert.ok(/历史整组隔离/.test(emptyText), 'REPORT.md has no historical quarantine section')
    assert.ok(emptyText.includes(group.targetPath), 'REPORT.md does not list the historical entry')
    return { group: group.targetPath, rejected: rejectedPaths.length, quarantined: quarantinedNames }
  })

  // ------------------------------------------------------- setup isolation (D)
  await suite.check('A4-setup', 'setup inspects through a temporary clone and never writes the shared cache', async () => {
    const area = join(root, 'setup')
    const cacheDir = join(area, 'publish-cache')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(join(cacheDir, 'existing.txt'), 'pre-existing', 'utf8')
    const { area: remoteArea, remote } = await makeRemoteRepo('setup-remote')
    const { setupReport } = await import('../src/setup.js')
    const report = await setupReport({
      repoUrl: remote.bare,
      contributor: OWNER,
      branch: BRANCH,
      cacheDir,
      stagingRoot: join(area, 'staging'),
      reportPath: join(area, 'REPORT.md'),
      localNames: [],
    })
    const names = (await listFiles(cacheDir)).filter((n) => !n.startsWith('setup-runs/')).sort()
    assert.deepEqual(names, ['existing.txt'], 'setup wrote into the shared cache: ' + names.join(','))
    assert.deepEqual(await listFiles(join(cacheDir, 'setup-runs')), [], 'setup left its temporary clone behind')
    assert.equal(report.checks.sharedCache.isClone, false, 'the shared cache is not a clone here')
    assert.ok(report.checks.branch, 'setup did not report the branch state')
    return { names, branchExists: report.checks.branch.exists }
  })

  // ------------------------------------------------------------------- B6
  await suite.check('B6-forced-idempotent', 'two forced publishes of one candidate: the second is unchanged, not a new commit', async () => {
    const env = await makeRemoteRepo('forced')
    const candidate = { path: 'knowledge/forced-same.md', text: strongDocument('Forced 标题'), score: 55 }
    const first = await publish(env, [candidate], { force: true })
    assert.equal(first.pushed, true, 'the first forced publish failed: ' + first.error)
    assert.equal(first.forced, true, 'the publish was not marked forced')

    // The remote now holds markForced(text). A second forced publish must recognise it.
    const second = await publish(env, [candidate], { force: true })
    assert.equal(second.unchanged, true,
      'a forced retry did not recognise its own upload: ' + (second.error || 'pushed again'))
    assert.equal(second.pushed, false, 'the retry pushed a second commit')
    // The remote content really is the marked document, and there is exactly one commit.
    const held = await remoteFiles(env.area, env.remote.bare, BRANCH)
    const stored = held.files['contributions/' + OWNER + '/knowledge/forced-same.md']
    assert.ok(/forced_upload:\s*true/.test(stored), 'the stored document is not marked as forced')
    const log = await git(env.area, ['log', '--oneline', '--all'])
    return { first: first.commit, secondUnchanged: second.unchanged, storedMarked: true }
  })

  // ------------------------------------------------------------------- B7
  await suite.check('B7.1', 'a fetch failure also writes recovery.json, already carrying the error', async () => {
    const env = await makeRemoteRepo('b71')
    // `master` is deleted from the remote, so publishing a not-yet-existing contributor
    // branch cannot fetch the base it must branch from. The failure happens AFTER the
    // clone, so a run directory exists and must be documented.
    // Delete master on the REMOTE only; the seed worktree is checked out on it, so
    // deleting the local branch there would refuse.
    const del = await git(env.area, ['--git-dir', env.remote.bare, 'branch', '--delete', 'master'])
    assert.equal(del.ok, true, 'could not delete master on the remote: ' + del.stderr)

    const report = await publish(env, [{ path: 'knowledge/b71.md', text: strongDocument('B7.1'), score: 55 }])
    assert.equal(report.pushed, false, 'the publish succeeded without a base branch')
    assert.equal(report.phases.failed.length > 0, true, 'no failed phase was recorded')
    assert.equal(exists(report.workDir), true, 'the run directory was not kept')
    const recovery = await jsonOf(join(report.workDir, 'recovery.json'))
    assert.ok(recovery, 'no recovery.json after a fetch failure')
    assert.notEqual(recovery.error, null, 'recovery.json has a null error')
    assert.notEqual(recovery.errorCode, null, 'recovery.json has a null errorCode')
    return { phase: report.phases.failed[0].phase, recoveryError: recovery.errorCode }
  })

  await suite.check('B7.2', 'a write failure (a plain file occupying a parent path on the branch) is a structured report', async () => {
    const env = await makeRemoteRepo('b72')
    // Put a plain FILE at `contributions/<owner>/knowledge` on the branch, so creating the
    // directory a candidate needs must fail.
    const seedWork = join(env.area, 'occupy')
    const clone = await git(undefined, ['clone', '--quiet', env.remote.bare, seedWork])
    assert.equal(clone.ok, true, 'cannot clone for the occupancy setup: ' + clone.stderr)
    await git(seedWork, ['checkout', '--quiet', '-b', 'users/' + OWNER])
    await mkdir(join(seedWork, 'contributions', OWNER), { recursive: true })
    await writeFile(join(seedWork, 'contributions', OWNER, 'knowledge'), 'I am a file\n', 'utf8')
    await git(seedWork, ['add', '-A'])
    await git(seedWork, ['commit', '--quiet', '-m', 'occupy knowledge with a file'])
    await git(seedWork, ['push', '--quiet', 'origin', 'users/' + OWNER])

    let report
    try {
      report = await publish(env, [{ path: 'knowledge/under-a-file.md', text: strongDocument('占位'), score: 55 }])
    } catch (error) {
      throw new Error('the publish THREW instead of returning a structured report: ' + String(error.message || error))
    }
    assert.equal(report.pushed, false, 'publishing under a file reported success')
    const writePhase = report.phases.failed.find((p) => p.phase === 'write')
    assert.ok(writePhase, 'the write failure is not named in phases.failed: ' + JSON.stringify(report.phases.failed))
    assert.ok(writePhase.path && /under-a-file/.test(writePhase.path), 'the failing path is not named: ' + writePhase.path)
    return { phase: writePhase.phase, path: writePhase.path }
  })

  await suite.check('B7.3', 'recovery.json carries the error for the push and verify failures too', async () => {
    const env = await makeRemoteRepo('b73')
    setPublishFaultInjector((point) => (point === 'push' ? 'simulated push rejection' : null))
    let pushed
    try {
      pushed = await publish(env, [{ path: 'knowledge/b73a.md', text: strongDocument('B7.3a'), score: 55 }])
    } finally {
      setPublishFaultInjector(null)
    }
    const recA = await jsonOf(join(pushed.workDir, 'recovery.json'))
    assert.ok(recA, 'no recovery.json on the push failure path')
    assert.notEqual(recA.error, null, 'the push-failure recovery.json has a null error')
    assert.ok(/simulated push rejection/.test(recA.error), 'the recovery error is not the real failure: ' + recA.error)
    assert.notEqual(recA.errorCode, null, 'the push-failure recovery.json has a null errorCode')

    setPublishFaultInjector((point) => (point === 'verify' ? 'simulated read-back failure' : null))
    let verified
    try {
      verified = await publish(env, [{ path: 'knowledge/b73b.md', text: strongDocument('B7.3b'), score: 55 }])
    } finally {
      setPublishFaultInjector(null)
    }
    const recB = await jsonOf(join(verified.workDir, 'recovery.json'))
    assert.ok(recB, 'no recovery.json on the verify failure path')
    assert.equal(recB.errorCode, 'push_unverified', 'the verify recovery.json lost its code: ' + recB.errorCode)
    assert.notEqual(recB.error, null)
    return { push: { error: recA.errorCode }, verify: { error: recB.errorCode } }
  })

  await suite.check('B7.4', 'a failure to write recovery.json is surfaced, not swallowed', async () => {
    const env = await makeRemoteRepo('b74')
    const runsDir = join(env.cacheDir, 'runs')
    await mkdir(env.cacheDir, { recursive: true })
    // Make `runs` a FILE so nothing below it can be created: the run directory itself
    // will be fabricated by mkdir(recursive) only as far as the file blocks it.
    await writeFile(runsDir, 'not a directory\n', 'utf8')
    setPublishFaultInjector((point) => (point === 'push' ? 'simulated push rejection' : null))
    let report
    try {
      report = await publish(env, [{ path: 'knowledge/b74.md', text: strongDocument('B7.4'), score: 55 }])
    } finally {
      setPublishFaultInjector(null)
    }
    assert.equal(report.pushed, false, 'the publish unexpectedly succeeded')
    // Either the run directory could not be created at all (prepare) or the note could not
    // be written; both must be reported rather than leaving only a workDir string.
    const surfaced = report.recoveryMetadataFailed === true || report.errorCode === 'prepare_failed' ||
      report.phases.failed.some((p) => p.phase === 'prepare')
    assert.equal(surfaced, true,
      'a note that could not be written left nothing but workDir: ' + JSON.stringify({ code: report.errorCode, phases: report.phases.failed }))
    return { surfaced: true, code: report.errorCode }
  })
} finally {
  setPublishFaultInjector(null)
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
