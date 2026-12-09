// Shared harness for the data-safety suites.
//
// Every suite runs against throwaway directories under the OS temp folder and
// against a local bare Git repository created for the run. Nothing here reads or
// writes the real ~/.dsh/skills, the real staging folder, or any shared cache.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export { assert }

export const packageRoot = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

/**
 * Git accounting shared by every suite.
 *
 * Why module-level and not per-suite: `git()` is a module export that suites call
 * directly, and the flaky checks (`A4-13b`, `A4-15b`) both look like "a document that
 * should have been uploaded was not" — i.e. the first thing to want when one of them
 * fires again is "how much Git work did that check do, and did any of it fail?". Making
 * the counters start at the beginning of the check and stop at its end turns that
 * question into one line of log, without re-running anything.
 *
 * `gitOps` counts every git invocation, `gitFail` only the ones that exited non-zero.
 * Both are cumulative; `check` snapshots them before and after and reports the delta.
 */
const gitStats = { ops: 0, failed: 0, ms: 0 }

/** Read-only snapshot of the cumulative Git counters. */
export function gitSnapshot() {
  return { ops: gitStats.ops, failed: gitStats.failed, ms: gitStats.ms }
}

/** Delta between two `gitSnapshot()` values. */
export function gitDelta(before, after) {
  return {
    ops: after.ops - before.ops,
    failed: after.failed - before.failed,
    ms: after.ms - before.ms,
  }
}

/**
 * One suite's bookkeeping: every check is recorded, not just thrown on.
 */
export function createSuite(title) {
  const checks = []
  let failures = 0
  // One id for the whole suite run, so a line in a log can be tied to the run that
  // produced it even after the suite is re-run many times by stability-check.mjs.
  const runId = randomUUID().slice(0, 8)
  const log = (...parts) => console.log(...parts)

  /**
   * The diagnostic line, emitted on EVERY check, not only on failure.
   *
   * Until now the evidence for a flaky check only existed when it failed — which is
   * exactly backwards for an intermittent: the interesting question is what a check
   * looked like on the runs that passed, and re-running to find out changes the
   * conditions. One greppable line per check answers "was it Git that was slow, Git
   * that failed, or the candidate that got rejected" without another run.
   *
   * Format is fixed and single-line:
   *
   *   check=<id> runId=<id> gitOps=<n> gitFail=<n> ms=<t> uploaded=<n> failed=<n> rejected=<n> problems=<codes>
   *
   * Fields a particular check does not produce are reported as 0 / (none) rather than
   * omitted, so the column position of every field is stable for grep/awk.
   */
  function diagnose(id, measured, elapsedMs, git) {
    const measuredObject = measured && typeof measured === 'object' && !Array.isArray(measured) ? measured : {}
    // Counters are taken from whatever the check returned, under the names the suites
    // already use. `uploaded`/`failed`/`rejected` are lengths when given as arrays.
    const countOf = (value) => {
      if (Array.isArray(value)) return value.length
      if (typeof value === 'number' && Number.isFinite(value)) return value
      return 0
    }
    const uploaded = countOf(measuredObject.uploaded)
    const failed = countOf(measuredObject.failed)
    const rejected = countOf(measuredObject.rejected)
    const problems = Array.isArray(measuredObject.problems)
      ? measuredObject.problems.map((p) => (p && typeof p === 'object' ? p.code : p)).filter(Boolean).join(',')
      : (typeof measuredObject.errorCode === 'string' && measuredObject.errorCode !== '' ? measuredObject.errorCode : '')
    log(
      '  check=' + id +
      ' runId=' + runId +
      ' gitOps=' + git.ops +
      ' gitFail=' + git.failed +
      ' ms=' + elapsedMs +
      ' uploaded=' + uploaded +
      ' failed=' + failed +
      ' rejected=' + rejected +
      ' problems=' + (problems === '' ? '(none)' : problems),
    )
  }

  function record(id, ok, detail, measured, timing) {
    checks.push({ id, ok, detail, measured })
    if (!ok) failures += 1
    log(`  ${ok ? 'PASS' : 'FAIL'}  ${id}  ${detail}`)
    if (timing) diagnose(id, measured, timing.ms, timing.git)
  }

  /**
   * Run one assertion block. A throw is a failure of that item, not of the whole
   * suite, so one defect does not hide the others.
   *
   * The diagnostic line is emitted in both outcomes, and the timing/Git delta is taken
   * around the block only — it never includes the line's own formatting.
   */
  async function check(id, detail, fn) {
    const gitBefore = gitSnapshot()
    const startedMs = Date.now()
    let measured = null
    try {
      measured = await fn()
      const timing = { ms: Date.now() - startedMs, git: gitDelta(gitBefore, gitSnapshot()) }
      record(id, true, detail, measured, timing)
    } catch (error) {
      const timing = { ms: Date.now() - startedMs, git: gitDelta(gitBefore, gitSnapshot()) }
      record(id, false, detail + ' :: ' + String(error && error.message ? error.message : error), null, timing)
    }
  }

  /** Unconditional pass/fail, for a condition computed by the caller. */
  function expect(id, detail, ok, measured) {
    const timing = { ms: 0, git: { ops: 0, failed: 0, ms: 0 } }
    record(id, Boolean(ok), detail, measured, timing)
  }

  function finish() {
    const total = checks.length
    const passed = checks.filter((c) => c.ok).length
    log('')
    log(`${title}: ${passed}/${total} checks passed`)
    const failed = checks.filter((c) => !c.ok)
    if (failed.length > 0) {
      log('FAILED CHECKS:')
      for (const item of failed) log(`  - ${item.id}: ${item.detail}`)
    }
    return { title, total, passed, failed: total - passed, checks }
  }

  return { check, expect, finish, log, runId, get failures() { return failures } }
}

/** A unique scratch directory for one suite. */
export async function scratchDir(name) {
  const base = await mkdtemp(join(tmpdir(), 'ch-v4-' + name + '-'))
  return base
}

export function run(command, args, options = {}) {
  // Git is timed and counted here, at the one place every git call goes through, so the
  // per-check line reports the Git work a check really did — including the calls made
  // inside src/ (which arrive through this same helper only in tests) — rather than an
  // approximation.
  const isGit = command === 'git'
  const startedMs = Date.now()
  if (isGit) gitStats.ops += 1
  return new Promise((resolvePromise) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeout || 120000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(options.env || {}) },
        ...(options.input !== undefined ? { input: options.input } : {}),
      },
      (error, stdout, stderr) => {
        // `execFile` reports success by passing `null`, and failures through
        // `error.code`. A command that only warns on stderr (git does constantly on
        // Windows) still succeeds, so the error object alone decides.
        //
        // Identity, not loose equality: the error object this callback receives has a
        // null prototype, and `obj == null` is true for such an object, which made a
        // successful exit look like a failure.
        let code = 0
        let ok = true
        if (error !== null && error !== undefined) {
          ok = false
          if (typeof error.code === 'number') code = error.code
          else if (error.code === 'ENOENT') code = 127
          else code = 1
        }
        if (isGit) {
          const elapsed = Date.now() - startedMs
          gitStats.ms += elapsed
          if (!ok) gitStats.failed += 1
        }
        resolvePromise({ ok, code, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

/** Git with the identity and settings a scratch repository needs. */
export async function git(cwd, args, options = {}) {
  return run('git', [
    '-c', 'user.name=suite',
    '-c', 'user.email=suite@example.invalid',
    '-c', 'commit.gpgsign=false',
    '-c', 'core.autocrlf=false',
    ...args,
  ], { cwd, ...options })
}

/**
 * A local bare repository with a `master` branch holding the given files.
 * `files` maps a repository-relative POSIX path to content (string or Buffer).
 */
export async function makeRemote(root, files) {
  const work = join(root, 'seed-work')
  const bare = join(root, 'remote.git')
  await mkdir(work, { recursive: true })
  await git(work, ['init', '--quiet', '-b', 'master'])
  for (const [rel, content] of Object.entries(files)) {
    const absolute = join(work, ...rel.split('/'))
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, content)
  }
  await git(work, ['add', '-A'])
  const commit = await git(work, ['commit', '--quiet', '-m', 'seed'])
  assert.equal(commit.ok, true, 'seed commit failed: ' + commit.stderr)
  await git(work, ['init', '--quiet', '--bare', bare])
  await git(work, ['push', '--quiet', bare, 'master'])
  return { bare, work }
}

/** Read a file as bytes; null when absent. */
export async function bytesOf(path) {
  try {
    return await readFile(path)
  } catch {
    return null
  }
}

export async function textOf(path) {
  const raw = await bytesOf(path)
  return raw === null ? null : raw.toString('utf8')
}

export async function jsonOf(path) {
  const raw = await textOf(path)
  return raw === null ? null : JSON.parse(raw)
}

/** Every file under `root`, relative and POSIX-style, sorted. */
export async function listFiles(root, current = root, out = []) {
  let dirents
  try {
    dirents = await readdir(current, { withFileTypes: true })
  } catch {
    return out
  }
  for (const dirent of dirents) {
    const full = join(current, dirent.name)
    const rel = full.slice(root.length + 1).split('\\').join('/')
    if (dirent.isDirectory()) {
      out.push(rel + '/')
      await listFiles(root, full, out)
    } else {
      out.push(rel)
    }
  }
  return out.sort()
}

/** Snapshot of every file under `root`: path -> byte length + sha, for before/after comparison. */
export async function snapshot(root) {
  const { contentHashOf } = await import('../src/hashing.js')
  const files = await listFiles(root)
  const map = {}
  for (const rel of files) {
    if (rel.endsWith('/')) {
      map[rel] = 'dir'
      continue
    }
    const raw = await bytesOf(join(root, rel))
    map[rel] = raw === null ? 'absent' : contentHashOf(raw) + ':' + raw.length
  }
  return map
}

export function sameSnapshot(a, b) {
  const keysA = Object.keys(a).sort()
  const keysB = Object.keys(b).sort()
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    if (keysA[i] !== keysB[i] || a[keysA[i]] !== b[keysB[i]]) return false
  }
  return true
}

/** A valid knowledge document of a given size that scores above the flush floor. */
export function strongDocument(title, filler = 900) {
  return [
    '# ' + title,
    '',
    '## 现象',
    '',
    '`hdc shell` 返回 device offline，日志里出现 error: device not found。',
    '',
    '## 根因',
    '',
    '因为 USB 授权记录失效，导致登录态掉线。实测复现步骤如下。',
    '',
    '```',
    'hdc kill',
    'hdc -t <serial> shell',
    '```',
    '',
    '## 修复',
    '',
    '1. 重新插拔设备',
    '2. 执行 hdc kill 后重连',
    '',
    '## 验证',
    '',
    '日志出现 connected 表示修复完成。',
    '',
    '补充说明：'.padEnd(filler, '可复用结论。'),
    '',
  ].join('\n')
}

/** A document that is deliberately too short / shapeless to reach the floor. */
export function weakDocument(title) {
  return ['# ' + title, '', '短注记。', ''].join('\n')
}

export function isoNow() {
  return new Date().toISOString()
}

/** Cleanup that never throws, so a failed assertion does not leak directories. */
export async function cleanup(path) {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Leaving a temp directory behind is preferable to masking a test result.
  }
}

export function exists(path) {
  return existsSync(path)
}

/**
 * True when a decoded blob is a text file worth checking for whitespace.
 *
 * A file is binary when its first bytes contain a NUL, or when decoding turned a
 * large share of its bytes into U+FFFD (which is what a PNG or an xlsx does). The
 * check does not try to be clever about encodings: this package ships only UTF-8
 * sources, and a binary asset is listed as exempt in the evidence rather than
 * silently skipped.
 */
export function isTextFile(text) {
  if (text.includes('\u0000')) return false
  if (text.length === 0) return true
  const replacement = (text.match(/\uFFFD/g) || []).length
  return replacement / text.length < 0.01
}

export async function sizeOf(path) {
  try {
    return (await stat(path)).size
  } catch {
    return null
  }
}
