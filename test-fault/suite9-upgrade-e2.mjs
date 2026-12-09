// Suite 9 — E2: the CURRENT V4 upgrades a REAL v0.5.4 installation, end to end.
//
// The earlier item 17c pulled with a pristine v0.5.4 copy and only checked that this
// package registers the same tool names; `A5-migrate` started from V4's own manifest and
// then hand-edited it into the 0.5.4 shape. Neither actually showed a user upgrading.
//
// This suite does what a user does:
//
//   1. run the real v0.5.4 code to produce its artifacts — a skills tree and the 0.5.4
//      `sync-manifest.json` with `{name, from}` entries and no trees / no root key;
//   2. point the CURRENT V4 at those exact files and pull through
//      knowledge_pull.execute();
//   3. assert it stops with baseline_record_needed;
//   4. run record_baseline=true through execute();
//   5. pull again through execute() and assert the final tree and manifest;
//   6. pull a third time and assert it is stable.
//
// No file is hand-edited at any point.

import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  snapshot,
  sameSnapshot,
  strongDocument,
  jsonOf,
  git,
} from './helpers.mjs'
import { apply } from '../index.js'

const suite = createSuite('suite9 E2: a real v0.5.4 install upgrades through the V4 tool')
const root = await scratchDir('s9')
const SOURCE_FOLDER = '.agent/knowledge'
const SOURCE_REPO = process.env.CH_SOURCE_REPO || 'C:\\Users\\Daniel\\AppData\\Local\\Temp\\gh-coop'

/** Materialize one tag into an isolated directory (clone + detached checkout). */
async function exportTag(tag, destination) {
  const clone = await git(undefined, ['clone', '--quiet', '--no-hardlinks', SOURCE_REPO, destination])
  assert.equal(clone.ok, true, 'git clone failed for ' + tag + ': ' + clone.stderr)
  const co = await git(destination, ['checkout', '--quiet', '--detach', tag])
  assert.equal(co.ok, true, 'git checkout ' + tag + ' failed: ' + co.stderr)
  return destination
}

/** Register one plugin copy against a fake host context. */
async function toolsOf(pluginDir, config) {
  const mod = await import(pathToFileURL(join(pluginDir, 'index.js')).href)
  const tools = []
  mod.apply({ tools: { register: (t) => tools.push(t) }, effect: () => {}, inject: () => {}, systemPrompt: { section: () => {} } }, config)
  const byName = {}
  for (const tool of tools) byName[tool.name] = tool
  return byName
}

try {
  const plugin54 = await exportTag('v0.5.4', join(root, 'plugin-0.5.4'))
  const area = join(root, 'upgrade')
  const remote = await makeRemote(area, {
    [SOURCE_FOLDER + '/alpha.md']: strongDocument('Alpha 升级标题'),
    [SOURCE_FOLDER + '/beta.md']: strongDocument('Beta 升级标题'),
    [SOURCE_FOLDER + '/nested/gamma.md']: strongDocument('Gamma 升级标题'),
  })

  const skillRoot = join(area, 'skills')
  const v4Cache = join(area, 'v4-cache')
  const v54Cache = join(area, 'v54-cache')
  await mkdir(skillRoot, { recursive: true })

  // ---------------------------------------------------------------- step 1
  // Produce the REAL 0.5.4 artifacts. Note 0.5.4 keeps its manifest beside its cacheDir.
  const legacyConfig = {
    knowledgeRoot: skillRoot,
    cacheDir: v54Cache,
    // file:// so the transport is treated as explicit and passed through, as in suite5.
    repoUrl: 'file:///' + remote.bare.replace(/\\/g, '/'),
    probeTransport: false,
    contributor: 'alice',
  }
  const legacyTools = await toolsOf(plugin54, legacyConfig)
  const legacyPull = JSON.parse(await legacyTools.knowledge_pull.execute({}))
  assert.equal(legacyPull.error, null, 'the real 0.5.4 pull failed: ' + legacyPull.error)
  const legacyManifestPath = join(area, 'sync-manifest.json')
  const legacyManifest = await jsonOf(legacyManifestPath)
  assert.ok(legacyManifest, 'the 0.5.4 pull did not write a manifest at ' + legacyManifestPath)
  // The shape really is the old one: {name, from} and nothing else.
  for (const entry of legacyManifest.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['from', 'name'],
      'the 0.5.4 manifest is not in the old shape: ' + JSON.stringify(entry))
    assert.equal(entry.tree, undefined, 'a 0.5.4 manifest entry already carries a tree')
  }
  assert.equal(legacyManifest.targetRootKey, undefined, 'the 0.5.4 manifest already has a root key')
  const installedNames = (await import('node:fs/promises')).readdir
    ? await (await import('node:fs/promises')).readdir(skillRoot)
    : []
  const treeBeforeUpgrade = await snapshot(skillRoot)
  suite.log('    [0.5.4 produced] entries=' + legacyManifest.entries.map((e) => e.name).join(',') +
    '  skills on disk=' + installedNames.sort().join(','))

  // ---------------------------------------------------------------- step 2
  // The CURRENT V4 pointed at the same skills tree and the same manifest location.
  const v4Config = {
    knowledgeRoot: skillRoot,
    cacheDir: v4Cache,
    publishCacheDir: join(area, 'v4-publish'),
    stagingRoot: join(area, 'v4-staging'),
    repoUrl: 'file:///' + remote.bare.replace(/\\/g, '/'),
    probeTransport: false,
    contributor: 'alice',
  }
  await mkdir(v4Config.stagingRoot, { recursive: true })
  const v4Tools = await toolsOf(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), v4Config)

  // V4's manifest location is derived from its own cacheDir, so the 0.5.4 manifest has to
  // be where V4 looks for it — that is what upgrading in place means.
  const v4ManifestPath = join(area, 'sync-manifest.json')
  assert.equal(v4ManifestPath, legacyManifestPath, 'the manifest paths differ; the upgrade premise is wrong')

  await suite.check('E2-1-baseline-needed', 'the V4 tool refuses with baseline_record_needed and changes nothing', async () => {
    const manifestBefore = await readFile(v4ManifestPath, 'utf8')
    const result = JSON.parse(await v4Tools.knowledge_pull.execute({}))
    assert.equal(result.ok, false, 'V4 accepted a 0.5.4 manifest without a baseline')
    assert.equal(result.errorCode, 'baseline_record_needed', 'expected baseline_record_needed, got ' + result.errorCode)
    assert.ok(Array.isArray(result.affected) && result.affected.length === legacyManifest.entries.length,
      'the affected entries were not listed: ' + JSON.stringify(result.affected))
    assert.ok(sameSnapshot(treeBeforeUpgrade, await snapshot(skillRoot)), 'the refusal changed the skills tree')
    assert.equal(await readFile(v4ManifestPath, 'utf8'), manifestBefore, 'the refusal rewrote the manifest')
    return { code: result.errorCode, affected: result.affected }
  })

  await suite.check('E2-2-record-baseline', 'record_baseline=true records trees + root key without touching a skill byte', async () => {
    const result = JSON.parse(await v4Tools.knowledge_pull.execute({ record_baseline: true }))
    assert.equal(result.ok, true, 'record_baseline failed: ' + result.error)
    assert.equal(result.status, 'baseline_recorded', 'expected baseline_recorded, got ' + result.status)
    assert.ok(sameSnapshot(treeBeforeUpgrade, await snapshot(skillRoot)), 'record_baseline changed skill bytes')
    const migrated = await jsonOf(v4ManifestPath)
    for (const entry of migrated.entries) {
      assert.ok(Array.isArray(entry.tree) && entry.tree.length > 0, 'entry gained no tree: ' + entry.name)
    }
    assert.equal(typeof migrated.targetRootKey, 'string', 'no targetRootKey was recorded')
    assert.equal(migrated.version, 2, 'the manifest was not upgraded to version 2')
    return { status: result.status, entries: migrated.entries.map((e) => e.name) }
  })

  await suite.check('E2-3-pull-after-migration', 'the following pull through the tool succeeds and the manifest matches the disk', async () => {
    const result = JSON.parse(await v4Tools.knowledge_pull.execute({}))
    assert.equal(result.ok, true, 'the post-migration pull failed: ' + result.error + ' code=' + result.errorCode)
    assert.equal(result.status, 'synced', 'expected synced, got ' + result.status)
    const manifest = await jsonOf(v4ManifestPath)
    const { treeManifest, treeManifestsEqual } = await import('../src/hashing.js')
    const disk = await (await import('node:fs/promises')).readdir(skillRoot)
    assert.deepEqual(disk.sort(), manifest.entries.map((e) => e.name).sort(),
      'the manifest and the skills on disk disagree: ' + disk.join(',') + ' vs ' + manifest.entries.map((e) => e.name).join(','))
    for (const entry of manifest.entries) {
      const live = await treeManifest(join(skillRoot, entry.name))
      assert.equal(live.ok, true)
      assert.equal(treeManifestsEqual(entry.tree, live.entries), true,
        'the recorded tree for ' + entry.name + ' does not match the disk')
    }
    return { status: result.status, names: manifest.entries.map((e) => e.name) }
  })

  await suite.check('E2-4-stable', 'a third pull through the tool is byte-identical and still synced', async () => {
    const before = await snapshot(skillRoot)
    const manifestBefore = await readFile(v4ManifestPath, 'utf8')
    const result = JSON.parse(await v4Tools.knowledge_pull.execute({}))
    assert.equal(result.ok, true, 'the repeat pull failed: ' + result.error)
    assert.equal(result.status, 'synced')
    assert.ok(sameSnapshot(before, await snapshot(skillRoot)), 'the repeat pull changed the skills tree')
    assert.equal(await readFile(v4ManifestPath, 'utf8'), manifestBefore, 'the repeat pull rewrote the manifest')
    return { status: result.status }
  })

  await suite.check('E2-5-edit-aware', 'after the upgrade, a local edit is caught by the recorded baseline (the migration is real)', async () => {
    const victim = (await jsonOf(v4ManifestPath)).entries[0].name
    await writeFile(join(skillRoot, victim, 'local-note.md'), 'a local edit after upgrading\n', 'utf8')
    const result = JSON.parse(await v4Tools.knowledge_pull.execute({}))
    assert.equal(result.ok, false, 'a post-migration local edit was not detected')
    assert.equal(result.errorCode, 'baseline_changed', 'expected baseline_changed, got ' + result.errorCode)
    assert.ok(result.drifted.some((d) => d.name === victim), 'the edited entry was not named')
    return { code: result.errorCode, victim }
  })
} finally {
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
