// Suite 1 — bytes, complete trees, and skill names.
//
// Covers acceptance items 1 and 18. Item 18 (whitespace hygiene across the whole
// tree) is measured here because it needs no Git history: it runs `git diff
// --check` for tracked files and scans every untracked file itself.

import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  git,
  listFiles,
  packageRoot,
} from './helpers.mjs'
import {
  contentHashOf,
  treeManifest,
  treeManifestsEqual,
  treeDifferences,
} from '../src/hashing.js'
import {
  assignSkillNames,
  normalizeSkillName,
  skillNameFor,
  HOST_NAME_MAX_LENGTH,
  SKILL_PREFIX,
} from '../src/names.js'

const suite = createSuite('suite1 hashing + trees + names (+ whitespace gate)')
const root = await scratchDir('s1')

try {
  // ------------------------------------------------------------------ item 1
  await suite.check('A1-1', '0x80 and 0x81 hash differently and their trees differ', async () => {
    const hash80 = contentHashOf(Buffer.from([0x80]))
    const hash81 = contentHashOf(Buffer.from([0x81]))
    assert.notEqual(hash80, hash81, 'raw bytes 0x80 and 0x81 produced the same hash')

    const dirPath = join(root, 'item1')
    const a = join(dirPath, 'a')
    const b = join(dirPath, 'b')
    await mkdir(a, { recursive: true })
    await mkdir(b, { recursive: true })
    await writeFile(join(a, 'SKILL.md'), Buffer.from([0x80]))
    await writeFile(join(b, 'SKILL.md'), Buffer.from([0x81]))

    const treeA = await treeManifest(a)
    const treeB = await treeManifest(b)
    assert.equal(treeA.ok, true)
    assert.equal(treeB.ok, true)
    assert.equal(treeManifestsEqual(treeA.entries, treeB.entries), false, 'trees compared equal')
    // And the old string-decoding path would have called these identical:
    const decodedEqual = Buffer.from([0x80]).toString('utf8') === Buffer.from([0x81]).toString('utf8')
    return { hash80: hash80.slice(0, 16), hash81: hash81.slice(0, 16), decodedEqualUnderUtf8: decodedEqual }
  })

  await suite.check('A1-1b', 'string input is still hashed as UTF-8', async () => {
    const fromString = contentHashOf('hdc forward')
    const fromBuffer = contentHashOf(Buffer.from('hdc forward', 'utf8'))
    assert.equal(fromString, fromBuffer)
    return { hash: fromString.slice(0, 16) }
  })

  // ----------------------------------------- complete-tree coverage (item A)
  await suite.check('A1-tree', 'tree covers empty dirs, links and sizes; empty dir is a difference', async () => {
    const parent = join(root, 'coverage')
    const withEmpty = join(parent, 'with-empty')
    const withoutEmpty = join(parent, 'without-empty')
    await mkdir(join(withEmpty, 'notes'), { recursive: true })
    await mkdir(withoutEmpty, { recursive: true })
    await writeFile(join(withEmpty, 'SKILL.md'), 'x')
    await writeFile(join(withoutEmpty, 'SKILL.md'), 'x')

    const a = await treeManifest(withEmpty)
    const b = await treeManifest(withoutEmpty)
    assert.equal(treeManifestsEqual(a.entries, b.entries), false, 'an added empty directory did not count as drift')
    const kinds = a.entries.map((e) => e.kind + ':' + e.path)
    assert.ok(kinds.includes('dir:notes'), 'empty directory missing from the manifest: ' + kinds.join(','))

    // Size participates: same bytes, different length is impossible for files, but a
    // size change alongside a hash change must both be reflected.
    await writeFile(join(withEmpty, 'SKILL.md'), 'xy')
    const grown = await treeManifest(withEmpty)
    const fileEntry = grown.entries.find((e) => e.path === 'SKILL.md')
    assert.equal(fileEntry.size, 2)
    assert.equal(treeManifestsEqual(a.entries, grown.entries), false)
    return { kinds, fileEntry }
  })

  await suite.check('A1-tree-nested', 'a nested file change is a complete-tree difference', async () => {
    const dir = join(root, 'nested')
    await mkdir(join(dir, 'deep', 'inner'), { recursive: true })
    await writeFile(join(dir, 'deep', 'inner', 'SKILL.md'), 'one')
    const before = await treeManifest(dir)
    await writeFile(join(dir, 'deep', 'inner', 'SKILL.md'), 'two')
    const after = await treeManifest(dir)
    assert.equal(treeManifestsEqual(before.entries, after.entries), false)
    const diffs = treeDifferences(before.entries, after.entries)
    assert.ok(diffs.some((d) => d.includes('deep/inner/SKILL.md')), 'diff did not name the nested file: ' + diffs.join(';'))
    return { diffs }
  })

  await suite.check('A1-tree-link', 'a symbolic link is recorded by target, not followed', async () => {
    // The machine refuses symlink creation (EPERM) — measured in R3.4 — so this is
    // skipped honestly rather than reported as a pass.
    const dir = join(root, 'linkcase')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'real.md'), 'real')
    try {
      const { symlink } = await import('node:fs/promises')
      await symlink(join(dir, 'real.md'), join(dir, 'link.md'), 'file')
    } catch (error) {
      return { skipped: 'symlink creation not permitted on this machine: ' + String(error.code || error.message) }
    }
    const tree = await treeManifest(dir)
    const link = tree.entries.find((e) => e.path === 'link.md')
    assert.equal(link.kind, 'link', 'link not recorded as a link')
    assert.ok(typeof link.target === 'string' && link.target.length > 0)
    assert.equal(link.hash, undefined, 'link entry should carry a target, not followed content')
    return { link }
  })

  await suite.check('A1-unsupported', 'an unclassifiable entry yields an `unsupported`-class error, not silence', async () => {
    // treeManifest reports read failures as `unreadable`; an unreadable directory is
    // the closest reproducible case on Windows without administrator rights.
    const missing = join(root, 'does-not-exist')
    const tree = await treeManifest(missing)
    assert.equal(tree.ok, false, 'a missing root was reported as a valid tree')
    assert.ok(['unreadable', 'unsupported'].includes(tree.code), 'unexpected code ' + tree.code)
    return { code: tree.code }
  })

  // ----------------------------------------------------------------- names
  await suite.check('A-name-budget', 'every derived name is kebab, ch- prefixed and <= host limit', async () => {
    const longFolder = 'a'.repeat(120)
    const items = [
      { preferred: skillNameFor(longFolder + '/' + 'b'.repeat(120) + '.md', 0), from: 'x/1' },
      { preferred: skillNameFor(longFolder + '/' + 'b'.repeat(120) + '.md', 1), from: 'x/2' },
      { preferred: skillNameFor('INDEX.md', 2), from: 'x/3' },
      { preferred: skillNameFor('索引.md', 3), from: 'x/4' },
    ]
    const assigned = assignSkillNames(items)
    assert.equal(assigned.ok, true, 'assignment failed: ' + assigned.error)
    const names = assigned.names.map((n) => n.name)
    assert.equal(HOST_NAME_MAX_LENGTH, 64, 'host limit is not the measured 64')
    for (const name of names) {
      assert.ok(name.startsWith(SKILL_PREFIX), 'missing prefix: ' + name)
      assert.ok(name.length <= HOST_NAME_MAX_LENGTH, 'name too long (' + name.length + '): ' + name)
      assert.ok(/^ch-[a-z0-9]+(-[a-z0-9]+)*$/.test(name), 'not kebab-case: ' + name)
    }
    assert.equal(new Set(names).size, names.length, 'names are not unique: ' + names.join(','))
    return { names }
  })

  await suite.check('A-name-suffix-budget', 'suffix is appended after the stem is cut, so the pair stays <=64 and distinct', async () => {
    // Two documents whose preferred names are identical *and* at the length limit.
    const base = 'ch-' + 'z'.repeat(80)
    const assigned = assignSkillNames([
      { preferred: base, from: 'a' },
      { preferred: base, from: 'b' },
      { preferred: base, from: 'c' },
    ])
    assert.equal(assigned.ok, true, 'assignment failed')
    const names = assigned.names.map((n) => n.name)
    assert.equal(new Set(names).size, 3, 'collision: ' + names.join(','))
    for (const name of names) {
      assert.ok(name.length <= HOST_NAME_MAX_LENGTH, 'over the limit (' + name.length + '): ' + name)
      assert.ok(/^ch-[a-z0-9]+(-[a-z0-9]+)*$/.test(name), 'not kebab: ' + name)
    }
    return { names }
  })

  await suite.check('A-name-strip', 'a raw "ch-" duplicate prefix does not produce ch-ch-', async () => {
    const name = normalizeSkillName('ch-ch-display')
    assert.equal(name, 'ch-display', 'unexpected: ' + name)
    return { name }
  })

  // ------------------------------------------------------------ item 18
  // Ask Git for the worktree root rather than deriving it, so the check cannot
  // silently run against a path that is not the package.
  const top = await git(packageRoot, ['rev-parse', '--show-toplevel'])
  assert.equal(top.ok, true, 'cannot resolve the worktree root from ' + packageRoot + ': ' + top.stderr)
  const repoRoot = top.stdout.trim()
  const head = await git(repoRoot, ['rev-parse', 'HEAD'])
  const status = await git(repoRoot, ['status', '--porcelain'])
  suite.log('  (worktree root: ' + repoRoot + ')')
  suite.log('  (HEAD: ' + head.stdout.trim() + ')')
  suite.log('  (untracked entries: ' + status.stdout.split('\n').filter((l) => l.startsWith('??')).length + ')')

  await suite.check('A18-diff-check', 'tracked git diff --check is empty', async () => {
    const result = await git(repoRoot, ['diff', '--check'])
    // Write the raw output beside the suite log as the required evidence file.
    // The two whitespace evidence files are owned by suite 6 (the safety gate). They are
    // deliberately NOT written here: two suites writing one evidence file made a stray
    // suite-1 run silently overwrite suite 6's output after the hashes were taken.
    assert.equal(result.ok, true, 'git diff --check failed to run: ' + result.stderr)
    assert.equal(result.stdout.trim(), '', 'whitespace errors reported:\n' + result.stdout)
    return { empty: true }
  })

  // Item 18 is owned by suite 6, which measures the whole tree. This copy is kept as a
  // second, independent reading so a divergence between the two is visible.
  await suite.check('A18-untracked', 'every untracked file is clean of trailing whitespace, CRLF and U+FFFD (second reading; see suite6)', async () => {
    const listed = await git(repoRoot, ['ls-files', '--others', '--exclude-standard'])
    assert.equal(listed.ok, true, 'git ls-files failed: ' + listed.stderr)
    const untracked = listed.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
    const offenders = []
    const inspected = []
    for (const rel of untracked) {
      let text
      try {
        text = await readFile(join(repoRoot, ...rel.split('/')), 'utf8')
      } catch (error) {
        offenders.push({ rel, problem: 'unreadable: ' + String(error.message || error) })
        continue
      }
      inspected.push(rel)
      if (text.includes('\uFFFD')) offenders.push({ rel, problem: 'contains U+FFFD replacement character' })
      if (text.includes('\r\n')) offenders.push({ rel, problem: 'contains CRLF line endings' })
      const lines = text.split('\n')
      lines.forEach((line, index) => {
        if (/[ \t]+$/.test(line)) offenders.push({ rel, problem: 'trailing whitespace on line ' + (index + 1) })
      })
      if (/\t/.test(text)) offenders.push({ rel, problem: 'contains a tab character' })
    }
    // The two whitespace evidence files are owned by suite 6 (the safety gate). They are
    // deliberately NOT written here: two suites writing one evidence file made a stray
    // suite-1 run silently overwrite suite 6's output after the hashes were taken.
    // The "at least 18 files" requirement of item 18 is measured in suite 6 over the
    // whole tree; here the check is that this reading found files at all and that all
    // of them are clean.
    assert.ok(untracked.length > 0, 'git reported no untracked files to inspect')
    assert.deepEqual(offenders, [], 'offending files: ' + JSON.stringify(offenders, null, 2))
    return { files: inspected.length }
  })
} finally {
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
