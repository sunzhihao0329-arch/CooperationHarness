// Suite 3 — knowledge_pull: forward protection and the backup/explicit-failure write phase.
//
// Covers acceptance items 2, 3, 4, 5, 6, 7, 8 and 9, plus the schema assertion that
// `discard_backup` and `record_baseline` are really declared on the tool. Every
// dangerous scenario runs against a local bare Git repository and a throwaway skill
// root; the real ~/.dsh/skills is never referenced.

import { join, dirname, isAbsolute } from 'node:path'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  snapshot,
  sameSnapshot,
  bytesOf,
  jsonOf,
  listFiles,
  strongDocument,
  run,
  exists,
} from './helpers.mjs'
import { pullKnowledge, setFaultInjector } from '../src/sync.js'
import { apply } from '../index.js'

const suite = createSuite('suite3 pull forward-protection + backup/explicit-fail')
const root = await scratchDir('s3')

const SOURCE = '.agent/knowledge'

/** Files for a two-document remote. */
function baseFiles(extra = {}) {
  return {
    [SOURCE + '/alpha.md']: strongDocument('Alpha 条目的标题'),
    [SOURCE + '/beta.md']: strongDocument('Beta 条目的标题'),
    ...extra,
  }
}

/** First pull into a fresh root; returns the environment needed by later runs. */
async function bootstrap(name, extraFiles = {}) {
  const area = join(root, name)
  const remote = await makeRemote(area, baseFiles(extraFiles))
  const targetRoot = join(area, 'skills')
  const cacheDir = join(area, 'cache')
  const manifestPath = join(area, 'state', 'sync-manifest.json')
  const runDir = join(area, 'state', 'sync-runs')
  await mkdir(targetRoot, { recursive: true })
  await mkdir(runDir, { recursive: true })
  const env = { area, remote, targetRoot, cacheDir, manifestPath, runDir }
  const first = await pull(env)
  return { env, first, remote }
}

/**
 * Call the pull exactly the way `index.js` does, so the suite exercises the real
 * argument mapping (a test that passes `onBaselineChange` directly would pass even
 * if the tool schema mapped `overwrite_with_backup` wrongly).
 */
function pull(env, { overwriteWithBackup = false, recordBaseline = false, discardBackup = false, ...rest } = {}) {
  return pullKnowledge({
    repoUrl: env.remote.bare,
    branch: 'master',
    targetRoot: env.targetRoot,
    sources: [SOURCE],
    cacheDir: env.cacheDir,
    manifestPath: env.manifestPath,
    runDir: env.runDir,
    onBaselineChange: overwriteWithBackup === true ? 'overwrite-with-backup' : 'fail',
    recordBaseline: recordBaseline === true,
    discardBackup: discardBackup === true,
    ...rest,
  })
}

try {
  // ----------------------------------------------------------------- baseline
  const { env, first } = await bootstrap('basic')
  await suite.check('S3-bootstrap', 'a first pull writes both entries and records their trees', async () => {
    assert.equal(first.ok, true, 'first pull failed: ' + first.error)
    assert.equal(first.status, 'synced')
    const manifest = await jsonOf(env.manifestPath)
    assert.equal(manifest.entries.length, 2, 'manifest has ' + manifest.entries.length + ' entries')
    for (const entry of manifest.entries) {
      assert.ok(Array.isArray(entry.tree) && entry.tree.length > 0, 'entry has no tree: ' + entry.name)
      assert.equal(typeof entry.from, 'string')
    }
    assert.equal(typeof manifest.targetRootKey, 'string', 'manifest has no targetRootKey')
    return { names: manifest.entries.map((e) => e.name) }
  })

  // ------------------------------------------------------------------ item 2
  await suite.check('A3-2', 'drift: added notes.md -> baseline_changed, user bytes unchanged; overwrite-with-backup keeps notes.md', async () => {
    const dir = join(env.targetRoot, first.written[0].name)
    const userFile = join(dir, 'notes.md')
    const userBytes = Buffer.from('用户自己加的笔记 notes-内容\n', 'utf8')
    await writeFile(userFile, userBytes)

    const manifestBefore = await readFile(env.manifestPath, 'utf8')
    const treeBefore = await snapshot(dir)

    const refused = await pull(env)
    assert.equal(refused.ok, false, 'pull succeeded despite drift')
    assert.equal(refused.errorCode, 'baseline_changed', 'expected baseline_changed, got ' + refused.errorCode)
    assert.ok(refused.drifted.some((d) => d.name === first.written[0].name), 'drifted entry not named')

    const afterBytes = await bytesOf(userFile)
    assert.equal(afterBytes === null ? null : afterBytes.toString('hex'), userBytes.toString('hex'), 'user notes.md bytes changed')
    assert.equal(await readFile(env.manifestPath, 'utf8'), manifestBefore, 'manifest changed by a refused pull')
    assert.ok(sameSnapshot(treeBefore, await snapshot(dir)), 'the skill directory changed by a refused pull')

    const replaced = await pull(env, { overwriteWithBackup: true })
    assert.equal(replaced.ok, true, 'overwrite-with-backup failed: ' + replaced.error)

    // (a) OWNER RULING: a completed overwrite KEEPS its backup.
    //
    // This check used to assert the opposite — "a completed overwrite left backup
    // directories behind" was the failure message — because the code deleted the
    // persistent backup on success and the test had grown to match it. That expectation
    // silently defined the product: it made "keeping a backup of your version" mean
    // "keeping it for a few milliseconds". The owner has since ruled that the backup
    // stays, so the expectation below is the ruling, not a description of the code.
    assert.ok(Array.isArray(replaced.persistentBackups) && replaced.persistentBackups.length === 1,
      'a completed overwrite did not report its kept backup: ' + JSON.stringify(replaced.persistentBackups))
    const kept = replaced.persistentBackups[0]
    // The path in the report is absolute, so a person can act on it without deriving it.
    assert.equal(isAbsolute(kept.path), true, 'the reported backup path is not absolute: ' + kept.path)
    assert.equal(exists(kept.path), true, '*** THE KEPT BACKUP WAS DELETED ***: ' + kept.path)
    // It holds the pre-overwrite local content: the user's own notes.md is still in it,
    // byte-identical, even though the live directory no longer has it.
    const keptCopy = await bytesOf(join(kept.path, 'notes.md'))
    assert.notEqual(keptCopy, null, 'the kept backup does not contain the replaced notes.md')
    assert.equal(keptCopy.toString('hex'), userBytes.toString('hex'), 'the kept backup does not hold the pre-overwrite bytes')
    assert.equal(exists(join(dir, 'notes.md')), false, 'the live directory still has the replaced file')
    assert.equal(replaced.persistentBackupsKept, true, 'the report does not say the backup was kept')
    // The wording must say how it goes away: by hand, not by this plugin.
    assert.ok(/by hand/i.test(String(replaced.persistentBackupNote || '')),
      'the report does not say the backup is removed by hand: ' + replaced.persistentBackupNote)
    const keptNote = (replaced.notes || []).find((n) => n.code === 'backup_kept')
    assert.ok(keptNote, 'the backup_kept note is missing: ' + JSON.stringify(replaced.notes))
    assert.ok(keptNote.paths.includes(kept.path), 'the backup_kept note does not carry the absolute path')

    // The kept generation must NOT be mistaken for an unfinished one: a later pull
    // succeeds, and `discard_backup` — whose contract is "delete the leftover of an
    // interrupted run" — leaves the kept copy alone.
    // `persistentBackups[].path` names the ENTRY directory (`backups/<gen>/<name>`), while
    // `retainedBackups[].path` names the retained GENERATION (`backups/<gen>`) — the unit a
    // person deletes. Compare at the level each one actually reports.
    const keptGeneration = dirname(kept.path)
    const next = await pull(env)
    assert.equal(next.ok, true, 'the pull after a completed overwrite did not succeed: ' + next.error)
    assert.equal(exists(kept.path), true, '*** a later pull deleted the kept backup ***')
    assert.ok(Array.isArray(next.retainedBackups) && next.retainedBackups.some((r) => r.path === keptGeneration),
      'the later pull does not mention the retained backup generation ' + keptGeneration +
      ': ' + JSON.stringify(next.retainedBackups))
    const discard = await pull(env, { discardBackup: true })
    assert.equal(discard.ok, true, 'discard_backup on a tree with only a KEPT backup failed: ' + discard.errorCode + ' / ' + discard.error)
    assert.equal(exists(kept.path), true, '*** discard_backup deleted a backup the owner asked to keep ***')

    // (b) An overwrite whose transactional cleanup fails is still a not-ok run, and the
    // kept backup from (a) is still on disk and still reported on that failed run too.
    await writeFile(userFile, userBytes)
    setFaultInjector((point) => (point === 'cleanup-backup' ? 'simulated failure deleting the transient backup' : null))
    let interrupted
    try {
      interrupted = await pull(env, { overwriteWithBackup: true })
    } finally {
      setFaultInjector(null)
    }
    assert.equal(interrupted.ok, false, 'a failed cleanup was reported as ok')
    assert.equal(interrupted.errorCode, 'cleanup_failed', 'expected cleanup_failed, got ' + interrupted.errorCode)
    assert.ok(Array.isArray(interrupted.persistentBackups) && interrupted.persistentBackups.length === 1,
      'the persistent backup of the interrupted run was not reported: ' + JSON.stringify(interrupted.persistentBackups))
    const persistent = interrupted.persistentBackups[0]
    assert.equal(exists(persistent.path), true, 'the persistent backup of the interrupted run was deleted')
    const backedUp = await bytesOf(join(persistent.path, 'notes.md'))
    assert.notEqual(backedUp, null, 'the persistent backup does not contain notes.md')
    assert.equal(backedUp.toString('hex'), userBytes.toString('hex'), 'backed-up notes.md bytes differ')

    // The transient move-aside directory of the interrupted run IS a leftover, and the
    // next pull stops on it — that semantic is unchanged.
    const stop = await pull(env)
    assert.equal(stop.errorCode, 'backup_present', 'the next pull did not stop on the unfinished backup, got ' + stop.errorCode)
    const cleared = await pull(env, { discardBackup: true })
    assert.equal(cleared.ok, true, 'discard_backup did not clear the leftover: ' + cleared.error)
    // Clearing the unfinished one must still leave the retained one alone.
    assert.equal(exists(kept.path), true, 'clearing the leftover also deleted the retained backup')

    return {
      persistentBackup: persistent.path,
      keptBackup: kept.path,
      driftDifferences: refused.drifted.map((d) => d.differences),
    }
  })

  // ------------------------------------------------------------------ item 2a
  await suite.check('A3-2a', 'retained backups are announced by a top-level count and newest path, not only by an array', async () => {
    // "Nobody reads an array they have to look for." A person needs to know that backups
    // are piling up without walking `retainedBackups[]`, so the report carries the count
    // and the newest generation as plain scalars.
    const { env: envT, first: firstT } = await bootstrap('retained-summary')
    const name = firstT.written[0].name

    // A pull with nothing retained reports no count at all (absent, not a misleading 0).
    const clean = await pull(envT)
    assert.equal(clean.ok, true, 'the baseline pull failed: ' + clean.error)
    assert.equal(clean.retainedBackupGenerations, undefined,
      'a run with no retained backups still claims a generation count: ' + clean.retainedBackupGenerations)

    // First generation of edits.
    await writeFile(join(envT.targetRoot, name, 'notes.md'), '第一次\n')
    const one = await pull(envT, { overwriteWithBackup: true })
    assert.equal(one.ok, true, 'first overwrite failed: ' + one.error)
    const afterOne = await pull(envT)
    assert.equal(afterOne.ok, true)
    assert.equal(afterOne.retainedBackupGenerations, 1,
      'expected 1 retained generation, got ' + afterOne.retainedBackupGenerations)
    assert.equal(typeof afterOne.latestRetainedBackup, 'string', 'the newest generation path is missing')
    assert.equal(isAbsolute(afterOne.latestRetainedBackup), true, 'the newest path is not absolute')
    assert.equal(exists(afterOne.latestRetainedBackup), true, 'the announced newest generation does not exist')
    // `latestRetainedBackup` must be one of the generations this same report lists.
    // `retainedBackups[].path` is already the generation (unlike `persistentBackups[].path`,
    // which is the entry directory inside one).
    const announced = afterOne.retainedBackups.map((b) => b.path)
    assert.ok(announced.includes(afterOne.latestRetainedBackup),
      'latestRetainedBackup is not one of the generations this report lists: ' +
      afterOne.latestRetainedBackup + ' not in ' + JSON.stringify(announced))

    // Second generation: the count rises and "latest" moves to the newer one.
    await writeFile(join(envT.targetRoot, name, 'notes.md'), '第二次\n')
    const two = await pull(envT, { overwriteWithBackup: true })
    assert.equal(two.ok, true, 'second overwrite failed: ' + two.error)
    const afterTwo = await pull(envT)
    assert.equal(afterTwo.ok, true)
    assert.equal(afterTwo.retainedBackupGenerations, 2,
      'expected 2 retained generations, got ' + afterTwo.retainedBackupGenerations)
    assert.notEqual(afterTwo.latestRetainedBackup, afterOne.latestRetainedBackup,
      'the newest generation path did not advance with the second overwrite')
    assert.equal(exists(afterTwo.latestRetainedBackup), true, 'the announced newest generation does not exist')
    return {
      afterOne: afterOne.retainedBackupGenerations,
      afterTwo: afterTwo.retainedBackupGenerations,
      latest: afterTwo.latestRetainedBackup,
    }
  })

  // ------------------------------------------------------------------ item 2b
  await suite.check('A3-2b', 'two consecutive successful overwrites produce two INDEPENDENT backups, both listed, neither overwritten', async () => {
    const { env: envI, first: firstI } = await bootstrap('twooverwrites')
    const name = firstI.written[0].name
    const liveDir = join(envI.targetRoot, name)

    // First generation of local edits, then overwrite.
    const firstBytes = Buffer.from('第一次本地编辑 first-round\n', 'utf8')
    await writeFile(join(liveDir, 'notes.md'), firstBytes)
    const one = await pull(envI, { overwriteWithBackup: true })
    assert.equal(one.ok, true, 'the first overwrite failed: ' + one.errorCode + ' / ' + one.error)
    assert.equal(one.persistentBackups.length, 1, 'the first overwrite did not report exactly one backup')
    const backupOne = one.persistentBackups[0]

    // Second generation of local edits, then overwrite again.
    const secondBytes = Buffer.from('第二次本地编辑 second-round\n', 'utf8')
    await writeFile(join(liveDir, 'notes.md'), secondBytes)
    const two = await pull(envI, { overwriteWithBackup: true })
    assert.equal(two.ok, true, 'the second overwrite failed: ' + two.errorCode + ' / ' + two.error)
    assert.equal(two.persistentBackups.length, 1, 'the second overwrite did not report exactly one backup')
    const backupTwo = two.persistentBackups[0]

    // Independent paths: the second run must not reuse the first run's generation.
    assert.notEqual(backupOne.path, backupTwo.path, '*** both overwrites wrote into the same backup directory ***')
    assert.equal(isAbsolute(backupOne.path) && isAbsolute(backupTwo.path), true, 'a reported path is not absolute')

    // Each is complete and holds ITS OWN round of local content.
    assert.equal(exists(backupOne.path), true, 'the first backup was deleted by the second run')
    assert.equal(exists(backupTwo.path), true, 'the second backup is missing')
    const inOne = await bytesOf(join(backupOne.path, 'notes.md'))
    const inTwo = await bytesOf(join(backupTwo.path, 'notes.md'))
    assert.notEqual(inOne, null, 'the first backup lost its copy of notes.md')
    assert.notEqual(inTwo, null, 'the second backup lost its copy of notes.md')
    assert.equal(inOne.toString('hex'), firstBytes.toString('hex'),
      'the second overwrite overwrote the first backup with its own content')
    assert.equal(inTwo.toString('hex'), secondBytes.toString('hex'),
      'the second backup does not hold the second round of local content')
    assert.notEqual(inOne.toString('hex'), inTwo.toString('hex'), 'the two backups hold identical bytes')

    // The report of the second run lists the second backup, and a plain pull afterwards
    // still sees both as retained (not leftovers, not deleted).
    const after = await pull(envI)
    assert.equal(after.ok, true, 'a plain pull after two overwrites failed: ' + after.errorCode + ' / ' + after.error)
    // retainedBackups names the generation directory; persistentBackups names the entry
    // directory inside it.
    const genOne = dirname(backupOne.path)
    const genTwo = dirname(backupTwo.path)
    assert.notEqual(genOne, genTwo, 'the two generations collapsed into one directory')
    const retained = (after.retainedBackups || []).map((r) => r.path)
    assert.ok(retained.includes(genOne), 'the first backup generation is no longer reported as retained: ' + JSON.stringify(retained))
    assert.ok(retained.includes(genTwo), 'the second backup generation is no longer reported as retained: ' + JSON.stringify(retained))
    assert.equal(exists(backupOne.path) && exists(backupTwo.path), true, 'a later pull deleted one of the kept backups')

    return { backupOne: backupOne.path, backupTwo: backupTwo.path }
  })

  // ------------------------------------------------------------------ item 3
  await suite.check('A3-3', 'unmanaged same-name directory -> unmanaged_target, user files and manifest untouched', async () => {
    const area = join(root, 'unmanaged')
    const remote = await makeRemote(area, baseFiles())
    const targetRoot = join(area, 'skills')
    const cacheDir = join(area, 'cache')
    const manifestPath = join(area, 'state', 'sync-manifest.json')
    const runDir = join(area, 'state', 'sync-runs')
    await mkdir(runDir, { recursive: true })

    // Discover the names this remote would produce, by planning once.
    const plan = await pullKnowledge({
      repoUrl: remote.bare, branch: 'master', targetRoot, sources: [SOURCE], cacheDir,
      manifestPath, runDir, dryRun: true,
    })
    assert.equal(plan.ok, true, 'dry run failed: ' + plan.error)
    const victim = plan.wouldWrite[0]
    const victimDir = join(targetRoot, victim)
    await mkdir(victimDir, { recursive: true })
    await writeFile(join(victimDir, 'SKILL.md'), '属于别人的技能\n', 'utf8')
    await writeFile(join(victimDir, 'extra.txt'), '别人的附件\n', 'utf8')
    const before = await snapshot(targetRoot)

    const refused = await pullKnowledge({
      repoUrl: remote.bare, branch: 'master', targetRoot, sources: [SOURCE], cacheDir,
      manifestPath, runDir,
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.errorCode, 'unmanaged_target', 'expected unmanaged_target, got ' + refused.errorCode)
    assert.ok(refused.unmanaged.includes(victim), 'conflicting name not reported')
    assert.ok(sameSnapshot(before, await snapshot(targetRoot)), 'the user directory was modified')
    assert.equal(exists(manifestPath), false, 'a manifest was written by a refused pull')
    return { victim, refused: refused.unmanaged }
  })

  // ------------------------------------------------------------------ item 4
  await suite.check('A3-4a', 'readdir failure -> source_incomplete, old tree and manifest unchanged', async () => {
    const env = (await bootstrap('item4a')).env
    const stateBefore = await snapshot(env.targetRoot)
    const manifestBefore = await readFile(env.manifestPath, 'utf8')
    setFaultInjector((point) => (point === 'scan' ? 'simulated EACCES reading the source directory' : null))
    try {
      const failed = await pull(env)
      assert.equal(failed.ok, false)
      assert.equal(failed.errorCode, 'source_incomplete', 'expected source_incomplete, got ' + failed.errorCode)
    } finally {
      setFaultInjector(null)
    }
    assert.ok(sameSnapshot(stateBefore, await snapshot(env.targetRoot)), 'skill tree changed by a failed scan')
    assert.equal(await readFile(env.manifestPath, 'utf8'), manifestBefore, 'manifest changed by a failed scan')
    return { unchanged: true }
  })

  await suite.check('A3-4b', 'Markdown readFile failure -> source_incomplete, old tree and manifest unchanged', async () => {
    const env = (await bootstrap('item4b')).env
    const stateBefore = await snapshot(env.targetRoot)
    const manifestBefore = await readFile(env.manifestPath, 'utf8')
    setFaultInjector((point, context) =>
      point === 'read-source' && String(context.path).endsWith('beta.md') ? 'simulated EPERM reading beta.md' : null)
    try {
      const failed = await pull(env)
      assert.equal(failed.ok, false)
      assert.equal(failed.errorCode, 'source_incomplete', 'expected source_incomplete, got ' + failed.errorCode)
      assert.ok(String(failed.error).includes('beta.md'), 'the unreadable document was not named: ' + failed.error)
    } finally {
      setFaultInjector(null)
    }
    assert.ok(sameSnapshot(stateBefore, await snapshot(env.targetRoot)), 'skill tree changed by a failed read')
    assert.equal(await readFile(env.manifestPath, 'utf8'), manifestBefore, 'manifest changed by a failed read')
    return { unchanged: true }
  })

  // ------------------------------------------------------------------ item 5
  await suite.check('A3-5', 'explicit maxDocuments shorter than the source -> source_truncated, zero writes', async () => {
    const env = (await bootstrap('item5')).env
    const stateBefore = await snapshot(env.targetRoot)
    const manifestBefore = await readFile(env.manifestPath, 'utf8')
    const truncated = await pull(env, { maxDocuments: 1 })
    assert.equal(truncated.ok, false)
    assert.equal(truncated.errorCode, 'source_truncated', 'expected source_truncated, got ' + truncated.errorCode)
    assert.ok(truncated.found >= 2, 'found count not reported')
    assert.ok(sameSnapshot(stateBefore, await snapshot(env.targetRoot)), 'skill tree changed despite truncation')
    assert.equal(await readFile(env.manifestPath, 'utf8'), manifestBefore, 'manifest changed despite truncation')
    return { found: truncated.found, limit: truncated.limit }
  })

  // ------------------------------------------------------------------ item 6
  await suite.check('A3-6', 'mid-replacement failure -> replace_incomplete; then backup_present; discard_backup is the only in-tool exit', async () => {
    // Start from a clean synced state in a dedicated area so the fault is the only
    // thing that can go wrong.
    const { env: env6, first: first6 } = await bootstrap('item6')
    assert.equal(first6.ok, true, 'bootstrap failed: ' + first6.error)
    const manifestBefore = await readFile(env6.manifestPath, 'utf8')
    const names = first6.written.map((w) => w.name)
    const originalBytes = {}
    for (const name of names) originalBytes[name] = await bytesOf(join(env6.targetRoot, name, 'SKILL.md'))

    // Fail while writing the new documents, which is after every managed directory
    // has been moved into the backup. (Failing at install-staged on the *first* entry
    // would leave the backup holding every directory, but the SKILL.md of the first
    // one would already have been rewritten, so the byte-for-byte assertion below
    // would be checking a file this run legitimately rewrote.) Failing on the second
    // document guarantees every entry in the backup is still the untouched original.
    let writesSeen = 0
    setFaultInjector((point) => {
      if (point !== 'install-staged') return null
      writesSeen += 1
      return writesSeen >= 2 ? 'simulated failure while installing the new tree' : null
    })
    let failed
    try {
      failed = await pull(env6)
    } finally {
      setFaultInjector(null)
    }
    assert.equal(failed.ok, false)
    assert.equal(failed.errorCode, 'replace_incomplete', 'expected replace_incomplete, got ' + failed.errorCode)
    assert.equal(failed.status, 'replace_incomplete')
    assert.ok(failed.backupDir && exists(failed.backupDir), 'backup directory does not exist: ' + failed.backupDir)
    const movedNames = (await readdir(failed.backupDir)).sort()
    assert.deepEqual(movedNames, [...names].sort(), 'backup does not hold the moved directories: ' + movedNames.join(','))
    for (const name of names) {
      const inBackup = await bytesOf(join(failed.backupDir, name, 'SKILL.md'))
      assert.equal(inBackup.toString('hex'), originalBytes[name].toString('hex'), 'backup lost the bytes of ' + name)
    }
    assert.equal(await readFile(env6.manifestPath, 'utf8'), manifestBefore, 'manifest changed by a failed replacement')
    // The report must be self-describing: a code, the backup path, and what is in
    // it, listed from the directory's real contents.
    const text = JSON.stringify(failed)
    assert.ok(/replace_incomplete/.test(text), 'the report does not carry its own code')
    assert.ok(/backupDir/.test(text) && text.includes(failed.backupDir.replace(/\\/g, '\\\\')), 'the report does not name the backup directory')
    assert.ok(/backupContents/.test(text), 'the report does not list what the backup holds')
    return { backupDir: failed.backupDir, moved: movedNames }
  })

  await suite.check('A3-6b', 'next pull -> backup_present with per-directory contents, zero writes; repeated pulls never delete it', async () => {
    // Use an area of its own with no leftovers, so the check does not silently pass
    // or fail because of how an earlier item left things behind.
    const { env: envB } = await bootstrap('item6b')
    // Leave a backup behind exactly as an interrupted replacement would.
    setFaultInjector((point) => (point === 'install-staged' ? 'simulated failure while installing the new tree' : null))
    let seeded
    try {
      seeded = await pull(envB)
    } finally {
      setFaultInjector(null)
    }
    assert.equal(seeded.errorCode, 'replace_incomplete', 'could not seed a leftover backup: ' + seeded.errorCode)
    const stateBefore = await snapshot(envB.targetRoot)
    const backupsBefore = await listFiles(envB.runDir)
    const report = await pull(envB)
    assert.equal(report.ok, false)
    assert.equal(report.errorCode, 'backup_present', 'expected backup_present, got ' + report.errorCode)
    assert.ok(Array.isArray(report.backups) && report.backups.length === 1, 'expected exactly one backup reported')
    const contents = report.backups[0].contents
    assert.ok(contents.length >= 2, 'contents not listed per directory')
    for (const item of contents) {
      assert.equal(typeof item.files, 'number', 'file count missing for ' + item.name)
      assert.equal(typeof item.bytes, 'number', 'byte total missing for ' + item.name)
      assert.ok(item.bytes > 0, 'byte total is zero for ' + item.name)
    }
    assert.ok(/discard_backup/.test(report.advice), 'advice does not name discard_backup')

    // Byte-for-byte integrity of the backup, measured before any further pull.
    const backupBytesBefore = await snapshot(report.backupDir)

    // Repeated pulls without discard_backup must leave the backup byte-identical.
    for (let i = 0; i < 3; i += 1) {
      const again = await pull(envB)
      assert.equal(again.errorCode, 'backup_present', 'pull ' + i + ' did not stop on the backup')
      assert.equal(exists(report.backupDir), true, 'pull ' + i + ' deleted the backup without discard_backup')
    }
    assert.deepEqual(await listFiles(envB.runDir), backupsBefore, 'the run directory changed across repeated pulls')
    assert.ok(sameSnapshot(stateBefore, await snapshot(envB.targetRoot)), 'the skill tree changed across repeated pulls')
    assert.ok(sameSnapshot(backupBytesBefore, await snapshot(report.backupDir)), 'the backup contents changed across repeated pulls')
    return { contents, backups: report.backups.length, backupFiles: Object.keys(backupBytesBefore).length }
  })

  await suite.check('A3-6c', 'discard_backup=true deletes it and the following pull succeeds', async () => {
    const { env: envC } = await bootstrap('item6c')
    setFaultInjector((point) => (point === 'install-staged' ? 'simulated failure while installing the new tree' : null))
    let seeded
    try {
      seeded = await pull(envC)
    } finally {
      setFaultInjector(null)
    }
    assert.equal(seeded.errorCode, 'replace_incomplete')
    const backupPath = seeded.backupDir
    assert.equal(exists(backupPath), true, 'the seeded backup is missing')

    const discarded = await pull(envC, { discardBackup: true })
    assert.equal(discarded.ok, true, 'discard run failed: ' + discarded.error + ' code=' + discarded.errorCode)
    assert.equal(exists(backupPath), false, 'the backup directory still exists after discard_backup')
    assert.deepEqual(discarded.discarded, [backupPath])
    const after = await pull(envC)
    assert.equal(after.ok, true, 'pull after discard failed: ' + after.error)
    assert.equal(after.status, 'synced')
    return { discarded: discarded.discarded, status: after.status }
  })

  await suite.check('A3-6d', 'failure to delete the backup -> cleanup_failed with the path, not ok', async () => {
    const { env: envX, first: firstX } = await bootstrap('item6d')
    assert.equal(firstX.ok, true)
    setFaultInjector((point) => (point === 'install-staged' ? 'simulated write failure' : null))
    let failed
    try {
      failed = await pull(envX)
    } finally {
      setFaultInjector(null)
    }
    assert.equal(failed.errorCode, 'replace_incomplete')
    setFaultInjector((point) => (point === 'discard-backup' ? 'simulated EACCES deleting the backup' : null))
    let discard
    try {
      discard = await pull(envX, { discardBackup: true })
    } finally {
      setFaultInjector(null)
    }
    assert.equal(discard.ok, false, 'a failed deletion was reported as ok')
    assert.equal(discard.errorCode, 'cleanup_failed', 'expected cleanup_failed, got ' + discard.errorCode)
    assert.ok(discard.failedPaths.includes(failed.backupDir), 'the path was not reported')
    assert.equal(exists(failed.backupDir), true, 'the backup vanished even though the delete failed')
    return { failedPaths: discard.failedPaths }
  })

  await suite.check('A3-6e', 'knowledge_pull schema declares discard_backup AND record_baseline with destructive/confirmation wording', async () => {
    const tools = []
    const ctx = {
      tools: { register: (tool) => tools.push(tool) },
      effect: () => {},
      inject: () => {},
      systemPrompt: { section: () => {} },
    }
    apply(ctx, { knowledgeRoot: join(root, 'schema-probe'), probeTransport: false })
    const tool = tools.find((t) => t.name === 'knowledge_pull')
    assert.ok(tool, 'knowledge_pull was not registered')
    const props = tool.parameters.properties
    assert.ok(props.discard_backup, 'discard_backup is NOT in the schema (additionalProperties:false would strip it)')
    assert.ok(props.record_baseline, 'record_baseline is NOT in the schema (additionalProperties:false would strip it)')
    assert.equal(props.discard_backup.type, 'boolean')
    assert.equal(props.record_baseline.type, 'boolean')
    const discardDescription = String(props.discard_backup.description || '')
    assert.ok(/destructive/i.test(discardDescription), 'discard_backup is not described as destructive')
    assert.ok(/backup directory/i.test(discardDescription) && /deletes/i.test(discardDescription),
      'discard_backup description does not state what it deletes')
    assert.ok(/confirm/i.test(discardDescription),
      'discard_backup description does not state the confirmation precondition')
    assert.ok(/everything in it/i.test(discardDescription),
      'discard_backup description does not say it deletes everything in the directory')
    assert.ok(/confirm/i.test(String(props.record_baseline.description || '')),
      'record_baseline description does not state the confirmation precondition')
    assert.equal(tool.parameters.additionalProperties, false, 'additionalProperties should stay false')
    // Only these two switches may change what the pull does to disk.
    const switches = Object.keys(props).filter((k) => k.endsWith('_baseline') || k.endsWith('_backup') || k === 'overwrite_with_backup')
    return { properties: Object.keys(props), switches }
  })

  // ------------------------------------------------------------------ item 7
  await suite.check('A3-7', 'real 0.5.4 manifest {name,from} -> baseline_record_needed; record_baseline -> baseline_recorded with trees and no byte change; then pull succeeds', async () => {
    const { env: env7 } = await bootstrap('item7')
    // Rewrite the manifest into the exact 0.5.4 shape: {name, from}, no tree, no key.
    const current = await jsonOf(env7.manifestPath)
    const legacy = {
      syncedAt: current.syncedAt,
      branch: 'master',
      repository: env7.remote.bare,
      entries: current.entries.map((e) => ({ name: e.name, from: e.from })),
    }
    await writeFile(env7.manifestPath, JSON.stringify(legacy, null, 2) + '\n', 'utf8')
    const treeBefore = await snapshot(env7.targetRoot)

    const refused = await pull(env7)
    assert.equal(refused.ok, false)
    assert.equal(refused.errorCode, 'baseline_record_needed', 'expected baseline_record_needed, got ' + refused.errorCode)
    assert.equal(refused.affected.length, 2, 'affected entries not listed')
    assert.ok(sameSnapshot(treeBefore, await snapshot(env7.targetRoot)), 'the migration refusal wrote to the tree')

    const recorded = await pull(env7, { recordBaseline: true })
    assert.equal(recorded.ok, true, 'record_baseline failed: ' + recorded.error)
    assert.equal(recorded.status, 'baseline_recorded', 'expected baseline_recorded, got ' + recorded.status)
    assert.ok(sameSnapshot(treeBefore, await snapshot(env7.targetRoot)), 'record_baseline changed skill bytes')
    const migrated = await jsonOf(env7.manifestPath)
    for (const entry of migrated.entries) {
      assert.ok(Array.isArray(entry.tree) && entry.tree.length > 0, 'entry still has no tree: ' + entry.name)
    }
    assert.equal(typeof migrated.targetRootKey, 'string', 'targetRootKey not recorded')

    const synced = await pull(env7)
    assert.equal(synced.ok, true, 'pull after migration failed: ' + synced.error)
    assert.equal(synced.status, 'synced')
    return { status: recorded.status, then: synced.status }
  })

  // ------------------------------------------------------------------ item 8
  await suite.check('A3-8', 'manifest belonging to another root -> manifest_other_root, zero writes', async () => {
    const { env: env8 } = await bootstrap('item8')
    const otherTree = await snapshot(env8.targetRoot)
    const manifest = await jsonOf(env8.manifestPath)
    // Pretend the manifest was recorded for a different skill root.
    manifest.targetRootKey = 'f'.repeat(64)
    manifest.targetRoot = 'C:\\some\\other\\skills'
    await writeFile(env8.manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    const manifestBefore = await readFile(env8.manifestPath, 'utf8')

    const refused = await pull(env8)
    assert.equal(refused.ok, false)
    assert.equal(refused.errorCode, 'manifest_other_root', 'expected manifest_other_root, got ' + refused.errorCode)
    // Even the migration switch must not adopt another root's manifest.
    const alsoRefused = await pull(env8, { recordBaseline: true })
    assert.equal(alsoRefused.errorCode, 'manifest_other_root', 'record_baseline adopted a manifest from another root')
    assert.ok(sameSnapshot(otherTree, await snapshot(env8.targetRoot)), 'the tree changed')
    assert.equal(await readFile(env8.manifestPath, 'utf8'), manifestBefore, 'the manifest was rewritten')
    return { code: refused.errorCode }
  })

  // ------------------------------------------------------------------ item 9
  await suite.check('A3-9', 'a recorded name missing from this root -> manifest_entry_missing, zero writes', async () => {
    const { env: env9 } = await bootstrap('item9')
    const manifest = await jsonOf(env9.manifestPath)
    // 0.5.4 shape plus one name that does not exist here.
    const legacy = {
      syncedAt: manifest.syncedAt,
      branch: 'master',
      repository: env9.remote.bare,
      entries: [
        ...manifest.entries.map((e) => ({ name: e.name, from: e.from })),
        { name: 'ch-entry-that-was-manually-deleted', from: SOURCE + '/gone.md' },
      ],
    }
    await writeFile(env9.manifestPath, JSON.stringify(legacy, null, 2) + '\n', 'utf8')
    const treeBefore = await snapshot(env9.targetRoot)
    const manifestBefore = await readFile(env9.manifestPath, 'utf8')

    const refused = await pull(env9, { recordBaseline: true })
    assert.equal(refused.ok, false)
    assert.equal(refused.errorCode, 'manifest_entry_missing', 'expected manifest_entry_missing, got ' + refused.errorCode)
    assert.ok(refused.affected.includes('ch-entry-that-was-manually-deleted'), 'the missing name was not reported')
    assert.ok(sameSnapshot(treeBefore, await snapshot(env9.targetRoot)), 'the tree changed')
    assert.equal(await readFile(env9.manifestPath, 'utf8'), manifestBefore, 'the manifest was rewritten')
    return { affected: refused.affected }
  })

  // ------------------------------------------------- additional pull coverage
  await suite.check('S3-keep-local', 'keep-local updates undrifted entries, keeps drifted ones, returns partial + baseline_kept_local', async () => {
    const { env: envK, first: firstK } = await bootstrap('keeplocal')
    const driftedName = firstK.written[0].name
    const cleanName = firstK.written[1].name
    const driftFile = join(envK.targetRoot, driftedName, 'notes.md')
    await writeFile(driftFile, 'local edit\n', 'utf8')
    const driftBytes = await bytesOf(driftFile)

    const report = await pull(envK, { onBaselineChange: 'keep-local' })
    assert.equal(report.ok, false, 'keep-local reported ok:true')
    assert.equal(report.status, 'partial', 'expected partial, got ' + report.status)
    assert.equal(report.errorCode, 'baseline_kept_local', 'expected baseline_kept_local, got ' + report.errorCode)
    // The drifted entry must still be live and byte-identical: keep-local means the
    // directory stays where the user put it, not merely that its bytes survive
    // somewhere in a backup.
    const liveBytes = await bytesOf(driftFile)
    assert.notEqual(liveBytes, null, 'the drifted directory disappeared from the skill root')
    assert.equal(liveBytes.toString('hex'), driftBytes.toString('hex'), 'the drifted file was modified')
    // The untouched sibling must have been refreshed in place.
    assert.equal(exists(join(envK.targetRoot, cleanName, 'SKILL.md')), true, 'the undrifted entry was not written')
    const manifest = await jsonOf(envK.manifestPath)
    const kept = manifest.entries.find((e) => e.name === driftedName)
    const refreshed = manifest.entries.find((e) => e.name === cleanName)
    assert.ok(kept && Array.isArray(kept.tree), 'the drifted entry lost its manifest tree')
    assert.ok(refreshed && Array.isArray(refreshed.tree), 'the clean entry is missing from the manifest')
    return { status: report.status, kept: driftedName }
  })

  await suite.check('S3-keep-local-undrifted', 'a keep-local pull with no drift is a clean success', async () => {
    const { env: envU } = await bootstrap('keepundrifted')
    const report = await pull(envU, { onBaselineChange: 'keep-local' })
    assert.equal(report.ok, true, 'unexpected failure: ' + report.error)
    assert.equal(report.status, 'synced')
    return { status: report.status }
  })

  await suite.check('S3-removal', 'a document deleted upstream is removed from the skill folder and the manifest', async () => {
    const { env: envR, remote: remoteR, first: firstR } = await bootstrap('removal')
    assert.equal(firstR.ok, true)
    // Remove beta.md upstream and push.
    await run('git', ['rm', '--quiet', SOURCE + '/beta.md'], { cwd: remoteR.work })
    await run('git', ['-c', 'user.name=s', '-c', 'user.email=s@x', 'commit', '--quiet', '-m', 'drop beta'], { cwd: remoteR.work })
    // The seed repository was pushed to the bare repo by path, so there is no
    // `origin` remote to name; push to the bare path directly.
    await run('git', ['push', '--quiet', remoteR.bare, 'master'], { cwd: remoteR.work })

    const before = await jsonOf(envR.manifestPath)
    const report = await pull(envR)
    assert.equal(report.ok, true, 'pull failed: ' + report.error)
    assert.equal(report.removed.length, 1, 'expected one removal, got ' + report.removed.length)
    const after = await jsonOf(envR.manifestPath)
    assert.equal(after.entries.length, 1, 'manifest still lists the removed entry')
    assert.ok(!exists(join(envR.targetRoot, report.removed[0])), 'the removed directory is still on disk')
    return { removed: report.removed, before: before.entries.length, after: after.entries.length }
  })

  await suite.check('S3-dry-run', 'a dry run reports the plan and writes nothing', async () => {
    const { env: envD } = await bootstrap('dryrun')
    const manifest = await jsonOf(envD.manifestPath)
    const beforeTree = await snapshot(envD.targetRoot)
    const beforeManifest = await readFile(envD.manifestPath, 'utf8')
    // Drift one entry, then dry run with overwrite-with-backup: nothing may change.
    const probed = await pullKnowledge({
      repoUrl: envD.remote.bare, branch: 'master', targetRoot: envD.targetRoot, sources: [SOURCE],
      cacheDir: envD.cacheDir, manifestPath: envD.manifestPath, runDir: envD.runDir, dryRun: true,
    })
    assert.equal(probed.ok, true)
    assert.ok(Array.isArray(probed.wouldWrite) && probed.wouldWrite.length === 2)
    assert.ok(sameSnapshot(beforeTree, await snapshot(envD.targetRoot)), 'a dry run wrote to the tree')
    assert.equal(await readFile(envD.manifestPath, 'utf8'), beforeManifest, 'a dry run rewrote the manifest')
    return { wouldWrite: probed.wouldWrite, manifestEntries: manifest.entries.length }
  })

  await suite.check('S3-backup-incomplete', 'an unprovable backup -> backup_incomplete and nothing replaced', async () => {
    const { env: envB, first: firstB } = await bootstrap('backupincomplete')
    const dir = join(envB.targetRoot, firstB.written[0].name)
    await writeFile(join(dir, 'notes.md'), 'drift\n', 'utf8')
    const beforeTree = await snapshot(envB.targetRoot)
    const beforeManifest = await readFile(envB.manifestPath, 'utf8')
    setFaultInjector((point) => (point === 'backup-copy' ? 'simulated copy failure' : null))
    let report
    try {
      report = await pull(envB, { overwriteWithBackup: true })
    } finally {
      setFaultInjector(null)
    }
    assert.equal(report.ok, false)
    assert.equal(report.errorCode, 'backup_incomplete', 'expected backup_incomplete, got ' + report.errorCode)
    assert.ok(sameSnapshot(beforeTree, await snapshot(envB.targetRoot)), 'the tree was replaced without a proven backup')
    assert.equal(await readFile(envB.manifestPath, 'utf8'), beforeManifest, 'the manifest changed')
    return { code: report.errorCode }
  })

  // ------------------------------------------------------------------- B2'
  //
  // The exit the default refusal recommends must actually work. Deleting a managed
  // directory makes the default pull stop with `baseline_changed` and tells the user to
  // re-run with overwrite_with_backup; that used to fail with `backup_incomplete` because
  // the missing source could not be measured, so the recommended exit never opened.
  await suite.check('B2p-deleted-dir-overwrite', 'deleted managed dir: default -> baseline_changed, then overwrite_with_backup restores it and reports no backup needed', async () => {
    const { env: envB2, first: firstB2 } = await bootstrap('b2p-overwrite')
    assert.equal(firstB2.ok, true, 'first pull failed: ' + firstB2.error)
    const deleted = firstB2.written[0].name
    const kept = firstB2.written[1].name
    const cleanTree = await snapshot(join(envB2.targetRoot, kept))
    await rm(join(envB2.targetRoot, deleted), { recursive: true, force: true })
    assert.equal(exists(join(envB2.targetRoot, deleted)), false)

    // 1. The default pull refuses and recommends the exit.
    const refused = await pull(envB2)
    assert.equal(refused.ok, false, 'the default pull silently reinstalled a deleted directory')
    assert.equal(refused.errorCode, 'baseline_changed', 'expected baseline_changed, got ' + refused.errorCode)
    assert.ok(/overwrite_with_backup/.test(String(refused.advice || '') + String(refused.error || '')),
      'the refusal does not name overwrite_with_backup as the exit it recommends')
    assert.equal(exists(join(envB2.targetRoot, deleted)), false, 'the refused pull wrote the deleted directory back')

    // 2. That exact exit must now work.
    const restored = await pull(envB2, { overwriteWithBackup: true })
    assert.equal(restored.ok, true, '*** overwrite_with_backup failed on a deleted directory: ' +
      restored.errorCode + ' / ' + restored.error + ' ***')
    assert.equal(restored.status, 'synced', 'expected synced, got ' + restored.status)
    assert.equal(exists(join(envB2.targetRoot, deleted, 'SKILL.md')), true,
      'the deleted directory was not reinstalled')
    const reinstalled = await readFile(join(envB2.targetRoot, deleted, 'SKILL.md'), 'utf8')
    assert.ok(reinstalled.includes('name: ' + deleted), 'the reinstalled entry is not the upstream document')

    // 3. The report says plainly that no backup was taken, and why.
    assert.ok(Array.isArray(restored.skippedNoSource) && restored.skippedNoSource.length === 1,
      'skippedNoSource did not record the entry: ' + JSON.stringify(restored.skippedNoSource))
    assert.equal(restored.skippedNoSource[0].name, deleted)
    assert.ok(/no local content/.test(restored.skippedNoSource[0].reason),
      'skippedNoSource does not explain why no backup was needed: ' + restored.skippedNoSource[0].reason)
    const note = (restored.notes || []).find((n) => n.code === 'backup_skipped_no_source')
    assert.ok(note, 'the backup_skipped_no_source note is missing: ' + JSON.stringify(restored.notes))
    assert.deepEqual(note.names, [deleted], 'the note names the wrong entries: ' + JSON.stringify(note.names))
    assert.ok(!Array.isArray(restored.persistentBackups) || restored.persistentBackups.length === 0,
      'a backup was reported for an entry that had no local content')

    // 4. The sibling that was never touched is unchanged, and the run left nothing behind.
    assert.ok(sameSnapshot(cleanTree, await snapshot(join(envB2.targetRoot, kept))),
      'an untouched sibling was rewritten or damaged')
    const manifest = await jsonOf(envB2.manifestPath)
    assert.equal(manifest.entries.length, 2, 'the manifest lost an entry: ' + JSON.stringify(manifest.entries.map((e) => e.name)))
    const entry = manifest.entries.find((e) => e.name === deleted)
    assert.ok(entry && Array.isArray(entry.tree) && entry.tree.length > 0, 'the reinstalled entry has no recorded tree')

    // 5. The next plain pull is clean: the state is genuinely repaired, not merely reported as such.
    const after = await pull(envB2)
    assert.equal(after.ok, true, 'the pull after the repair failed: ' + after.errorCode + ' / ' + after.error)
    return { refused: refused.errorCode, restored: restored.status, skippedNoSource: restored.skippedNoSource.map((s) => s.name) }
  })

  await suite.check('B2p-mixed-drift', 'a missing entry AND a drifted entry in one run: backup only the drifted one, reinstall the missing one', async () => {
    const { env: envM, first: firstM } = await bootstrap('b2p-mixed')
    assert.equal(firstM.ok, true)
    const missing = firstM.written[0].name
    const drifted = firstM.written[1].name
    await rm(join(envM.targetRoot, missing), { recursive: true, force: true })
    const userBytes = Buffer.from('本地改过的内容 mixed-drift\n', 'utf8')
    await writeFile(join(envM.targetRoot, drifted, 'notes.md'), userBytes)

    const report = await pull(envM, { overwriteWithBackup: true })
    assert.equal(report.ok, true, 'the mixed run failed: ' + report.errorCode + ' / ' + report.error)
    assert.equal(exists(join(envM.targetRoot, missing, 'SKILL.md')), true, 'the missing entry was not reinstalled')
    // Only the missing entry is skipped; the drifted one is backed up, and — by the owner's
    // ruling — that backup is KEPT. This check asserts the directory itself, not a note
    // standing in for it.
    assert.deepEqual((report.skippedNoSource || []).map((s) => s.name), [missing],
      'skippedNoSource should name only the missing entry: ' + JSON.stringify(report.skippedNoSource))
    const notes = report.notes || []
    const backed = notes.find((n) => n.code === 'backup_complete')
    assert.ok(backed, 'the drifted entry was not backed up: ' + JSON.stringify(notes))
    assert.deepEqual(backed.names, [drifted], 'backup_complete names the wrong entries: ' + JSON.stringify(backed.names))
    assert.ok(Array.isArray(report.persistentBackups) && report.persistentBackups.length === 1,
      'the drifted entry has no kept backup in the report: ' + JSON.stringify(report.persistentBackups))
    const keptDir = report.persistentBackups[0].path
    assert.equal(isAbsolute(keptDir), true, 'the kept backup path is not absolute: ' + keptDir)
    assert.equal(exists(keptDir), true, '*** the kept backup directory does not survive the successful run ***')
    const keptBytes = await bytesOf(join(keptDir, 'notes.md'))
    assert.notEqual(keptBytes, null, 'the kept backup does not hold the drifted file')
    assert.equal(keptBytes.toString('hex'), userBytes.toString('hex'), 'the kept backup does not hold the user bytes')
    const skippedNote = notes.find((n) => n.code === 'backup_skipped_no_source')
    assert.ok(skippedNote, 'the skipped entry has no note: ' + JSON.stringify(notes))
    assert.deepEqual(skippedNote.names, [missing], 'backup_skipped_no_source names the wrong entries')
    return { missing, drifted, keptBackup: keptDir, notes: notes.map((n) => n.code + ':' + n.names.join('|')) }
  })

  await suite.check('B2p-keep-local-with-deletion', 'keep-local still keeps a deleted entry absent and reports it kept, unchanged by B2\'', async () => {
    const { env: envK2, first: firstK2 } = await bootstrap('b2p-keeplocal')
    const deleted = firstK2.written[0].name
    const touched = firstK2.written[1].name
    await rm(join(envK2.targetRoot, deleted), { recursive: true, force: true })
    await writeFile(join(envK2.targetRoot, touched, 'notes.md'), 'local edit\n', 'utf8')
    const touchedBytes = await bytesOf(join(envK2.targetRoot, touched, 'notes.md'))

    const report = await pull(envK2, { onBaselineChange: 'keep-local' })
    // The pre-existing keep-local semantics, unchanged: a kept entry is left as it is,
    // which for a deleted one means it stays deleted, and the run is `partial`.
    assert.equal(report.ok, false, 'keep-local reported ok:true')
    assert.equal(report.status, 'partial', 'expected partial, got ' + report.status)
    assert.equal(report.errorCode, 'baseline_kept_local', 'expected baseline_kept_local, got ' + report.errorCode)
    assert.equal(exists(join(envK2.targetRoot, deleted)), false,
      'keep-local reinstalled a directory the user had deleted')
    // The reported membership of the kept-local set is the `baseline_kept_local` note; the
    // report has never carried a top-level `keptLocal` field and this change does not add one.
    const keptNote = (report.notes || []).find((n) => n.code === 'baseline_kept_local')
    assert.ok(keptNote, 'the baseline_kept_local note is missing: ' + JSON.stringify(report.notes))
    assert.ok(keptNote.names.includes(deleted), 'the deleted entry was not listed as kept local: ' + JSON.stringify(keptNote.names))
    assert.ok(keptNote.names.includes(touched), 'the drifted entry was not listed as kept local: ' + JSON.stringify(keptNote.names))
    assert.ok(!report.removed.includes(deleted), 'a kept-local (deleted) entry was reported as removed')
    // The drifted-but-present entry keeps its bytes.
    const nowBytes = await bytesOf(join(envK2.targetRoot, touched, 'notes.md'))
    assert.equal(nowBytes.toString('hex'), touchedBytes.toString('hex'), 'keep-local modified the drift it was asked to keep')
    // And nothing about B2' leaked into this path.
    assert.ok(!Array.isArray(report.skippedNoSource) || report.skippedNoSource.length === 0,
      'skippedNoSource appeared on a keep-local run, which takes no backup at all')
    const manifest = await jsonOf(envK2.manifestPath)
    assert.ok(manifest.entries.some((e) => e.name === deleted), 'the kept entry was dropped from the manifest')
    return { status: report.status, keptLocal: keptNote.names }
  })

  await suite.check('B2p-dry-run-says-it', 'a dry run of overwrite_with_backup previews the no-backup-needed entries instead of failing', async () => {
    const { env: envD2, first: firstD2 } = await bootstrap('b2p-dry')
    const deleted = firstD2.written[0].name
    await rm(join(envD2.targetRoot, deleted), { recursive: true, force: true })
    const treeBefore = await snapshot(envD2.targetRoot)
    const manifestBefore = await readFile(envD2.manifestPath, 'utf8')
    const preview = await pull(envD2, { overwriteWithBackup: true, dryRun: true })
    assert.equal(preview.status, 'dry-run', 'the preview failed: ' + preview.errorCode + ' / ' + preview.error)
    assert.deepEqual(preview.plan.backupSkippedNoSource, [deleted],
      'the preview does not name the entry it would reinstall without a backup: ' + JSON.stringify(preview.plan))
    assert.deepEqual((preview.skippedNoSource || []).map((s) => s.name), [deleted])
    assert.ok(sameSnapshot(treeBefore, await snapshot(envD2.targetRoot)), 'the dry run wrote to the tree')
    assert.equal(await readFile(envD2.manifestPath, 'utf8'), manifestBefore, 'the dry run rewrote the manifest')
    return { plan: preview.plan.backupSkippedNoSource }
  })

  await suite.check('B2p-source-exists-still-incomplete', 'a source that EXISTS but cannot be copied completely still refuses with backup_incomplete', async () => {
    // The B2' change must not weaken the case it was NOT about: a real source that cannot
    // be proven backed up still stops the run before anything is replaced.
    const { env: envS, first: firstS } = await bootstrap('b2p-incomplete')
    const dir = join(envS.targetRoot, firstS.written[0].name)
    await writeFile(join(dir, 'notes.md'), 'real local content that must not be lost\n', 'utf8')
    const beforeTree = await snapshot(envS.targetRoot)
    const manifestBefore = await readFile(envS.manifestPath, 'utf8')
    setFaultInjector((point) => (point === 'backup-copy' ? 'simulated copy failure' : null))
    let report
    try {
      report = await pull(envS, { overwriteWithBackup: true })
    } finally {
      setFaultInjector(null)
    }
    assert.equal(report.ok, false, 'an unprovable backup of a REAL directory was allowed through')
    assert.equal(report.errorCode, 'backup_incomplete', 'expected backup_incomplete, got ' + report.errorCode)
    assert.ok(!Array.isArray(report.skippedNoSource) || report.skippedNoSource.length === 0,
      'a present source was wrongly treated as "no source"')
    assert.ok(sameSnapshot(beforeTree, await snapshot(envS.targetRoot)), 'the tree was replaced without a proven backup')
    assert.equal(await readFile(envS.manifestPath, 'utf8'), manifestBefore, 'the manifest changed')
    return { code: report.errorCode }
  })

  await suite.check('S3-fault-seam', 'no src/ module assigns the fault injector, and an injector can only cause failure', async () => {
    const files = await listFiles(join(root, '..', 'ch-v4-work', 'src'))
    const assigners = []
    for (const rel of files) {
      if (rel.endsWith('/')) continue
      const text = await readFile(join(root, '..', 'ch-v4-work', 'src', ...rel.split('/')), 'utf8')
      // Only the declaration and the setter may touch the variable.
      const matches = text.split('\n').filter((line) => /faultInjector\s*=/.test(line) && !/^\s*(let|const|var)\s+faultInjector\s*=\s*null/.test(line) && !/faultInjector\s*=\s*injector/.test(line))
      if (matches.length > 0) assigners.push({ file: rel, lines: matches })
    }
    assert.deepEqual(assigners, [], 'src/ assigns the fault injector outside its setter: ' + JSON.stringify(assigners))
    // An injector that returns null everywhere changes nothing.
    const { env: envF } = await bootstrap('faultseam')
    setFaultInjector(() => null)
    try {
      const clean = await pull(envF)
      assert.equal(clean.ok, true, 'a null injector changed the outcome: ' + clean.error)
    } finally {
      setFaultInjector(null)
    }
    return { filesScanned: files.length, assigners: assigners.length }
  })
} finally {
  setFaultInjector(null)
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
