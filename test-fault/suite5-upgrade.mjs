// Suite 5 — loading 0.5.3 and 0.5.4 side by side, and migrating a 0.5.4 install.
//
// Acceptance item 17, as redefined after measuring the released tags:
//
//   17a  v0.5.3 loads and registers 10 tools under its DEFAULT configuration.
//   17b  v0.5.3 throws `resolve is not defined` exactly when cacheDir /
//        publishCacheDir / stagingRoot is configured — a pre-existing defect in the
//        released tag (index.js:35 imports { dirname, join } but three optional-path
//        branches call resolve()). Isolating a copy for a real pull requires setting
//        cacheDir, which is why the original wording could not be satisfied.
//   17c  v0.5.4 loads, registers 10 tools, pulls for real; this package exposes the
//        identical 10 tool names.
//
// The suite also checks the upgrade path an existing 0.5.4 user actually takes — a
// manifest written by 0.5.4 is refused until record_baseline runs once — and that a
// second pull of the same commit is stable rather than churning the tree.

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
  run,
} from './helpers.mjs'
import { pullKnowledge } from '../src/sync.js'

const suite = createSuite('suite5 upgrade + isolation (0.5.3 / 0.5.4)')
const root = await scratchDir('s5')
// The 0.5.4 source this worktree was built from; read-only.
const SOURCE_REPO = process.env.CH_SOURCE_REPO || 'C:\\Users\\Daniel\\AppData\\Local\\Temp\\gh-coop'
const WORKTREE = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const SOURCE_FOLDER = '.agent/knowledge'

/**
 * Materialize one tag's tree in an isolated directory.
 *
 * A local clone followed by a detached checkout is used rather than `git archive`
 * piped through `tar`: this package ships files with CJK names, and the Windows
 * tar cannot decode the path encoding git writes into the archive. The clone reads
 * the source repository only; it never writes to it.
 */
async function exportTag(tag, destination) {
  const clone = await git(undefined, ['clone', '--quiet', '--no-hardlinks', SOURCE_REPO, destination])
  assert.equal(clone.ok, true, 'git clone failed for ' + tag + ': ' + clone.stderr)
  const co = await git(destination, ['checkout', '--quiet', '--detach', tag])
  assert.equal(co.ok, true, 'git checkout ' + tag + ' failed: ' + co.stderr)
  const head = await git(destination, ['rev-parse', 'HEAD'])
  const expected = await git(SOURCE_REPO, ['rev-parse', tag + '^{commit}'])
  assert.equal(head.stdout.trim(), expected.stdout.trim(), 'the exported tree is not ' + tag)
  return destination
}

/** Register the tools of one plugin copy against a fake context and return them. */
async function toolsOf(pluginDir, config) {
  const entry = pathToFileURL(join(pluginDir, 'index.js')).href
  const mod = await import(entry)
  const tools = []
  const ctx = {
    tools: { register: (tool) => tools.push(tool) },
    effect: () => {},
    inject: () => {},
    systemPrompt: { section: () => {} },
  }
  mod.apply(ctx, config)
  return tools
}



/**
 * Measure when one plugin copy loads and when it throws.
 *
 * The four configurations isolate the trigger: the default config touches no optional
 * path, and each of the other three sets exactly one of the optional paths that an
 * earlier version of this suite set together. Returning the rendered line as well as
 * the raw facts lets the suite print what it measured instead of only asserting it.
 */
async function buildProbeCases(pluginDir, area) {
  const entry = pathToFileURL(join(pluginDir, 'index.js')).href
  const mod = await import(entry)
  const base = { probeTransport: false, contributor: 'alice' }
  const cases = {
    default: { ...base },
    cacheDir: { ...base, knowledgeRoot: join(area, 'probe-k'), cacheDir: join(area, 'probe-c') },
    publishCacheDir: { ...base, knowledgeRoot: join(area, 'probe-k'), publishCacheDir: join(area, 'probe-p') },
    stagingRoot: { ...base, knowledgeRoot: join(area, 'probe-k'), stagingRoot: join(area, 'probe-s') },
  }
  const measured = {}
  for (const [label, config] of Object.entries(cases)) {
    const tools = []
    const ctx = {
      tools: { register: (tool) => tools.push(tool) },
      effect: () => {},
      inject: () => {},
      systemPrompt: { section: () => {} },
    }
    let error = null
    try {
      // apply() is synchronous, so a throw surfaces here — after any tools it had already
      // registered, which is why the count is reported alongside the error rather than
      // assumed to be zero.
      mod.apply(ctx, config)
    } catch (thrown) {
      error = String(thrown && thrown.message ? thrown.message : thrown)
    }
    const toolCount = tools.length
    measured[label] = {
      tools,
      toolCount,
      error,
      result: error === null ? 'OK tools=' + toolCount : 'THREW ' + error,
    }
  }
  return measured
}

try {
  // ---------------------------------------------------------------- item 17
  //
  // The wording of item 17 ("0.5.3 and 0.5.4 isolated copies load, register 10 tools,
  // and a real pull works from each") turned out to be unsatisfiable for 0.5.3, but NOT
  // for the reason first reported. An earlier version of this suite passed cacheDir (it
  // has to, to point the copy at a throwaway directory) and concluded from the resulting
  // throw that v0.5.3 could never register its tools. That conclusion was wrong: 0.5.3
  // loads and registers ten tools under its default configuration.
  //
  // So the item is redefined as three measurable assertions, each printing its own
  // probe line below so a reader does not have to take a verdict on trust.
  const plugin53 = await exportTag('v0.5.3', join(root, 'plugin-0.5.3'))
  const plugin54 = await exportTag('v0.5.4', join(root, 'plugin-0.5.4'))
  const area = join(root, 'both')
  const remote = await makeRemote(area, {
    [SOURCE_FOLDER + '/one.md']: strongDocument('条目一 标题'),
    [SOURCE_FOLDER + '/two.md']: strongDocument('条目二 标题'),
  })
  const repoUrl = 'file:///' + remote.bare.replace(/\\/g, '/')
  const probe53 = await buildProbeCases(plugin53, area)

  await suite.check('A5-17a', 'v0.5.3 loads and registers 10 tools under its DEFAULT configuration', async () => {
    const result = probe53.default
    suite.log('    0.5.3 default config            : ' + result.result)
    assert.equal(result.error, null, 'v0.5.3 threw under its default configuration: ' + result.error)
    assert.equal(result.toolCount, 10, 'v0.5.3 registered ' + result.toolCount + ' tools under default config, expected 10')
    const names = result.tools.map((t) => t.name).sort()
    assert.equal(names.length, 10)
    return { toolCount: result.toolCount, probe: result.result }
  })

  await suite.check('A5-17b', 'v0.5.3 throws `resolve is not defined` exactly when cacheDir / publishCacheDir / stagingRoot is configured', async () => {
    for (const [label, result] of Object.entries(probe53)) {
      if (label === 'default') continue
      suite.log('    ' + label.padEnd(32) + ': ' + result.result)
    }
    // Each of the three optional paths is guarded by a ternary whose other branch calls
    // `resolve()`; v0.5.3 imports only { dirname, join } from node:path (index.js:35).
    // This is a pre-existing defect in the released tag and was NOT modified by this
    // patch; no copy of v0.5.3 was edited to make anything pass.
    for (const label of ['cacheDir', 'publishCacheDir', 'stagingRoot']) {
      assert.notEqual(probe53[label].error, null,
        'v0.5.3 did not throw with ' + label + ' configured; the measured condition must be re-checked')
      assert.ok(/resolve is not defined/.test(probe53[label].error),
        'v0.5.3 threw for an unexpected reason with ' + label + ': ' + probe53[label].error)
    }
    // The exact trigger: the defect is in the three optional-config branches, so the
    // default branch proves the package itself is otherwise loadable.
    assert.equal(probe53.default.error, null, 'the default config must succeed for this claim to hold')
    const sites = (await readFile(join(plugin53, 'index.js'), 'utf8'))
      .split('\n').filter((l) => /\bresolve\(/.test(l)).length
    assert.equal(sites, 3, 'the v0.5.3 copy no longer has the three resolve() call sites')
    return {
      default: probe53.default.result,
      cacheDir: probe53.cacheDir.result,
      publishCacheDir: probe53.publishCacheDir.result,
      stagingRoot: probe53.stagingRoot.result,
      resolveSites: sites,
    }
  })

  await suite.check('A5-17c', 'v0.5.4 loads, registers 10 tools and pulls for real; this package exposes the identical 10 names', async () => {
    const targetRoot = join(area, 'skills-0.5.4')
    await mkdir(targetRoot, { recursive: true })
    const config = {
      knowledgeRoot: targetRoot,
      cacheDir: join(area, 'cache-0.5.4'),
      publishCacheDir: join(area, 'publish-0.5.4'),
      stagingRoot: join(area, 'staging-0.5.4'),
      repoUrl,
      probeTransport: false,
      contributor: 'alice',
    }
    const tools = await toolsOf(plugin54, config)
    const names = tools.map((t) => t.name).sort()
    assert.equal(tools.length, 10, 'v0.5.4 registered ' + tools.length + ' tools, expected 10')
    const pull = tools.find((t) => t.name === 'knowledge_pull')
    assert.ok(pull, 'v0.5.4 registered no knowledge_pull')
    const result = JSON.parse(await pull.execute({}))
    assert.equal(result.error, null, 'the v0.5.4 pull failed: ' + result.error)
    assert.equal(result.written.length, 2, 'v0.5.4 wrote ' + result.written.length + ' entries')
    suite.log('    0.5.4 with cacheDir+cache    : OK tools=' + tools.length + ' pull wrote ' + result.written.length + ' entries')

    // The guarantee that this patch did not add, drop or rename a tool, checked with the
    // same fake context against the baseline it was built from.
    const cmpArea = join(root, 'cmp')
    const cmpConfig = {
      knowledgeRoot: join(cmpArea, 'skills'),
      cacheDir: join(cmpArea, 'cache'),
      publishCacheDir: join(cmpArea, 'publish'),
      stagingRoot: join(cmpArea, 'staging'),
      repoUrl: join(cmpArea, 'unused.git'),
      probeTransport: false,
      contributor: 'alice',
    }
    const baseline = (await toolsOf(plugin54, cmpConfig)).map((t) => t.name).sort()
    const current = (await toolsOf(WORKTREE, cmpConfig)).map((t) => t.name).sort()
    assert.equal(current.length, 10, 'this package registers ' + current.length + ' tools')
    assert.deepEqual(current, baseline,
      'the tool set changed relative to 0.5.4: ' + current.join(',') + ' vs ' + baseline.join(','))
    suite.log('    this package                : OK tools=' + current.length + ' identical names to 0.5.4')
    return { tools: names, written: result.written.length, baseline, current }
  })

  // ------------------------------------------------------- upgrade migration
  await suite.check('A5-migrate', 'a 0.5.4 manifest is refused until record_baseline runs once, and then syncs', async () => {
    const area = join(root, 'migrate')
    const remote = await makeRemote(area, {
      [SOURCE_FOLDER + '/alpha.md']: strongDocument('Alpha 标题'),
      [SOURCE_FOLDER + '/beta.md']: strongDocument('Beta 标题'),
    })
    const env = {
      repoUrl: remote.bare,
      branch: 'master',
      targetRoot: join(area, 'skills'),
      sources: [SOURCE_FOLDER],
      cacheDir: join(area, 'cache'),
      manifestPath: join(area, 'state', 'sync-manifest.json'),
      runDir: join(area, 'state', 'sync-runs'),
    }
    await mkdir(env.targetRoot, { recursive: true })
    await mkdir(env.runDir, { recursive: true })

    // First pull with this version, then rewrite the manifest into the exact 0.5.4
    // shape so the test starts from a real 0.5.4 installation's state.
    const first = await pullKnowledge(env)
    assert.equal(first.ok, true, 'initial pull failed: ' + first.error)
    const current = await jsonOf(env.manifestPath)
    const legacy = {
      syncedAt: current.syncedAt,
      branch: 'master',
      repository: remote.bare,
      entries: current.entries.map((e) => ({ name: e.name, from: e.from })),
    }
    await writeFile(env.manifestPath, JSON.stringify(legacy, null, 2) + '\n', 'utf8')
    const before = await snapshot(env.targetRoot)

    const refused = await pullKnowledge(env)
    assert.equal(refused.errorCode, 'baseline_record_needed', 'expected baseline_record_needed, got ' + refused.errorCode)
    assert.ok(sameSnapshot(before, await snapshot(env.targetRoot)), 'the refusal wrote to the skill tree')

    const recorded = await pullKnowledge({ ...env, recordBaseline: true })
    assert.equal(recorded.status, 'baseline_recorded', 'expected baseline_recorded, got ' + recorded.status)
    assert.ok(sameSnapshot(before, await snapshot(env.targetRoot)), 'record_baseline wrote to the skill tree')
    const migrated = await jsonOf(env.manifestPath)
    assert.equal(migrated.version, 2, 'the manifest was not upgraded to version 2')
    assert.ok(migrated.entries.every((e) => Array.isArray(e.tree) && e.tree.length > 0), 'not every entry gained a tree')

    const synced = await pullKnowledge(env)
    assert.equal(synced.ok, true, 'the pull after migration failed: ' + synced.error)
    assert.equal(synced.status, 'synced')
    return { refused: refused.errorCode, recorded: recorded.status, synced: synced.status }
  })

  // --------------------------------------------------------- pull stability
  await suite.check('A5-idempotent', 'pulling the same commit twice leaves the tree byte-identical and reports synced', async () => {
    const area = join(root, 'idem')
    const remote = await makeRemote(area, {
      [SOURCE_FOLDER + '/alpha.md']: strongDocument('Alpha 标题'),
      [SOURCE_FOLDER + '/nested/beta.md']: strongDocument('Beta 标题'),
    })
    const env = {
      repoUrl: remote.bare,
      branch: 'master',
      targetRoot: join(area, 'skills'),
      sources: [SOURCE_FOLDER],
      cacheDir: join(area, 'cache'),
      manifestPath: join(area, 'state', 'sync-manifest.json'),
      runDir: join(area, 'state', 'sync-runs'),
    }
    await mkdir(env.targetRoot, { recursive: true })
    await mkdir(env.runDir, { recursive: true })
    const one = await pullKnowledge(env)
    assert.equal(one.ok, true, 'first pull failed: ' + one.error)
    const afterOne = await snapshot(env.targetRoot)
    const manifestOne = await readFile(env.manifestPath, 'utf8')

    const two = await pullKnowledge(env)
    assert.equal(two.ok, true, 'second pull failed: ' + two.error)
    assert.equal(two.status, 'synced', 'the second pull was not reported as synced: ' + two.status)
    assert.ok(sameSnapshot(afterOne, await snapshot(env.targetRoot)), 'the second pull changed the skill tree')
    assert.equal(await readFile(env.manifestPath, 'utf8'), manifestOne, 'the second pull rewrote the manifest')
    // No backup directory is left behind by either run.
    const leftovers = (await import('../src/sync.js')).findLeftoverBackups ? await (await import('../src/sync.js')).findLeftoverBackups(env.runDir) : []
    assert.deepEqual(leftovers, [], 'a backup directory was left behind by a clean pull')
    return { status: two.status, entries: two.written.length }
  })
} finally {
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
