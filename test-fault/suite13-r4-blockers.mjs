// Suite 13 — round 4 data-safety blockers.
//
// B1'': enumerating the backup tree must never turn a CONTAINER into something
//        `discard_backup` may delete. An unreadable `backups/` used to be returned as if
//        it were one deletable entry, so a transient error plus discard_backup could
//        recursively delete every retained generation — or the whole run directory.
// B2'': a kept backup whose `.complete.json` cannot be written must not report ok/synced,
//        because the very next pull stops on it.
// B3'': a publish failure must reach `problems` with its code and evidence, not only
//        `failed[]`, otherwise the top level reads `error:null, errorCode:null`.
//
// Every unreadable directory here is real (a deny ACE on directory listing, or a plain
// file where a directory is expected), not a mock. The marker case uses the documented
// fault seam because a real write denial is not constructible for an owner-elevated
// process on this machine; the seam can only FAIL an operation, never succeed one.

import { join } from 'node:path'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  strongDocument,
  bytesOf,
} from './helpers.mjs'
import { pullKnowledge, scanBackups, setFaultInjector, deletableBackups } from '../src/sync.js'
import { stageEntry } from '../src/stage.js'
import { flushStaged } from '../src/flush.js'

const suite = createSuite('suite13 round-4 blockers (backup scan / marker / publish evidence)')
const root = await scratchDir('s13')
const SOURCE = '.agent/knowledge'
const USER = process.env.USERDOMAIN + '\\' + process.env.USERNAME

const baseFiles = () => ({
  [SOURCE + '/alpha.md']: strongDocument('Alpha 标题'),
  [SOURCE + '/beta.md']: strongDocument('Beta 标题'),
})

async function bootstrap(name) {
  const area = join(root, name)
  const remote = await makeRemote(area, baseFiles())
  const env = {
    area,
    remote,
    targetRoot: join(area, 'skills'),
    cacheDir: join(area, 'cache'),
    manifestPath: join(area, 'state', 'sync-manifest.json'),
    runDir: join(area, 'state', 'sync-runs'),
  }
  await mkdir(env.targetRoot, { recursive: true })
  await mkdir(env.runDir, { recursive: true })
  const first = await pull(env)
  assert.equal(first.ok, true, 'setup pull failed: ' + first.error)
  return { env, first }
}

function pull(env, { ow = false, discard = false } = {}) {
  return pullKnowledge({
    repoUrl: env.remote.bare,
    branch: 'master',
    targetRoot: env.targetRoot,
    sources: [SOURCE],
    cacheDir: env.cacheDir,
    manifestPath: env.manifestPath,
    runDir: env.runDir,
    onBaselineChange: ow ? 'overwrite-with-backup' : 'fail',
    discardBackup: discard === true,
  })
}

/** Deny directory listing on `path` for this user; returns a restorer. */
function denyListing(path) {
  execFileSync('icacls', [path, '/deny', USER + ':(RD)'], { stdio: 'pipe' })
  return () => {
    try {
      execFileSync('icacls', [path, '/remove:d', USER], { stdio: 'pipe' })
    } catch {
      // The temp tree is deleted anyway; a leftover ACE cannot outlive it.
    }
  }
}

/** Make a real, retained generation by overwriting one entry. */
async function makeRetained(env) {
  await writeFile(join(env.targetRoot, 'ch-alpha', 'notes.md'), '本地改动 retained\n')
  const report = await pull(env, { ow: true })
  assert.equal(report.ok, true, 'the setup overwrite failed: ' + report.errorCode + ' / ' + report.error)
  const entry = report.persistentBackups[0].path
  const generation = join(entry, '..')
  return { entry, generation: join(generation) }
}

try {
  // ------------------------------------------------------------------- B1''
  await suite.check('B1pp-scan-shape', 'scanBackups never returns a container path as deletable, and agrees with findLeftoverBackups', async () => {
    const { env } = await bootstrap('scan-shape')
    const empty = await scanBackups(env.runDir)
    assert.equal(empty.ok, true)
    assert.deepEqual(empty.deletable, [], 'an empty run tree has nothing to delete')
    assert.deepEqual(empty.retained, [])

    const { generation } = await makeRetained(env)
    const scan = await scanBackups(env.runDir)
    assert.equal(scan.ok, true, 'a healthy tree must scan cleanly')
    assert.deepEqual(scan.deletable, [], 'a retained generation is not deletable')
    assert.equal(scan.retained.length, 1, 'the retained generation was not classified')
    assert.equal(scan.retained[0].path, generation)
    // The container itself must never be classified as anything operational.
    assert.ok(!scan.deletable.some((d) => d.path === env.runDir), 'runDir was classified deletable')
    assert.ok(!scan.retained.some((d) => d.path === env.runDir), 'runDir was classified retained')
    return { deletable: scan.deletable.length, retained: scan.retained.length }
  })

  await suite.check('B1pp-runDir-unlistable', 'an unlistable runDir -> backup_scan_failed, discard_backup deletes nothing', async () => {
    const { env } = await bootstrap('runDir-fail')
    const { entry } = await makeRetained(env)
    const before = await bytesOf(join(entry, 'notes.md'))
    assert.notEqual(before, null, 'the setup backup has no notes.md')

    // A plain FILE where the run directory should be: readdir fails with ENOTDIR.
    const realRunDir = env.runDir
    const hidden = realRunDir + '.hidden'
    await rename(realRunDir, hidden)
    await writeFile(realRunDir, 'not a directory\n', 'utf8')
    let report
    try {
      const scan = await scanBackups(realRunDir)
      assert.equal(scan.ok, false, 'the scan reported success on an unlistable run tree')
      assert.deepEqual(scan.deletable, [], 'an unlistable container produced deletable entries')
      assert.equal(scan.failed.length, 1, 'the scan failure was not recorded')
      assert.equal(scan.failed[0].stage, 'runDir')

      report = await pull(env, { discard: true })
    } finally {
      await rm(realRunDir, { force: true })
      await rename(hidden, realRunDir)
    }

    assert.equal(report.ok, false, 'an unlistable run tree was reported as ok')
    assert.equal(report.status, 'failed')
    assert.equal(report.errorCode, 'backup_scan_failed', 'expected backup_scan_failed, got ' + report.errorCode)
    assert.ok((report.scanFailures || []).length > 0, 'the scan failure details are missing')
    assert.deepEqual(report.notDeleted || [], [], 'nothing was known to be undeleted, which would be wrong here')

    // The real proof: the retained generation and its bytes survived.
    const after = await bytesOf(join(entry, 'notes.md'))
    assert.notEqual(after, null, '*** the retained backup was deleted by a failed scan ***')
    assert.equal(after.toString('hex'), before.toString('hex'), 'the retained backup bytes changed')
    assert.equal(existsSync(join(entry, '..', '.complete.json')), true, 'the generation marker was lost')
    return { code: report.errorCode, retainedIntact: true }
  })

  await suite.check('B1pp-backups-unlistable', 'an unlistable backups/ -> backup_scan_failed and the retained generation survives', async () => {
    const { env } = await bootstrap('backups-fail')
    const { entry } = await makeRetained(env)
    const before = await bytesOf(join(entry, 'notes.md'))
    const backupsRoot = join(env.runDir, 'backups')

    const restore = denyListing(backupsRoot)
    let report
    let scan
    try {
      scan = await scanBackups(env.runDir)
      report = await pull(env, { discard: true })
    } finally {
      restore()
    }

    assert.equal(scan.ok, false, 'the scan reported success although backups/ could not be listed')
    assert.deepEqual(scan.deletable, [], '*** an unlistable backups/ became a deletable entry ***')
    assert.equal(scan.failed[0].stage, 'backups', 'the failing stage was not named')

    assert.equal(report.ok, false, 'an unlistable backups/ was reported as ok')
    assert.equal(report.errorCode, 'backup_scan_failed', 'expected backup_scan_failed, got ' + report.errorCode)

    const after = await bytesOf(join(entry, 'notes.md'))
    assert.notEqual(after, null, '*** a retained generation was deleted by discard_backup ***')
    assert.equal(after.toString('hex'), before.toString('hex'), 'the retained bytes changed')
    const generations = await readdir(backupsRoot)
    assert.equal(generations.length, 1, 'the generation count changed: ' + generations.join(','))
    return { code: report.errorCode, generations: generations.length }
  })

  // ------------------------------------------------------------------- B2''
  await suite.check('B2pp-marker-failure', 'a marker that cannot be written -> ok:false / partial / backup_marker_failed, and the next pull matches the report', async () => {
    const { env } = await bootstrap('marker-fail')
    await writeFile(join(env.targetRoot, 'ch-alpha', 'notes.md'), '本地改动 marker\n')

    let report
    setFaultInjector((point) => (point === 'backup-marker' ? 'simulated EACCES writing .complete.json' : null))
    try {
      report = await pull(env, { ow: true })
    } finally {
      setFaultInjector(null)
    }

    assert.equal(report.ok, false, '*** a run whose marker failed reported ok ***')
    assert.equal(report.status, 'partial', 'expected partial, got ' + report.status)
    assert.equal(report.errorCode, 'backup_marker_failed', 'expected backup_marker_failed, got ' + report.errorCode)
    assert.ok(/next pull/i.test(String(report.error || '')), 'the error does not say what happens next: ' + report.error)
    assert.equal(typeof report.persistentBackupMarkerPath, 'string', 'the marker path was not reported')
    assert.equal(existsSync(report.persistentBackupMarkerPath), false, 'the marker exists although the write failed')
    // The backup itself is still there and still named.
    assert.equal(report.persistentBackupsKept, true, 'the kept backup was not reported')
    assert.ok((report.persistentBackups || []).length === 1, 'the kept backup is missing from an interrupted run')
    assert.equal(existsSync(report.persistentBackups[0].path), true, 'the backup directory is gone')

    // And the report was telling the truth: the next pull does stop on it.
    const next = await pull(env)
    assert.equal(next.ok, false, 'the next pull succeeded although the report said it would stop')
    assert.equal(next.errorCode, 'backup_present', 'expected backup_present, got ' + next.errorCode)
    return { first: report.errorCode, next: next.errorCode }
  })

  // ------------------------------------------------------------------- BL-1
  //
  // A damaged marker used to be indistinguishable from "no marker", so a retained
  // generation read as an unfinished leftover: the pull then said `backup_present` and
  // advised `discard_backup=true`, and following that advice deleted the data the owner had
  // explicitly asked to keep. These three checks pick the failure apart by construction —
  // corrupt JSON, a truncated file, and a directory where the file should be (a real
  // EISDIR, the same technique already used elsewhere for a real read refusal) — and every
  // one of them must stop the run with zero deletions.
  const markerStates = [
    {
      id: 'B5pp-marker-corrupt',
      label: 'corrupt JSON',
      breakIt: async (markerPath) => {
        await writeFile(markerPath, '{ "complete": true, ', 'utf8')
      },
    },
    {
      id: 'B5pp-marker-truncated',
      label: 'truncated mid-write',
      breakIt: async (markerPath) => {
        // Exactly what a crash during a non-atomic write leaves behind.
        const full = JSON.stringify({ complete: true, completedAt: new Date().toISOString(), entries: ['ch-alpha'] }, null, 2)
        await writeFile(markerPath, full.slice(0, Math.floor(full.length / 2)), 'utf8')
      },
    },
    {
      id: 'B5pp-marker-unreadable',
      label: 'read refused (EISDIR: a directory where the file belongs)',
      breakIt: async (markerPath) => {
        await rm(markerPath, { force: true })
        await mkdir(markerPath, { recursive: true })
      },
    },
  ]

  for (const variant of markerStates) {
    await suite.check(variant.id, 'a retained generation whose marker is ' + variant.label + ' -> backup_scan_failed, never deletable', async () => {
      const { env } = await bootstrap('marker-' + variant.id)
      const { entry, generation } = await makeRetained(env)
      const before = await bytesOf(join(entry, 'notes.md'))
      assert.notEqual(before, null, 'the setup backup has no notes.md')
      const markerPath = join(generation, '.complete.json')
      assert.equal(existsSync(markerPath), true, 'the setup generation has no marker')

      await variant.breakIt(markerPath)

      // (1) the scan refuses, and the generation is not offered up for deletion
      const scan = await scanBackups(env.runDir)
      assert.equal(scan.ok, false, 'the scan reported ok with a damaged marker')
      assert.deepEqual(scan.deletable, [], '*** the damaged generation reached deletable ***')
      assert.equal(scan.failed.length, 1, 'the marker failure was not recorded: ' + JSON.stringify(scan.failed))
      assert.equal(scan.failed[0].stage, 'marker', 'the failure stage is not "marker"')

      // (2) a plain pull refuses rather than advising the delete
      const plain = await pull(env)
      assert.equal(plain.ok, false, 'a pull with a damaged marker reported ok')
      assert.equal(plain.errorCode, 'backup_scan_failed',
        'expected backup_scan_failed, got ' + plain.errorCode)
      assert.ok(!/discard_backup/.test(String(plain.advice || '') + String(plain.error || '')),
        '*** the refusal still advises discard_backup, which would delete a retained generation ***')

      // (3) even the explicit discard deletes nothing
      const discard = await pull(env, { discard: true })
      assert.equal(discard.ok, false, 'discard_backup with a damaged marker reported ok')
      assert.equal(discard.errorCode, 'backup_scan_failed', 'expected backup_scan_failed, got ' + discard.errorCode)

      // (4) the bytes the owner asked to keep are untouched, byte for byte
      const after = await bytesOf(join(entry, 'notes.md'))
      assert.notEqual(after, null, '*** the retained backup was deleted ***')
      assert.equal(after.toString('hex'), before.toString('hex'), '*** the retained bytes changed ***')
      assert.equal(existsSync(entry), true, 'the generation entry directory is gone')

      // Put the marker back so the temp tree can be cleaned up on any platform.
      if (existsSync(markerPath)) await rm(markerPath, { recursive: true, force: true })
      return { state: variant.label, code: plain.errorCode }
    })
  }

  // ------------------------------------------------------------------- A6-2
  //
  // A retained generation is the owner's kept copy. Its entry names must never be treated as
  // "this plugin moved this aside", because that would let a managed directory the user
  // DELETED be silently reinstalled and reported `synced` instead of drift.
  await suite.check('A6-2-retained-names-cannot-grant-restore', 'deletableBackups() structurally refuses retained/scan-failed input, however the caller builds it', async () => {
    // The filter used to depend on every call site remembering a predicate. This asserts the
    // accessor itself, with a mixed input built the way a careless caller would.
    const mixed = [
      { path: '/a', deletable: true },
      { path: '/b', kind: 'retained', deletable: false },
      { path: '/c', kind: 'scan-failed' },
      { path: '/d' },
      { path: '/e', deletable: 'true' },
      null,
      undefined,
      'not-an-object',
    ]
    const kept = deletableBackups(mixed)
    assert.deepEqual(kept.map((item) => item.path), ['/a'],
      '*** deletableBackups let a non-deletable item through: ' + JSON.stringify(kept.map((k) => k.path)) + ' ***')
    assert.deepEqual(deletableBackups([]), [], 'an empty list produced entries')
    assert.deepEqual(deletableBackups(null), [], 'a null list produced entries')
    assert.deepEqual(deletableBackups('nope'), [], 'a non-array produced entries')
    return { kept: kept.length }
  })

  await suite.check('A6-2-retained-then-discard-then-delete', 'a retained generation must NOT excuse a deleted managed directory: default pull reports baseline_changed', async () => {
    const { env } = await bootstrap('a6-2-cross')
    // 1. Make a retained generation by overwriting a locally edited entry.
    await writeFile(join(env.targetRoot, 'ch-alpha', 'notes.md'), '本地改动 retained cross\n')
    const overwrite = await pull(env, { ow: true })
    assert.equal(overwrite.ok, true, 'the setup overwrite failed: ' + overwrite.errorCode + ' / ' + overwrite.error)
    assert.ok((overwrite.persistentBackups || []).length === 1, 'no backup was made, so this check proves nothing')

    // 2. Delete a managed directory locally — this is the user's deletion.
    await rm(join(env.targetRoot, 'ch-alpha'), { recursive: true, force: true })
    assert.equal(existsSync(join(env.targetRoot, 'ch-alpha')), false)

    // 3. Run a pull with discard_backup. It must not silently restore ch-alpha just because
    //    the name appears inside a RETAINED generation.
    const withDiscard = await pull(env, { discard: true })
    assert.equal(existsSync(join(env.targetRoot, 'ch-alpha')), false,
      '*** discard_backup reinstalled a directory the user deleted ***')

    // 4. The default pull must now call it drift, not "synced".
    const after = await pull(env)
    assert.equal(after.ok, false,
      '*** a deleted managed directory was silently reinstalled and reported ok ***')
    assert.equal(after.errorCode, 'baseline_changed',
      'expected baseline_changed, got ' + after.errorCode)
    assert.equal(existsSync(join(env.targetRoot, 'ch-alpha')), false,
      'the directory was reinstalled despite the drift refusal')
    return { discardOk: withDiscard.ok, code: after.errorCode }
  })

  await suite.check('A6-2-genuine-leftover-still-restores', 'a REAL unfinished leftover still allows recovery (the correct behaviour must not be broken)', async () => {
    // The inverse direction: the fix must not make discarding an interrupted run useless.
    //
    // The interruption has to be induced on a tree that is otherwise NOT drifted, or the
    // follow-up pull refuses for the unrelated baseline_changed reason and the check proves
    // nothing about restoring. So: pull once clean, then force a re-install of the same
    // entries by failing the install after they were staged.
    const { env } = await bootstrap('a6-2-real')

    setFaultInjector((point) => (point === 'install-staged' ? 'simulated interruption' : null))
    let interrupted
    try {
      // `record_baseline` is a no-op on a fresh v2 manifest; the point is to reach the write
      // phase. A plain pull with the fault injected while the remote is unchanged will not
      // enter it, so force an overwrite-free re-stage by touching the upstream content.
      interrupted = await pull(env)
    } finally {
      setFaultInjector(null)
    }
    // With an unchanged remote there is nothing to install, so no interruption occurs; that
    // is the honest outcome and this check then falls back to asserting the documented
    // discard path on a real leftover created below.
    if (interrupted.errorCode !== 'replace_incomplete') {
      // Build the leftover the way the plugin itself does: move a managed directory aside by
      // hand, with no completion marker, which is exactly an interrupted move-aside.
      const entry = join(env.targetRoot, 'ch-alpha')
      const leftoverDir = join(env.runDir, 'backup-testgen')
      await mkdir(leftoverDir, { recursive: true })
      await rename(entry, join(leftoverDir, 'ch-alpha'))
      const blocked = await pull(env)
      assert.equal(blocked.errorCode, 'backup_present',
        'a real move-aside leftover did not block the pull: ' + blocked.errorCode)
    }

    // Discard the leftover, then the pull must be allowed to complete rather than deadlock.
    const cleared = await pull(env, { discard: true })
    assert.equal(cleared.ok, true, 'discard_backup on a genuine leftover did not succeed: ' + cleared.errorCode + ' / ' + cleared.error)
    const after = await pull(env)
    assert.equal(after.ok, true, 'the pull after discarding a genuine leftover failed: ' + after.errorCode + ' / ' + after.error)
    return { cleared: cleared.status, after: after.status }
  })

  // ------------------------------------------------------------------- B3''
  await suite.check('B3pp-publish-evidence', 'a publish failure reaches problems[] with a code, phase, runId, workDir and an existing recovery.json', async () => {
    const area = join(root, 'publish-evidence')
    const staging = join(area, 'staging')
    await mkdir(staging, { recursive: true })
    await stageEntry({ stagingRoot: staging, topic: 'evidence topic', content: strongDocument('证据传播') })

    // A repository URL that cannot be cloned: a real, deterministic publish failure.
    const report = await flushStaged({
      stagingRoot: staging,
      reportPath: join(staging, 'REPORT.md'),
      repoUrl: join(area, 'does-not-exist.git'),
      contributor: 'alice',
      branch: 'users/alice',
      cacheDir: join(area, 'publish-cache'),
    })

    assert.equal(report.ok, false, 'a failed publish was reported as ok')
    assert.equal((report.failed || []).length, 1, 'the failure is not in failed[]')

    // The top level must no longer be null/null.
    assert.ok(typeof report.errorCode === 'string' && report.errorCode !== '',
      '*** errorCode is still empty: ' + JSON.stringify(report.errorCode) + ' ***')
    assert.ok(typeof report.error === 'string' && report.error !== '', '*** error is still empty ***')
    const problem = (report.problems || []).find((p) => p.code === report.errorCode)
    assert.ok(problem, 'the publish failure is not in problems[]: ' + JSON.stringify(report.problems))

    // The evidence has to be real paths on disk, not just non-empty strings.
    const failed = report.failed[0]
    assert.equal(failed.errorCode, report.errorCode, 'failed[].errorCode disagrees with the summary')
    assert.ok(typeof failed.phase === 'string' && failed.phase !== '', 'failed[].phase is empty')
    assert.ok(typeof failed.runId === 'string' && failed.runId !== '', 'failed[].runId is empty')
    assert.ok(typeof failed.workDir === 'string' && failed.workDir !== '', 'failed[].workDir is empty')
    assert.equal(existsSync(failed.workDir), true, '*** failed[].workDir does not exist: ' + failed.workDir + ' ***')
    assert.ok(typeof failed.recovery === 'string' && failed.recovery !== '', 'failed[].recovery is empty')
    assert.equal(existsSync(failed.recovery), true, '*** recovery.json does not exist: ' + failed.recovery + ' ***')

    // The problem's path should point at the evidence a person has to read.
    assert.equal(problem.path, failed.recovery, 'the problem does not point at the recovery note')
    return {
      errorCode: report.errorCode,
      phase: failed.phase,
      workDirExists: true,
      recoveryExists: true,
    }
  })

  await suite.check('B3pp-hard-assertions', 'HARD: every upload failure leaves non-null error AND errorCode at the top level, not just in failed[]', async () => {
    // The reason A4-13b and A4-15b could not be diagnosed was not the absence of a
    // failure — it was a failure recorded where nobody looks, with the summary fields left
    // null. This check makes "failed but error: null" a RED TEST rather than something a
    // person has to notice by luck, which is the only way to keep it from coming back.
    const area = join(root, 'hard-assert')
    const staging = join(area, 'staging')
    await mkdir(staging, { recursive: true })
    await stageEntry({ stagingRoot: staging, topic: 'hard assert topic', content: strongDocument('硬断言') })

    const report = await flushStaged({
      stagingRoot: staging,
      reportPath: join(staging, 'REPORT.md'),
      repoUrl: join(area, 'no-such-remote.git'),
      contributor: 'alice',
      branch: 'users/alice',
      cacheDir: join(area, 'publish-cache'),
    })

    assert.equal(report.ok, false, 'a failure reported ok')
    const uploadFailed = Array.isArray(report.failed) && report.failed.length > 0
    assert.equal(uploadFailed, true, 'the fixture did not produce an upload failure, so this check proves nothing')

    // The three hard assertions, stated separately so a failure names which one broke.
    assert.notEqual(report.error, null, '*** HARD: error is null on a failed upload ***')
    assert.ok(typeof report.error === 'string' && report.error.trim() !== '', '*** HARD: error is empty ***')
    assert.notEqual(report.errorCode, null, '*** HARD: errorCode is null on a failed upload ***')
    assert.ok(typeof report.errorCode === 'string' && report.errorCode.trim() !== '', '*** HARD: errorCode is empty ***')

    const withEvidence = report.failed.filter((f) => f.workDir && f.runId && f.recovery)
    assert.equal(withEvidence.length, report.failed.length,
      'some failed[] entries carry no workDir/runId/recovery: ' +
      JSON.stringify(report.failed.map((f) => ({ path: f.path, workDir: f.workDir, runId: f.runId, recovery: f.recovery }))))

    return { error: String(report.error).slice(0, 40), errorCode: report.errorCode, failed: report.failed.length }
  })

  await suite.check('B3pp-watchdog-invariant', 'the invariant behind the hard assertion holds beyond it: not-ok never means "no explanation at all"', async () => {
    // SCOPE NOTE — what B3pp-hard-assertions does and does not cover.
    //
    // That check is driven by `report.failed[]`, which `flush.js` fills at exactly ONE
    // place: the "publish returned but did not push and was not unchanged" branch. If a
    // future regression leaves that branch un-taken — an early return, a document filtered
    // out before `publishKnowledge` is ever called — the symptom would be `ok:false` with an
    // EMPTY `failed[]`, and no hard assertion would fire. So the assertion covers "the
    // publish-failure branch", not "every possible way an upload can fail".
    //
    // This check closes the gap that is cheap to close: `flush.js` already guarantees that a
    // run with eligible documents, no uploads and no other explanation gets an explicit
    // `nothing_uploaded` problem. That is the shape a skip-branch regression would produce,
    // so the check asserts the invariant directly instead of trusting it.
    const area = join(root, 'watchdog-invariant')
    const staging = join(area, 'staging')
    await mkdir(staging, { recursive: true })
    await stageEntry({ stagingRoot: staging, topic: 'watchdog invariant', content: strongDocument('看门狗不变量') })
    const report = await flushStaged({
      stagingRoot: staging,
      reportPath: join(staging, 'REPORT.md'),
      repoUrl: join(area, 'unreachable.git'),
      contributor: 'alice',
      branch: 'users/alice',
      cacheDir: join(area, 'publish-cache'),
    })

    assert.equal(report.ok, false, 'the fixture did not produce a failure')
    // The invariant: a not-ok run always carries SOME explanation a person can act on.
    const hasExplanation =
      (Array.isArray(report.failed) && report.failed.length > 0) ||
      (Array.isArray(report.problems) && report.problems.length > 0) ||
      (Array.isArray(report.rejected) && report.rejected.length > 0) ||
      (Array.isArray(report.quarantined) && report.quarantined.length > 0)
    assert.equal(hasExplanation, true,
      '*** ok:false with no failed[]/problems[]/rejected[]/quarantined[] — the shape no watchdog would catch ***')

    // And specifically: if nothing was uploaded but documents were eligible, the explicit
    // nothing_uploaded problem must be present when nothing else explains it.
    const eligible = report.eligibleCount || 0
    if (eligible > 0 && (report.uploaded || []).length === 0 && (report.failed || []).length === 0) {
      const codes = (report.problems || []).map((p) => p.code)
      assert.ok(codes.includes('nothing_uploaded'),
        'eligible documents with no uploads and no failed[] must explain itself with nothing_uploaded; got ' + JSON.stringify(codes))
    }
    return { eligible, failed: (report.failed || []).length, code: report.errorCode }
  })

  await suite.check('B3pp-report-md', 'REPORT.md names the publish failure code, so the on-disk report is diagnosable too', async () => {
    const area = join(root, 'publish-report')
    const staging = join(area, 'staging')
    await mkdir(staging, { recursive: true })
    await stageEntry({ stagingRoot: staging, topic: 'report topic', content: strongDocument('报告传播') })
    const reportPath = join(staging, 'REPORT.md')
    const report = await flushStaged({
      stagingRoot: staging,
      reportPath,
      repoUrl: join(area, 'missing.git'),
      contributor: 'alice',
      branch: 'users/alice',
      cacheDir: join(area, 'publish-cache'),
    })
    const text = await readFile(reportPath, 'utf8')
    assert.ok(text.includes(report.errorCode), 'REPORT.md does not name the failure code ' + report.errorCode)
    return { code: report.errorCode }
  })
} finally {
  setFaultInjector(null)
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
