// Suite 11 — B3': `stability-check.mjs` must not report green when it has bad news.
//
// The script exists for exactly one purpose: chasing an intermittent (`A4-13b`) that is
// otherwise invisible. Its first version counted only `FAIL` lines, so:
//
//   * a CRASH — non-zero exit, no FAIL line, summary `(none)` — was counted as a clean
//     run;
//   * `failed` counted failing CHECKS, not failing RUNS, so one run failing two checks
//     reported more failures than runs and printed a negative clean count.
//
// This suite builds a throwaway workspace with the REAL `stability-check.mjs` copied in
// and a fake suite file that produces each of those shapes on demand, then runs the real
// script and asserts on its printed `runs=N failing=M` line and its exit code.
//
// The fake suite is driven by a JSON plan file rather than by editing the script, so what
// is under test is exactly the delivered script and nothing else.

import { join } from 'node:path'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  run,
} from './helpers.mjs'

const suite = createSuite('suite11 stability-check counting (B3\')')
const root = await scratchDir('s11')
const DELIVERY = 'C:\\Users\\Daniel\\AppData\\Local\\Temp\\ch-v4-evidence'
const NODE = 'C:\\Users\\Daniel\\AppData\\Local\\Programs\\orca\\orca.exe'

/**
 * Which copy of `stability-check.mjs` is under test.
 *
 * `CH_EVIDENCE_DIR` is the directory finalize.mjs is writing to, and that is *not*
 * necessarily the delivered bundle: `finalize.mjs --out <dir>` sets it to a throwaway
 * directory, which holds only what a verification run produced and no scripts. A
 * verification run must still exercise the delivered script, so the script is looked for
 * in the output directory first (a normal delivery run) and in the delivered bundle
 * second (a `--out` run). Reading the delivered script during a verification is exactly
 * what `finalize.mjs` does for `verify-apply-identical.mjs`, for the same reason.
 */
async function scriptPath() {
  const candidates = []
  if (process.env.CH_EVIDENCE_DIR) candidates.push(join(process.env.CH_EVIDENCE_DIR, 'stability-check.mjs'))
  candidates.push(join(DELIVERY, 'stability-check.mjs'))
  for (const candidate of candidates) {
    try {
      await readFile(candidate)
      return candidate
    } catch {
      // try the next one
    }
  }
  throw new Error('stability-check.mjs was not found in any of: ' + candidates.join(', '))
}
const SCRIPT = await scriptPath()
const EVIDENCE = join(SCRIPT, '..')

/**
 * A workspace that looks enough like the real one for `stability-check.mjs`: it wants
 * `<worktree>/test-fault/<suite>` and writes its failing-run artefacts under
 * `<evidence>/logs/stability-runs/`.
 */
async function workspace(name) {
  const area = join(root, name)
  const worktree = join(area, 'work')
  const evidence = join(area, 'evidence')
  await mkdir(join(worktree, 'test-fault'), { recursive: true })
  await mkdir(evidence, { recursive: true })
  // The delivered script, copied verbatim, then rewritten ONLY in its three path
  // constants so it points here. Everything else is the file that ships.
  const original = await readFile(SCRIPT, 'utf8')
  const patched = original
    .replace(/^const NODE = .*$/m, 'const NODE = ' + JSON.stringify(NODE))
    .replace(/^const WORKTREE = .*$/m, 'const WORKTREE = ' + JSON.stringify(worktree))
    .replace(/^const EVIDENCE = .*$/m, 'const EVIDENCE = ' + JSON.stringify(evidence))
  assert.ok(patched !== original, 'the path constants of stability-check.mjs could not be replaced')
  const script = join(area, 'stability-check.mjs')
  await writeFile(script, patched, 'utf8')
  return { area, worktree, evidence, script }
}

/**
 * Write the fake suite. Each run pops the next entry of the plan:
 *   { exit, summary, fails: [id...] }   summary null → print no summary line at all
 */
async function fakeSuite(area, planName, plan) {
  const planPath = join(area, planName + '.json')
  await writeFile(planPath, JSON.stringify(plan), 'utf8')
  const file = planName + '.mjs'
  await writeFile(join(area, 'work', 'test-fault', file), [
    "import { readFileSync, writeFileSync, existsSync } from 'node:fs'",
    "const planPath = " + JSON.stringify(planPath) + " + '.progress'",
    "const plan = JSON.parse(readFileSync(" + JSON.stringify(planPath) + ", 'utf8'))",
    'const index = existsSync(planPath) ? Number(readFileSync(planPath, \'utf8\')) : 0',
    "writeFileSync(planPath, String(index + 1))",
    'const step = plan[index] || plan[plan.length - 1]',
    "for (const id of step.fails || []) console.log('  FAIL  ' + id + '  synthetic failure')",
    'for (const line of step.raw || []) console.log(line)',
    'console.log("")',
    'if (step.summary !== null) console.log(step.summary)',
    'process.exitCode = step.exit || 0',
  ].join('\n'), 'utf8')
  return file
}

function parseReport(stdout) {
  const line = stdout.split(/\r?\n/).reverse().find((l) => /^runs=\d+ failing=\d+$/.test(l.trim()))
  assert.ok(line, 'the script did not print a "runs=N failing=M" line:\n' + stdout)
  const match = /runs=(\d+) failing=(\d+)/.exec(line)
  const runs = []
  for (const entry of stdout.split(/\r?\n/)) {
    const m = /^run (\d+)\/(\d+) exit=(-?\d+)\s+a\/b=([^\s]+)\s+(\S+)/.exec(entry)
    if (m) runs.push({ n: Number(m[1]), exit: Number(m[3]), ab: m[4], verdict: m[5] })
  }
  return { runs: Number(match[1]), failing: Number(match[2]), perRun: runs, text: line.trim() }
}

try {
  // ---------------------------------------------------------------------------
  await suite.check('B3p-crash-counts', 'a run that CRASHES (exit 1, no FAIL, no summary) is counted as failing', async () => {
    const ws = await workspace('crash')
    // Run 1 is clean; run 2 crashes; run 3 is clean again. The old script would have said
    // "3/3 clean runs, 0 failed checks" because it only ever counted FAIL lines.
    const file = await fakeSuite(ws.area, 'crashplan', [
      { exit: 0, summary: 'fake suite: 4/4 checks passed', fails: [] },
      { exit: 1, summary: null, fails: [] },
      { exit: 0, summary: 'fake suite: 4/4 checks passed', fails: [] },
    ])
    const result = await run(NODE, [ws.script, '3', file], { cwd: ws.worktree, timeout: 180000 })
    const report = parseReport(result.stdout)
    assert.equal(report.runs, 3, 'runs should be 3, got ' + report.runs)
    assert.equal(report.failing, 1, 'the crashed run was not counted as failing: ' + report.text + '\n' + result.stdout)
    assert.equal(result.code, 1, 'the script exited 0 although a run failed')
    const crashed = report.perRun.find((r) => r.exit === 1)
    assert.ok(crashed, 'the crashed run is not printed')
    assert.equal(crashed.ab, '(unknown)', 'a run with no summary line must print an unknown a/b, got ' + crashed.ab)
    assert.equal(crashed.verdict, 'FAILING', 'the crashed run is not labelled FAILING')
    assert.ok(/no "checks passed" summary line/.test(result.stdout), 'the reason was not printed')
    return { report: report.text, run2: crashed }
  })

  // ---------------------------------------------------------------------------
  await suite.check('B3p-checks-vs-runs', 'one run failing two checks reports failing=1, never a negative clean count', async () => {
    const ws = await workspace('twochecks')
    // The exact shape that produced "1/1 clean runs, 2 failed checks": a single run with
    // two FAIL lines. The old formula printed `N - failed` = 1 - 2 = -1 clean runs.
    const file = await fakeSuite(ws.area, 'twocheckplan', [
      { exit: 1, summary: 'fake suite: 2/4 checks passed', fails: ['X-one', 'X-two'] },
    ])
    const result = await run(NODE, [ws.script, '1', file], { cwd: ws.worktree, timeout: 180000 })
    const report = parseReport(result.stdout)
    assert.equal(report.runs, 1)
    assert.equal(report.failing, 1, 'a run with two failing checks must count once: ' + report.text)
    assert.equal(result.code, 1)
    assert.ok(!/clean runs/.test(result.stdout), 'the script still prints a "clean runs" count that can go negative')
    assert.ok(!/-\d+ /.test(report.text), 'the report line contains a negative number: ' + report.text)
    assert.ok(/X-one/.test(result.stdout) && /X-two/.test(result.stdout), 'the failing checks were not printed')
    return { report: report.text }
  })

  // ---------------------------------------------------------------------------
  await suite.check('B3p-a-ne-b', 'a summary whose a !== b counts as failing even when the exit code is 0', async () => {
    const ws = await workspace('ab')
    const file = await fakeSuite(ws.area, 'abplan', [
      { exit: 0, summary: 'fake suite: 5/6 checks passed', fails: [] },
    ])
    const result = await run(NODE, [ws.script, '1', file], { cwd: ws.worktree, timeout: 180000 })
    const report = parseReport(result.stdout)
    assert.equal(report.failing, 1, 'a run with a !== b and exit 0 was treated as clean: ' + result.stdout)
    assert.equal(result.code, 1)
    assert.equal(report.perRun[0].ab, '5/6', 'the per-run line does not print a/b, got ' + report.perRun[0].ab)
    return { report: report.text, ab: report.perRun[0].ab }
  })

  // ---------------------------------------------------------------------------
  await suite.check('B3p-clean-passes', 'all runs clean -> runs=3 failing=0 and exit 0', async () => {
    const ws = await workspace('clean')
    const file = await fakeSuite(ws.area, 'cleanplan', [
      { exit: 0, summary: 'fake suite: 7/7 checks passed', fails: [] },
    ])
    const result = await run(NODE, [ws.script, '3', file], { cwd: ws.worktree, timeout: 180000 })
    const report = parseReport(result.stdout)
    assert.equal(report.failing, 0, 'a clean run was counted as failing: ' + result.stdout)
    assert.equal(report.runs, 3)
    assert.equal(result.code, 0, 'a clean run set a non-zero exit')
    assert.equal(report.perRun.length, 3, 'not every run printed an exit and a/b line')
    for (const entry of report.perRun) {
      assert.equal(entry.exit, 0)
      assert.equal(entry.ab, '7/7', 'unexpected a/b for a clean run: ' + entry.ab)
      assert.equal(entry.verdict, 'clean')
    }
    return { report: report.text, perRun: report.perRun }
  })

  // ---------------------------------------------------------------------------
  await suite.check('B3p-keeps-evidence', 'a failing run keeps its FULL output, so failed[]/problems[]/stderr survive for A4-13b', async () => {
    const ws = await workspace('evidence')
    const file = await fakeSuite(ws.area, 'evidenceplan', [
      {
        exit: 1,
        summary: 'fake suite: 0/1 checks passed',
        fails: ['A4-13b'],
        // The shapes the A4-13b report names as the evidence to keep. They are printed as
        // ordinary detail lines, which the old script threw away.
        raw: ['    failed: [' + String.fromCharCode(34) + 'push rejected' + String.fromCharCode(34) + ']',
          '    problems: [' + String.fromCharCode(34) + 'nothing_uploaded' + String.fromCharCode(34) + ']',
          '    errorCode: nothing_uploaded',
          '    git stderr: fatal: could not read from remote repository'],
      },
    ])
    const result = await run(NODE, [ws.script, '1', file], { cwd: ws.worktree, timeout: 180000 })
    assert.equal(result.code, 1)
    const dir = join(ws.evidence, 'logs', 'stability-runs')
    let names = []
    try {
      names = await readdir(dir)
    } catch {
      names = []
    }
    assert.equal(names.length, 1, 'no artefact was written for the failing run: ' + JSON.stringify(names))
    const text = await readFile(join(dir, names[0]), 'utf8')
    for (const needle of ['exit: 1', 'summary: fake suite: 0/1 checks passed', 'A4-13b', 'failed: [', 'problems: [', 'errorCode: nothing_uploaded', 'git stderr: fatal: could not read from remote repository']) {
      assert.ok(text.includes(needle), 'the artefact lost "' + needle + '"')
    }
    return { artefact: names[0] }
  })

  // ---------------------------------------------------------------------------
  await suite.check('B3p-bad-argument', 'a non-numeric run count is refused instead of silently running NaN times', async () => {
    const ws = await workspace('badarg')
    const file = await fakeSuite(ws.area, 'badargplan', [{ exit: 0, summary: 'fake suite: 1/1 checks passed', fails: [] }])
    const result = await run(NODE, [ws.script, 'six', file], { cwd: ws.worktree, timeout: 60000 })
    assert.equal(result.code, 2, 'a bad run count was not refused, exit=' + result.code)
    assert.ok(/positive integer/.test(result.stderr + result.stdout), 'the refusal does not say what was wrong')
    return { exit: result.code }
  })
} finally {
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
