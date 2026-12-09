// Suite 7 — the tool level: everything the host actually calls.
//
// Every other suite drives `pullKnowledge()` / `flushStaged()` / `publishKnowledge()`
// directly, which bypasses `index.js`. That is how a lock path equal to the skill root
// went unnoticed: it only bites when the pull is invoked through the tool wrapper, which
// is the only way the host ever invokes it. This suite goes through `apply(ctx, config)`
// plus `knowledge_pull.execute()` / `knowledge_flush.execute()` and asserts on what is on
// disk afterwards.
//
// It covers B1 (lock/resource separation), B2 (dry-run read-only), B3 (quarantine in the
// verdict), B4 (local deletion and keep-local manifest membership), B5 (same-name dirent
// kinds) and B8 (replace_incomplete side effects).

import { join } from 'node:path'
import { mkdir, readFile, readdir, writeFile, symlink, rm } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  snapshot,
  sameSnapshot,
  listFiles,
  strongDocument,
  jsonOf,
  exists,
  git,
} from './helpers.mjs'

/**
 * Snapshot limited to what a pull is responsible for: the skill root, the sync manifest
 * and the run directory. The git working clone under `cache/` is deliberately excluded —
 * `git fetch`/`reset` touch its index, logs and FETCH_HEAD on every run by design, and
 * counting that as "the pull changed something" would make the assertion meaningless.
 * The cache is never the user's data; the three paths below are.
 */
async function userState(h) {
  // The manifest file itself, not its parent directory: the parent also holds the git
  // clone, and snapshotting it would fold the clone's churn back into the comparison.
  const manifestPath = join(h.config.cacheDir, '..', 'sync-manifest.json')
  const manifestBytes = exists(manifestPath) ? await readFile(manifestPath) : null
  const { contentHashOf } = await import('../src/hashing.js')
  return {
    skills: await snapshot(h.config.knowledgeRoot),
    manifest: { value: manifestBytes === null ? 'absent' : contentHashOf(manifestBytes) + ':' + manifestBytes.length },
    staging: await snapshot(h.config.stagingRoot),
    runDirs: (await listFiles(join(h.config.cacheDir, '..', 'sync-runs'))).filter((p) => !p.includes('/cache')),
    backups: await listFiles(join(h.config.cacheDir, '..', 'backups')),
    // The lock only exists while a run holds it; a leftover one is a state change.
    locks: await listFiles(join(h.config.cacheDir, '..', '.cooperation-harness-locks')),
  }
}

/** State that a refused or dry-run pull must leave untouched, compared field by field. */
function userStateEqual(a, b) {
  return sameSnapshot(a.skills, b.skills) &&
    a.manifest.value === b.manifest.value &&
    sameSnapshot(a.staging, b.staging) &&
    JSON.stringify(a.runDirs) === JSON.stringify(b.runDirs) &&
    JSON.stringify(a.backups) === JSON.stringify(b.backups) &&
    JSON.stringify(a.locks) === JSON.stringify(b.locks)
}

function describeDiff(a, b) {
  const out = []
  for (const key of ['skills', 'staging']) {
    const before = a[key]
    const after = b[key]
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[k] !== after[k]) out.push(key + ':' + k)
    }
  }
  if (a.manifest.value !== b.manifest.value) out.push('sync-manifest.json')
  if (JSON.stringify(a.runDirs) !== JSON.stringify(b.runDirs)) out.push('runDirs')
  if (JSON.stringify(a.backups) !== JSON.stringify(b.backups)) out.push('backups')
  if (JSON.stringify(a.locks) !== JSON.stringify(b.locks)) out.push('locks')
  return out.slice(0, 8)
}
import { apply } from '../index.js'
import { lockPathFor, stagingLockPath, LOCK_DIR_NAME, isSafeLockPath } from '../src/lock.js'
import { setFaultInjector } from '../src/sync.js'

const suite = createSuite('suite7 tool-level (execute path): B1 B2 B3 B4 B5 B8')
const root = await scratchDir('s7')
const SOURCE = '.agent/knowledge'

/** Build a plugin instance against a throwaway config and return its tools by name. */
function pluginFor(config) {
  const tools = []
  const ctx = {
    tools: { register: (tool) => tools.push(tool) },
    effect: () => {},
    inject: () => {},
    systemPrompt: { section: () => {} },
  }
  apply(ctx, config)
  const byName = {}
  for (const tool of tools) byName[tool.name] = tool
  return byName
}

/** A remote repo plus a full config pointing a plugin instance at throwaway paths. */
async function harness(name, files) {
  const area = join(root, name)
  const remote = await makeRemote(area, files)
  const config = {
    knowledgeRoot: join(area, 'skills'),
    cacheDir: join(area, 'cache'),
    publishCacheDir: join(area, 'publish'),
    stagingRoot: join(area, 'staging'),
    repoUrl: 'file:///' + remote.bare.replace(/\\/g, '/'),
    probeTransport: false,
    contributor: 'alice',
  }
  await mkdir(config.stagingRoot, { recursive: true })
  const tools = pluginFor(config)
  return { area, remote, config, tools }
}

const baseFiles = () => ({
  [SOURCE + '/alpha.md']: strongDocument('Alpha 标题'),
  [SOURCE + '/beta.md']: strongDocument('Beta 标题'),
})

try {
  // ------------------------------------------------------------------- B1
  await suite.check('B1-lock-separated', 'lockPathFor never returns the resource; release cannot delete it', async () => {
    const resource = join(root, 'b1-lock', 'skills')
    const lock = lockPathFor(resource)
    assert.notEqual(lock.toLowerCase(), resource.toLowerCase(), 'the lock path IS the resource path')
    assert.equal(lock.includes(LOCK_DIR_NAME), true, 'the lock is not in the dedicated lock directory')
    assert.equal(isSafeLockPath(lock, [resource]).ok, true, 'a normal lock path was rejected')
    // The guard itself must catch the dangerous shapes.
    assert.equal(isSafeLockPath(resource, [resource]).ok, false, 'a lock equal to the resource was allowed')
    assert.equal(isSafeLockPath(join(resource, 'x.lock'), [resource]).ok, false, 'a lock inside the resource was allowed')
    assert.equal(isSafeLockPath(join(resource, '..'), [resource]).ok, false, 'a lock containing the resource was allowed')
    // Different resources get different locks; staging uses the same rule.
    assert.notEqual(lockPathFor(resource), lockPathFor(join(root, 'b1-lock', 'other')))
    assert.equal(stagingLockPath(resource), lockPathFor(resource), 'staging and pull disagree on the lock for one path')
    return { lock, resource }
  })

  await suite.check('B1-execute-keeps-root', 'knowledge_pull.execute() on a NEW root leaves the root and its content in place', async () => {
    const h = await harness('b1-new', baseFiles())
    assert.equal(exists(h.config.knowledgeRoot), false, 'the skill root should not pre-exist')
    const result = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(result.ok, true, 'pull failed: ' + result.error)
    assert.equal(result.status, 'synced')
    assert.equal(exists(h.config.knowledgeRoot), true, '*** THE SKILL ROOT WAS DELETED ***')
    const names = (await readdir(h.config.knowledgeRoot)).sort()
    assert.deepEqual(names, ['ch-alpha', 'ch-beta'], 'unexpected skill root contents: ' + names.join(','))
    for (const name of names) {
      const text = await readFile(join(h.config.knowledgeRoot, name, 'SKILL.md'), 'utf8')
      assert.ok(text.includes('name: ' + name), 'SKILL.md of ' + name + ' is not what was written')
    }
    // The lock directory is beside the root, never inside it.
    assert.equal(exists(join(h.config.knowledgeRoot, LOCK_DIR_NAME)), false)
    return { names }
  })

  await suite.check('B1-execute-preexisting-root', 'a PRE-EXISTING skill root pulls normally (it used to be judged foreign)', async () => {
    const h = await harness('b1-pre', baseFiles())
    await mkdir(h.config.knowledgeRoot, { recursive: true })
    await writeFile(join(h.config.knowledgeRoot, 'personal-skill.md'), 'not ours\n', 'utf8')
    const result = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(result.ok, true, 'pull on a pre-existing root failed: ' + result.error + ' code=' + result.errorCode)
    const names = (await readdir(h.config.knowledgeRoot)).sort()
    assert.deepEqual(names, ['ch-alpha', 'ch-beta', 'personal-skill.md'], 'unexpected contents: ' + names.join(','))
    assert.equal(await readFile(join(h.config.knowledgeRoot, 'personal-skill.md'), 'utf8'), 'not ours\n', 'a personal skill was modified')
    return { names }
  })

  await suite.check('B1-execute-repeat', 'two consecutive tool-level pulls both succeed; the second is not blocked by a leftover lock', async () => {
    const h = await harness('b1-repeat', baseFiles())
    const first = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(first.ok, true, 'first pull failed: ' + first.error)
    const lockAfterFirst = lockPathFor(h.config.knowledgeRoot)
    assert.equal(exists(lockAfterFirst), false, 'the lock survived the first pull: ' + lockAfterFirst)
    const second = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(second.ok, true, 'second pull failed: ' + second.error + ' code=' + second.errorCode)
    assert.equal(second.status, 'synced', 'the second pull was not synced: ' + second.status)
    assert.equal(exists(h.config.knowledgeRoot), true, 'the skill root vanished')
    return { first: first.status, second: second.status }
  })

  // ------------------------------------------------------------------- B2
  await suite.check('B2-conflict', 'dry_run + discard_backup / record_baseline is refused as dry_run_conflict, nothing changes', async () => {
    const h = await harness('b2-conflict', baseFiles())
    const pulled = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(pulled.ok, true, 'setup pull failed: ' + pulled.error)

    for (const args of [{ dry_run: true, discard_backup: true }, { dry_run: true, record_baseline: true }]) {
      const before = await userState(h)
      const result = JSON.parse(await h.tools.knowledge_pull.execute(args))
      assert.equal(result.ok, false, 'a conflicting dry run reported ok for ' + JSON.stringify(args))
      assert.equal(result.errorCode, 'dry_run_conflict', 'expected dry_run_conflict, got ' + result.errorCode)
      assert.ok(userStateEqual(before, await userState(h)),
        'a refused dry run changed something for ' + JSON.stringify(args) + ': ' + describeDiff(before, await userState(h)).join(', '))
    }
    return { code: 'dry_run_conflict' }
  })

  await suite.check('B2-dry-readonly', 'dry_run (alone, and with overwrite_with_backup / keep-local) writes and deletes nothing', async () => {
    const h = await harness('b2-readonly', baseFiles())
    assert.equal(JSON.parse(await h.tools.knowledge_pull.execute({})).ok, true)

    // Introduce drift so overwrite/keep-local have something to act on.
    const drifted = join(h.config.knowledgeRoot, 'ch-alpha', 'notes.md')
    await writeFile(drifted, 'user notes\n', 'utf8')

    const variants = [
      { label: 'plain dry run', args: { dry_run: true } },
      { label: 'dry_run + overwrite_with_backup', args: { dry_run: true, overwrite_with_backup: true } },
      { label: 'dry_run + keep-local', args: { dry_run: true, overwrite_with_backup: false } },
    ]
    const measured = []
    for (const variant of variants) {
      const before = await userState(h)
      const result = JSON.parse(await h.tools.knowledge_pull.execute(variant.args))
      const after = await userState(h)
      assert.ok(userStateEqual(before, after),
        variant.label + ' changed the tree; first differences: ' + describeDiff(before, after).join(', '))
      measured.push({ label: variant.label, ok: result.ok, status: result.status, code: result.errorCode })
    }
    // The plan is still reported for the backup case, and no copy was made.
    const planned = JSON.parse(await h.tools.knowledge_pull.execute({ dry_run: true, overwrite_with_backup: true }))
    assert.ok(Array.isArray(planned.wouldBackup) && planned.wouldBackup.length === 1,
      'dry_run + overwrite_with_backup did not report the planned backup: ' + JSON.stringify(planned.wouldBackup))
    assert.equal(exists(join(h.area, 'backups')), false, 'a dry run created the backups directory')
    return { measured, wouldBackup: planned.wouldBackup.map((b) => b.name) }
  })

  await suite.check('B2-keep-local-preview', 'a keep-local dry run previews partial/ok:false + baseline_kept_local, matching the real run', async () => {
    const h = await harness('b2-keeplocal', baseFiles())
    assert.equal(JSON.parse(await h.tools.knowledge_pull.execute({})).ok, true)
    await writeFile(join(h.config.knowledgeRoot, 'ch-alpha', 'notes.md'), 'user notes\n', 'utf8')
    // `keep-local` is not exposed as a tool argument (only overwrite_with_backup is, and
    // keep-local is strictly the *safe* side of it), so the preview is taken by calling
    // the same function the tool calls, with the same paths the tool would use.
    const real = await import('../src/sync.js')
    const previewKeep = await real.pullKnowledge({
      repoUrl: 'file:///' + h.remote.bare.replace(/\\/g, '/'),
      branch: 'master',
      targetRoot: h.config.knowledgeRoot,
      sources: [SOURCE],
      cacheDir: h.config.cacheDir,
      manifestPath: join(h.config.cacheDir, '..', 'sync-manifest.json'),
      runDir: join(h.config.cacheDir, '..', 'sync-runs'),
      onBaselineChange: 'keep-local',
      dryRun: true,
    })
    assert.equal(previewKeep.ok, false, 'a keep-local dry run reported ok:true')
    assert.equal(previewKeep.status, 'partial', 'expected partial, got ' + previewKeep.status)
    assert.equal(previewKeep.errorCode, 'baseline_kept_local', 'expected baseline_kept_local, got ' + previewKeep.errorCode)
    return { previewOk: previewKeep.ok, status: previewKeep.status, code: previewKeep.errorCode }
  })

  // ------------------------------------------------------------------- B3
  await suite.check('B3-quarantine-verdict', 'this run\'s quarantine makes flush not-ok with duplicate_target in problems', async () => {
    const h = await harness('b3', baseFiles())
    const staging = h.config.stagingRoot
    const fixed = new Date('2026-03-04T05:06:07.000Z')
    const { stageEntry } = await import('../src/stage.js')
    const body = strongDocument('冲突正文 B3')
    const a = await stageEntry({ stagingRoot: staging, topic: 'b3 conflict', content: body, now: fixed })
    const b = await stageEntry({ stagingRoot: staging, topic: 'b3__conflict', content: body, now: fixed })
    assert.equal(a.staged && b.staged, true)

    const result = JSON.parse(await h.tools.knowledge_flush.execute({}))
    assert.equal(result.quarantined.length, 1, 'expected one quarantined group')
    assert.equal(result.uploaded.length, 0, 'something was uploaded')
    assert.equal(result.ok, false, 'flush reported ok:true while a group was quarantined')
    assert.ok(['partial', 'error'].includes(result.status), 'unexpected status ' + result.status)
    const problem = result.problems.find((p) => p.code === 'duplicate_target')
    assert.ok(problem, 'duplicate_target is missing from problems: ' + JSON.stringify(result.problems))
    assert.ok(result.outstanding > 0, 'outstanding was not incremented for the quarantined group')
    // History is reported separately from this run's quarantine.
    assert.ok(Array.isArray(result.previousQuarantine), 'history is not reported')
    const reportText = await readFile(join(staging, 'REPORT.md'), 'utf8')
    assert.ok(reportText.includes(result.quarantined[0].targetPath), 'REPORT.md does not name the quarantined target')
    return { status: result.status, outstanding: result.outstanding, code: problem.code }
  })

  // ------------------------------------------------------------------- B4
  await suite.check('B4a-deleted-dir', 'deleting a managed directory makes the default pull refuse with baseline_changed', async () => {
    const h = await harness('b4a', baseFiles())
    assert.equal(JSON.parse(await h.tools.knowledge_pull.execute({})).ok, true)
    await rm(join(h.config.knowledgeRoot, 'ch-alpha'), { recursive: true, force: true })
    const before = await userState(h)
    const result = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(result.ok, false, 'a pull silently reinstalled a directory the user deleted')
    assert.equal(result.errorCode, 'baseline_changed', 'expected baseline_changed, got ' + result.errorCode)
    assert.ok(result.drifted.some((d) => d.name === 'ch-alpha' && /missing/.test(d.differences.join(' '))),
      'the missing directory was not reported as drift: ' + JSON.stringify(result.drifted))
    assert.equal(exists(join(h.config.knowledgeRoot, 'ch-alpha')), false, 'the directory was reinstalled anyway')
    assert.ok(userStateEqual(before, await userState(h)), 'a refused pull changed something: ' + describeDiff(before, await userState(h)).join(', '))
    return { code: result.errorCode }
  })

  await suite.check('B4b-keep-local-removal', 'upstream deletion + keep-local: removed excludes the kept entry and the manifest keeps it', async () => {
    const h = await harness('b4b', baseFiles())
    assert.equal(JSON.parse(await h.tools.knowledge_pull.execute({})).ok, true)
    // Upstream deletes beta; locally beta is also edited, so keep-local must keep it.
    await git(h.remote.work, ['rm', '--quiet', SOURCE + '/beta.md'])
    await git(h.remote.work, ['commit', '--quiet', '-m', 'drop beta'])
    await git(h.remote.work, ['push', '--quiet', h.remote.bare, 'master'])
    const driftFile = join(h.config.knowledgeRoot, 'ch-beta', 'notes.md')
    await writeFile(driftFile, 'local notes on beta\n', 'utf8')

    const manifestPath = join(h.config.cacheDir, '..', 'sync-manifest.json')
    const { pullKnowledge } = await import('../src/sync.js')
    const report = await pullKnowledge({
      repoUrl: 'file:///' + h.remote.bare.replace(/\\/g, '/'),
      branch: 'master',
      targetRoot: h.config.knowledgeRoot,
      sources: [SOURCE],
      cacheDir: h.config.cacheDir,
      manifestPath,
      runDir: join(h.config.cacheDir, '..', 'sync-runs'),
      onBaselineChange: 'keep-local',
    })
    assert.equal(report.ok, false, 'keep-local should not report ok')
    assert.equal(report.status, 'partial')
    assert.equal(report.errorCode, 'baseline_kept_local')
    assert.ok(!report.removed.includes('ch-beta'), 'a kept-local directory was reported as removed: ' + report.removed.join(','))
    assert.equal(exists(driftFile), true, 'the kept-local directory was removed')
    const manifest = await jsonOf(manifestPath)
    const names = manifest.entries.map((e) => e.name)
    assert.ok(names.includes('ch-beta'), 'the kept-local entry was dropped from the manifest: ' + names.join(','))
    assert.ok(Array.isArray(manifest.entries.find((e) => e.name === 'ch-beta').tree), 'the kept entry lost its tree')
    return { removed: report.removed, manifestNames: names }
  })

  // ------------------------------------------------------------------- B5
  await suite.check('B5-file-after-others', 'a plain FILE at a wanted name, sorted after other entries, still causes zero writes', async () => {
    const h = await harness('b5-file', baseFiles())
    await mkdir(h.config.knowledgeRoot, { recursive: true })
    // 'ch-beta' sorts after 'ch-alpha', so a per-name check would write alpha first.
    await writeFile(join(h.config.knowledgeRoot, 'ch-beta'), 'a plain file, not a directory\n', 'utf8')
    const before = await userState(h)
    const result = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(result.ok, false, 'the pull wrote around a plain file')
    assert.ok(['unmanaged_target', 'unsupported_target_kind'].includes(result.errorCode),
      'expected an unmanaged/unsupported refusal, got ' + result.errorCode)
    assert.equal(exists(join(h.config.knowledgeRoot, 'ch-alpha')), false,
      'a later-listed entry was written before the defect was detected')
    assert.equal(await readFile(join(h.config.knowledgeRoot, 'ch-beta'), 'utf8'), 'a plain file, not a directory\n',
      'the plain file was overwritten')
    assert.ok(userStateEqual(before, await userState(h)), 'a refused pull changed something: ' + describeDiff(before, await userState(h)).join(', '))
    return { code: result.errorCode }
  })

  await suite.check('B5-symlink-outside', 'a symlink at a wanted name is refused and its outside target is never written', async () => {
    const h = await harness('b5-link', baseFiles())
    await mkdir(h.config.knowledgeRoot, { recursive: true })
    const outside = join(h.area, 'outside-dir')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'important.txt'), 'must not change\n', 'utf8')
    const linkPath = join(h.config.knowledgeRoot, 'ch-alpha')
    try {
      await symlink(outside, linkPath, 'dir')
    } catch (error) {
      return { skipped: 'directory symlink creation is not permitted on this machine: ' + String(error.code || error.message) }
    }
    const outsideBefore = await snapshot(outside)
    const result = JSON.parse(await h.tools.knowledge_pull.execute({}))
    assert.equal(result.ok, false, 'a pull followed a symlink')
    assert.ok(['unmanaged_target', 'unsupported_target_kind'].includes(result.errorCode),
      'expected a refusal, got ' + result.errorCode)
    assert.ok(sameSnapshot(outsideBefore, await snapshot(outside)),
      'the symlink target was written through: ' + (await listFiles(outside)).join(','))
    assert.equal(await readFile(join(outside, 'important.txt'), 'utf8'), 'must not change\n')
    return { code: result.errorCode, outside: await listFiles(outside) }
  })

  // ------------------------------------------------------------------- B8
  await suite.check('B8-replace-incomplete-side-effects', 'a mid-write failure reports movedAside / writtenSoFar / attempted / manifestWritten', async () => {
    const h = await harness('b8', baseFiles())
    assert.equal(JSON.parse(await h.tools.knowledge_pull.execute({})).ok, true)
    // Refresh the remote so there is something new to write, then fail on the 2nd write.
    let seen = 0
    setFaultInjector((point) => {
      if (point !== 'install-staged') return null
      seen += 1
      return seen >= 2 ? 'simulated write failure' : null
    })
    let result
    try {
      // Drive through the tool so the lock and the report wrapper are exercised too.
      result = JSON.parse(await h.tools.knowledge_pull.execute({}))
    } finally {
      setFaultInjector(null)
    }
    assert.equal(result.ok, false)
    assert.equal(result.errorCode, 'replace_incomplete', 'expected replace_incomplete, got ' + result.errorCode)
    assert.ok(Array.isArray(result.movedAside) && result.movedAside.length > 0,
      'movedAside is empty although directories were moved: ' + JSON.stringify(result.movedAside))
    assert.ok(Array.isArray(result.writtenSoFar), 'writtenSoFar is missing')
    assert.ok(Array.isArray(result.attempted), 'attempted is missing')
    assert.equal(result.manifestWritten, false, 'manifestWritten should be false here')
    assert.deepEqual(result.removed, [], 'removed should stay empty: nothing was removed, it was moved aside')
    // Every directory in the backup is accounted for in movedAside.
    const inBackup = (await readdir(result.backupDir)).sort()
    assert.deepEqual([...result.movedAside].sort(), inBackup, 'movedAside does not match the backup contents')
    // The failing install is the second one, so exactly one entry was installed and the
    // remaining one was never reached. Both facts are reported, not guessed at.
    assert.equal(result.writtenSoFar.length, 1, 'writtenSoFar should hold the one entry installed before the failure')
    assert.deepEqual(result.writtenSoFar, ['ch-alpha'], 'unexpected writtenSoFar: ' + JSON.stringify(result.writtenSoFar))
    return {
      movedAside: result.movedAside,
      writtenSoFar: result.writtenSoFar,
      attempted: result.attempted,
      manifestWritten: result.manifestWritten,
    }
  })
} finally {
  setFaultInjector(null)
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
