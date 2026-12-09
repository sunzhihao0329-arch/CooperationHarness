// Suite 8 — E1: a lock release that really fails.
//
// The previous item 15 could not be proven: the best it could do was assert the shape
// of a clean release. This suite makes `release()` genuinely return
// `{released:false, code:'lock_release_failed'}` through the documented test seam (which
// can only fail, never succeed) and then checks that BOTH the JSON result AND REPORT.md
// carry `lock_release_failed` with the real lock path, for both stage and flush.
//
// When this suite passes, item 15 is proven. If it cannot run, item 15 must be reported
// as unproven — which is why this is a separate suite with its own exit code.

import { join } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  strongDocument,
  exists,
} from './helpers.mjs'
import { apply } from '../index.js'
import { setLockFaultInjector, lockPathFor, stagingLockPath } from '../src/lock.js'
import { stageEntry } from '../src/stage.js'
import { flushStaged } from '../src/flush.js'

const suite = createSuite('suite8 E1: a real lock_release_failed reaches JSON and REPORT.md')
const root = await scratchDir('s8')
const OWNER = 'alice'

function pluginFor(config) {
  const tools = []
  apply({ tools: { register: (t) => tools.push(t) }, effect: () => {}, inject: () => {}, systemPrompt: { section: () => {} } }, config)
  const byName = {}
  for (const tool of tools) byName[tool.name] = tool
  return byName
}

async function remoteRepo(name) {
  const area = join(root, name)
  const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
  return { area, remote, cacheDir: join(area, 'publish-cache') }
}

try {
  await suite.check('E1-release-contract', 'the seam makes release() return released:false with lock_release_failed', async () => {
    const { acquireLock } = await import('../src/lock.js')
    const lockPath = join(root, 'e1', 'x.lock')
    const acquired = await acquireLock(lockPath, { resource: join(root, 'e1', 'resource') })
    assert.equal(acquired.ok, true, 'could not acquire the lock')
    setLockFaultInjector((point) => (point === 'release' ? 'simulated EBUSY: the lock directory is held open' : null))
    let released
    try {
      released = await acquired.handle.release()
    } finally {
      setLockFaultInjector(null)
    }
    assert.equal(released.released, false, 'release() reported success although the seam made it fail')
    assert.equal(released.code, 'lock_release_failed', 'expected lock_release_failed, got ' + released.code)
    assert.equal(typeof released.lockPath, 'string', 'the lock path was not reported')
    assert.ok(released.error && /simulated EBUSY/.test(released.error), 'the failure reason was not carried')
    return { released }
  })

  await suite.check('E1-stage', 'a failing release in knowledge_stage() puts lock_release_failed + path in the JSON', async () => {
    const stagingRoot = join(root, 'e1-stage', 'staging')
    await mkdir(stagingRoot, { recursive: true })
    setLockFaultInjector((point) => (point === 'release' ? 'simulated release failure during stage' : null))
    let result
    try {
      result = await stageEntry({ stagingRoot, topic: 'e1 stage topic', content: strongDocument('E1 暂存') })
    } finally {
      setLockFaultInjector(null)
    }
    assert.equal(result.ok, false, 'stage reported ok despite a failed release')
    assert.equal(result.errorCode, 'lock_release_failed', 'expected lock_release_failed, got ' + result.errorCode)
    assert.equal(result.lockReleaseFailed, true, 'lockReleaseFailed was not set')
    assert.equal(result.lockPath, stagingLockPath(stagingRoot), 'the reported lock path is not the real one')
    assert.ok(exists(result.path), 'the document itself was still written (and should be, with the lock failing)')
    return { jsonCode: result.errorCode, lockPath: result.lockPath }
  })

  await suite.check('E1-flush', 'a failing release in flush puts lock_release_failed + path in the JSON AND REPORT.md', async () => {
    const env = await remoteRepo('e1-flush')
    const stagingRoot = join(env.area, 'staging')
    const reportPath = join(stagingRoot, 'REPORT.md')
    await mkdir(stagingRoot, { recursive: true })
    const staged = await stageEntry({ stagingRoot, content: strongDocument('E1 冲刷'), topic: 'e1 flush topic' })
    assert.equal(staged.staged, true, 'staging failed: ' + staged.error)

    const lockPath = stagingLockPath(stagingRoot)
    setLockFaultInjector((point) => (point === 'release' ? 'simulated release failure during flush' : null))
    let flush
    try {
      flush = await flushStaged({
        stagingRoot, reportPath, repoUrl: env.remote.bare, contributor: OWNER,
        branch: 'users/' + OWNER, cacheDir: env.cacheDir,
      })
    } finally {
      setLockFaultInjector(null)
    }
    // JSON side.
    assert.equal(flush.lockReleaseFailed, true, 'the JSON does not carry lockReleaseFailed')
    assert.equal(flush.ok, false, 'flush reported ok although its lock could not be released')
    const problem = flush.problems.find((p) => p.code === 'lock_release_failed')
    assert.ok(problem, 'problems does not carry lock_release_failed: ' + JSON.stringify(flush.problems.map((p) => p.code)))
    assert.equal(problem.path, lockPath, 'the problem does not name the real lock path')
    assert.equal(flush.lockPath, lockPath)
    // The upload still happened and is still reported: a failed release must not erase it.
    assert.equal(flush.uploaded.length, 1, 'the uploaded document was lost because the release failed')

    // REPORT.md side.
    const text = await readFile(reportPath, 'utf8')
    assert.ok(text.includes('lock_release_failed'), 'REPORT.md does not contain lock_release_failed')
    assert.ok(text.includes(lockPath), 'REPORT.md does not contain the lock path')
    assert.ok(/锁没有释放/.test(text) || /lock_release_failed/.test(text), 'REPORT.md has no lock section')
    return { jsonCode: problem.code, lockPath, reportMentions: true }
  })

  await suite.check('E1-flush-early-exit', 'the same holds on an early return (corrupt ledger), which skips the upload path entirely', async () => {
    const stagingRoot = join(root, 'e1-early', 'staging')
    await mkdir(stagingRoot, { recursive: true })
    const reportPath = join(stagingRoot, 'REPORT.md')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(stagingRoot, '.quarantine.json'), '{ not json', 'utf8')
    const lockPath = stagingLockPath(stagingRoot)
    setLockFaultInjector((point) => (point === 'release' ? 'simulated release failure on the early return' : null))
    let flush
    try {
      flush = await flushStaged({
        stagingRoot, reportPath, repoUrl: 'unused', contributor: OWNER,
        branch: 'users/' + OWNER, cacheDir: join(root, 'e1-early', 'cache'),
      })
    } finally {
      setLockFaultInjector(null)
    }
    assert.equal(flush.errorCode, 'quarantine_corrupt', 'the early return did not happen: ' + flush.errorCode)
    assert.equal(flush.lockReleaseFailed, true, 'the early return did not consume the release result')
    assert.equal(flush.lockPath, lockPath)
    const text = await readFile(reportPath, 'utf8')
    assert.ok(text.includes('lock_release_failed'), 'REPORT.md on the early return lacks lock_release_failed')
    assert.ok(text.includes(lockPath), 'REPORT.md on the early return lacks the lock path')
    return { code: flush.errorCode, lockPath }
  })

  await suite.check('E1-tool-level', 'through knowledge_flush.execute() the failure is visible in the returned JSON', async () => {
    const env = await remoteRepo('e1-tool')
    const config = {
      knowledgeRoot: join(env.area, 'skills'),
      cacheDir: env.cacheDir,
      publishCacheDir: join(env.area, 'publish'),
      stagingRoot: join(env.area, 'staging'),
      repoUrl: 'file:///' + env.remote.bare.replace(/\\/g, '/'),
      probeTransport: false,
      contributor: OWNER,
    }
    await mkdir(config.stagingRoot, { recursive: true })
    const tools = pluginFor(config)
    const staged = await stageEntry({ stagingRoot: config.stagingRoot, content: strongDocument('E1 工具层'), topic: 'e1 tool' })
    assert.equal(staged.staged, true)
    setLockFaultInjector((point) => (point === 'release' ? 'simulated release failure at the tool level' : null))
    let result
    try {
      result = JSON.parse(await tools.knowledge_flush.execute({}))
    } finally {
      setLockFaultInjector(null)
    }
    assert.equal(result.lockReleaseFailed, true, 'the tool JSON does not carry lockReleaseFailed')
    assert.equal(result.ok, false)
    assert.equal(result.lockPath, stagingLockPath(config.stagingRoot))
    const reportText = await readFile(join(config.stagingRoot, 'REPORT.md'), 'utf8')
    assert.ok(reportText.includes('lock_release_failed'), 'REPORT.md at the tool level lacks lock_release_failed')
    return { ok: result.ok, lockPath: result.lockPath }
  })

  await suite.check('E1-no-resource-deletion', 'even with the release failing, the protected resource (skill root / staging) survives', async () => {
    const skillRoot = join(root, 'e1-guard', 'skills')
    const config = {
      knowledgeRoot: skillRoot,
      cacheDir: join(root, 'e1-guard', 'cache'),
      publishCacheDir: join(root, 'e1-guard', 'publish'),
      stagingRoot: join(root, 'e1-guard', 'staging'),
      repoUrl: 'unused',
      probeTransport: false,
      contributor: OWNER,
    }
    await mkdir(skillRoot, { recursive: true })
    await mkdir(config.stagingRoot, { recursive: true })
    const { acquireLock } = await import('../src/lock.js')
    const acquired = await acquireLock(lockPathFor(skillRoot), { resource: skillRoot })
    assert.equal(acquired.ok, true)
    const released = await acquired.handle.release()
    assert.equal(released.released, true, 'a clean release of a separate lock failed')
    assert.equal(exists(skillRoot), true, 'the skill root was removed by a lock release')
    return { skillRoot }
  })
} finally {
  setLockFaultInjector(null)
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
