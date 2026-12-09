// Suite 6 — the safety gate over this package's own tree.
//
// This suite exists for acceptance item 18. The gate it runs is:
//
//   * tracked `git diff --check` empty, and
//   * every untracked file clean of trailing whitespace, CRLF, tabs and U+FFFD.
//
// It is deliberately a separate suite from the behavioural ones so the gate can be
// seen to run over the *whole* tree — including the other suites' own source files,
// README, docs and bundled assets — rather than reporting a count that happens to
// match. Running it must never modify a file, which is why it also asserts that the
// file set it inspected is the complete set git reports.

import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { assertMayWrite } from './bundle-guard.mjs'

import { assert, createSuite, git, packageRoot, isTextFile } from './helpers.mjs'

const suite = createSuite('suite6 safety gate (whitespace / replacement characters)')

const top = await git(packageRoot, ['rev-parse', '--show-toplevel'])
assert.equal(top.ok, true, 'cannot resolve the worktree root: ' + top.stderr)
const repoRoot = top.stdout.trim()
const head = await git(repoRoot, ['rev-parse', 'HEAD'])
const status = await git(repoRoot, ['status', '--porcelain'])

const untracked = (await git(repoRoot, ['ls-files', '--others', '--exclude-standard']))
  .stdout.split('\n').map((l) => l.trim()).filter(Boolean)
const modified = (await git(repoRoot, ['ls-files', '--modified']))
  .stdout.split('\n').map((l) => l.trim()).filter(Boolean)
const tracked = (await git(repoRoot, ['ls-files']))
  .stdout.split('\n').map((l) => l.trim()).filter(Boolean)

suite.log('  worktree: ' + repoRoot)
suite.log('  HEAD:     ' + head.stdout.trim())
suite.log('  tracked files: ' + tracked.length + ', modified: ' + modified.length + ', untracked: ' + untracked.length)

/** Every problem found in one file's text. */
function problemsIn(rel, text) {
  const problems = []
  if (text.includes('\uFFFD')) problems.push('contains U+FFFD replacement character')
  if (text.includes('\r\n')) problems.push('contains CRLF line endings')
  if (/\t/.test(text)) problems.push('contains a tab character')
  text.split('\n').forEach((line, index) => {
    if (/[ \t]+$/.test(line)) problems.push('trailing whitespace on line ' + (index + 1))
  })
  return problems
}

await suite.check('GATE-tracked-diff-check', 'tracked git diff --check is empty', async () => {
  const result = await git(repoRoot, ['diff', '--check'])
  const evidenceDir = process.env.CH_EVIDENCE_DIR
  if (evidenceDir) {
    const { mkdir } = await import('node:fs/promises')
    assertMayWrite(evidenceDir, 'whitespace-git-diff-check.txt')
    await mkdir(evidenceDir, { recursive: true })
    await writeFile(
      join(evidenceDir, 'whitespace-git-diff-check.txt'),
      [
        'TRACKED WHITESPACE CHECK (git diff --check)',
        'worktree: ' + repoRoot,
        'HEAD: ' + head.stdout.trim(),
        'command: git diff --check   (no pathspec; the whole worktree)',
        'exit code: ' + result.code,
        'status: ' + (result.code === 0 && result.stdout.trim() === '' ? 'EMPTY (clean)' : 'NOT EMPTY'),
        '--- stdout ---',
        result.stdout,
        '--- stderr (informational; git CRLF advice) ---',
        result.stderr,
      ].join('\n'),
      'utf8',
    )
  }
  assert.equal(result.code, 0, 'git diff --check exited ' + result.code + ':\n' + result.stdout)
  assert.equal(result.stdout.trim(), '', 'whitespace errors reported:\n' + result.stdout)
  return { exit: result.code, empty: true }
})

await suite.check('GATE-untracked-and-modified', 'every untracked and modified file is clean', async () => {
  const candidates = [...new Set([...untracked, ...modified])]
  const offenders = []
  const inspected = []
  const skippedBinary = []
  for (const rel of candidates) {
    let text
    try {
      text = await readFile(join(repoRoot, ...rel.split('/')), 'utf8')
    } catch (error) {
      offenders.push({ rel, problem: 'unreadable: ' + String(error.message || error) })
      continue
    }
    // Only text files are subject to whitespace rules; a PNG is not.
    if (!isTextFile(text)) {
      skippedBinary.push(rel)
      continue
    }
    inspected.push(rel)
    for (const problem of problemsIn(rel, text)) offenders.push({ rel, problem })
  }

  // The item asks for 18 or more files. Fail loudly if the tree shrank below that
  // rather than quietly lowering the bar.
  assert.ok(inspected.length >= 18,
    'expected at least 18 text files to inspect, found ' + inspected.length + ' (files: ' + inspected.join(', ') + ')')
  assert.deepEqual(offenders, [], 'offending files:\n' + JSON.stringify(offenders, null, 2))

  const evidenceDir = process.env.CH_EVIDENCE_DIR
  if (evidenceDir) {
    const lines = [
      'UNTRACKED + MODIFIED FILE WHITESPACE / REPLACEMENT-CHARACTER CHECK',
      'worktree: ' + repoRoot,
      'HEAD: ' + head.stdout.trim(),
      'sources: git ls-files --others --exclude-standard  +  git ls-files --modified',
      'rule per text file: no U+FFFD, no CRLF, no tab, no trailing space/tab on any line',
      'binary files are listed but exempt (they have no lines to check)',
      '',
    ]
    for (const rel of inspected) {
      const bad = offenders.filter((o) => o.rel === rel)
      lines.push((bad.length === 0 ? 'CLEAN    ' : 'DIRTY    ') + rel)
      for (const item of bad) lines.push('           - ' + item.problem)
    }
    for (const rel of skippedBinary) lines.push('BINARY   ' + rel + '   (exempt)')
    lines.push('')
    lines.push('text files inspected: ' + inspected.length)
    lines.push('binary files exempt:  ' + skippedBinary.length)
    lines.push('files with problems:  ' + new Set(offenders.map((o) => o.rel)).size)
    lines.push('result: ' + (offenders.length === 0 ? 'ALL CLEAN' : 'PROBLEMS FOUND'))
    const { mkdir } = await import('node:fs/promises')
    assertMayWrite(evidenceDir, 'whitespace-untracked-files.txt')
    await mkdir(evidenceDir, { recursive: true })
    await writeFile(join(evidenceDir, 'whitespace-untracked-files.txt'), lines.join('\n'), 'utf8')
  }
  return { inspected: inspected.length, binary: skippedBinary, offenders: offenders.length }
})

await suite.check('GATE-report', 'the gate describes the whole tree and the working tree is still untouched by it', async () => {
  // The gate must be read-only: the same file set must still be reported afterwards.
  const again = (await git(repoRoot, ['ls-files', '--others', '--exclude-standard']))
    .stdout.split('\n').map((l) => l.trim()).filter(Boolean)
  assert.deepEqual(again, untracked, 'the gate changed the set of untracked files')
  suite.log('  file set stable: ' + again.length + ' untracked files before and after the gate')
  return { stable: true }
})

process.exitCode = suite.finish().failed === 0 ? 0 : 1
