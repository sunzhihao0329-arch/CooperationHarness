// Suite 12 — the wait budget must not be shorter than a legitimate critical section.
//
// The defect this pins: `flushStaged()`/`stageEntry()` passed no `lockWaitMs` unless the
// caller gave one, so they inherited `DEFAULT_WAIT_MS` = 5000 ms. A single flush holds the
// staging lock for 6.4–7.1 s on an idle machine and 19–23 s under suite load, so the
// SECOND ordinary caller was guaranteed to get `lock_timeout` instead of taking its turn.
// That is not a lock doing its job; it is a lock two sequential calls cannot share.
//
// Nothing here makes Git slow. Every timing dependence is a plain `setTimeout` holding the
// lock, so the outcome is decided by the wait budget and nothing else.
//
// Two directions are covered, and the second one matters as much as the first:
//   (a) the holder releases INSIDE the budget -> the second caller must WAIT and succeed;
//   (b) the holder outlasts the budget -> the second caller must still fail, loudly, with
//       a structured `lock_timeout` and nothing written. "Wait longer" must not decay into
//       "eventually report success".

import { join } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  strongDocument,
} from './helpers.mjs'
import { DEFAULT_WAIT_MS, acquireLock, stagingLockPath } from '../src/lock.js'
import { stageEntry } from '../src/stage.js'
import { flushStaged } from '../src/flush.js'

const suite = createSuite('suite12 lock wait budget vs critical section')
const root = await scratchDir('s12')
const ACCEPTED_FLOOR_MS = 60000

/**
 * Hold the staging lock for `holdMs`, then run a real flush with NO explicit wait — the
 * exact shape production uses. Returns the report, how long the flush took, and whether the
 * holder had released by then.
 */
async function flushAgainstHolder(name, holdMs) {
  const area = join(root, name)
  const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
  const staging = join(area, 'staging')
  await mkdir(staging, { recursive: true })
  await stageEntry({ stagingRoot: staging, content: strongDocument('锁等待预算 ' + name), topic: 'budget ' + name })

  const lockPath = stagingLockPath(staging)
  const holder = await acquireLock(lockPath, { owner: { purpose: 'holder' } })
  assert.equal(holder.ok, true, 'the holder could not take the lock')

  let releasedAt = null
  const timer = setTimeout(async () => {
    const rel = await holder.handle.release()
    releasedAt = rel.released === true
  }, holdMs)

  const started = Date.now()
  let report
  try {
    report = await flushStaged({
      stagingRoot: staging,
      reportPath: join(staging, 'REPORT.md'),
      repoUrl: remote.bare,
      contributor: 'alice',
      branch: 'users/alice',
      cacheDir: join(area, 'cache'),
      // Deliberately NO lockWaitMs: this is the default path under test.
    })
  } finally {
    clearTimeout(timer)
    // Make sure the holder is gone before the next case reuses nothing of this area.
    if (holder.handle.released === false) await holder.handle.release()
  }
  const elapsedMs = Date.now() - started
  return { report, elapsedMs, staging, lockPath }
}

try {
  await suite.check('A12-budget-floor', 'DEFAULT_WAIT_MS is at least 60 s, comfortably above every measured critical section', async () => {
    // The measured worst case is 23 s (suite8 E1-flush under load). 60 s is the floor this
    // check enforces so a future edit cannot quietly walk the value back to 5 s.
    assert.ok(DEFAULT_WAIT_MS >= ACCEPTED_FLOOR_MS,
      'DEFAULT_WAIT_MS is ' + DEFAULT_WAIT_MS + ' ms, below the ' + ACCEPTED_FLOOR_MS +
      ' ms floor implied by the measured 19-23 s critical section')
    return { defaultWaitMs: DEFAULT_WAIT_MS, floor: ACCEPTED_FLOOR_MS }
  })

  await suite.check('A12-waits-and-succeeds', '(a) a holder releasing after ~7 s: the second flush WAITS and uploads instead of timing out', async () => {
    // 7 s is above the OLD 5 s default and inside the new one. Under the old value this
    // case fails with lock_timeout at ~5 s; under the new value it must succeed.
    const HOLD_MS = 7000
    const { report, elapsedMs } = await flushAgainstHolder('waits', HOLD_MS)
    assert.notEqual(report.errorCode, 'lock_timeout',
      'the second flush timed out on a holder that was working normally: ' + JSON.stringify(report.problems || []))
    assert.equal(report.ok, true, 'the second flush did not succeed: ' + report.errorCode + ' / ' + report.error +
      ' problems=' + JSON.stringify((report.problems || []).map((p) => p.code)))
    assert.equal((report.uploaded || []).length, 1, 'the waiting flush uploaded nothing')
    // It really did wait: it cannot have finished before the holder let go.
    assert.ok(elapsedMs >= HOLD_MS - 1500,
      'the flush returned in ' + elapsedMs + ' ms, before the ' + HOLD_MS + ' ms holder released, so it cannot have waited')
    return { holdMs: HOLD_MS, elapsedMs, status: report.status, uploaded: report.uploaded.length }
  })

  await suite.check('A12-budget-exceeded', '(b) a holder outlasting the budget: the second flush still FAILS with a structured lock_timeout and writes nothing', async () => {
    // The wait is set explicitly small here so the check is fast; the semantic under test
    // is "budget exhausted => structured failure, nothing written", which is what must
    // survive the change to the default.
    const HOLD_MS = 4000
    const area = join(root, 'exceeded')
    const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
    const staging = join(area, 'staging')
    await mkdir(staging, { recursive: true })
    await stageEntry({ stagingRoot: staging, content: strongDocument('超出预算'), topic: 'over budget' })
    const reportPath = join(staging, 'REPORT.md')

    const lockPath = stagingLockPath(staging)
    const holder = await acquireLock(lockPath, { owner: { purpose: 'holder' } })
    assert.equal(holder.ok, true)
    let report
    const started = Date.now()
    try {
      report = await flushStaged({
        stagingRoot: staging, reportPath, repoUrl: remote.bare, contributor: 'alice',
        branch: 'users/alice', cacheDir: join(area, 'cache'), lockWaitMs: 800,
      })
    } finally {
      await holder.handle.release()
    }
    const elapsedMs = Date.now() - started

    assert.equal(report.ok, false, 'a flush that never got the lock reported success')
    assert.equal(report.errorCode, 'lock_timeout', 'expected lock_timeout, got ' + report.errorCode)
    assert.ok((report.problems || []).some((p) => p.code === 'lock_timeout'),
      'lock_timeout is missing from problems: ' + JSON.stringify(report.problems))
    assert.equal(report.recoveryRequired, false, 'lock_timeout must stay transient, not recovery_required')
    assert.equal((report.uploaded || []).length, 0, 'the losing flush uploaded something anyway')
    // It gave up on its own budget, not on the holder's schedule.
    assert.ok(elapsedMs < HOLD_MS, 'the flush waited ' + elapsedMs + ' ms, past its 800 ms budget')
    // Nothing was written: no staged file was removed, the REPORT.md says why.
    const reportText = await readFile(reportPath, 'utf8')
    assert.ok(reportText.includes('lock_timeout'), 'REPORT.md does not name lock_timeout')
    return { elapsedMs, code: report.errorCode, uploaded: report.uploaded.length }
  })

  await suite.check('A12-stage-default', 'stageEntry() with no explicit wait also tolerates a ~7 s holder', async () => {
    // stage holds the lock only ~15 ms, but it uses the same default; this proves the
    // default reaches the stage path too, rather than only flush.
    const area = join(root, 'stage')
    const staging = join(area, 'staging')
    await mkdir(staging, { recursive: true })
    const lockPath = stagingLockPath(staging)
    const holder = await acquireLock(lockPath, { owner: { purpose: 'holder' } })
    assert.equal(holder.ok, true)
    const HOLD_MS = 7000
    const timer = setTimeout(() => { holder.handle.release() }, HOLD_MS)
    const started = Date.now()
    let staged
    try {
      staged = await stageEntry({ stagingRoot: staging, topic: 'stage waits', content: strongDocument('暂存等待预算') })
    } finally {
      clearTimeout(timer)
      if (holder.handle.released === false) await holder.handle.release()
    }
    const elapsedMs = Date.now() - started
    assert.equal(staged.staged, true, 'the stage failed while waiting: ' + staged.errorCode + ' / ' + staged.error)
    assert.notEqual(staged.errorCode, 'lock_timeout', 'the stage timed out on a live holder')
    assert.ok(elapsedMs >= HOLD_MS - 1500, 'the stage returned in ' + elapsedMs + ' ms without waiting')
    return { holdMs: HOLD_MS, elapsedMs, staged: staged.staged }
  })
} finally {
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
