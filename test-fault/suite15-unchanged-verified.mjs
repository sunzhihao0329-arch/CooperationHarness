// Suite 15 — the four remote-tip facts must stay four facts.
//
// History: the tip is re-read before `unchanged` is claimed (A5-1), but the guard around it
// only caught "a tip was read AND it differs". A failed or empty read fell through to
// `unchanged = true` with `unchangedChecked = true`, and `flushStaged` deletes the staged
// document on `unchanged` — the only copy on the machine. Then the same "empty means unknown,
// so fall through" shape was found a second time, on the content-differs path, where it
// reported "your content differs" on the strength of a read that never happened.
//
// The rule now stated once, in `classifyRemoteTip()`:
//
//   read        tip read and equals base      → `unchanged` is allowed
//   advanced    tip read and differs from base → `remote_advanced`
//   missing     read OK but returned nothing   → `remote_missing`   (the branch is gone)
//   unverified  read failed                    → `tip_unverified`    (we cannot see)
//
// `missing` and `unverified` are separate because they need different actions, and neither
// may ever be reported as "the content differs".
//
// Determinism: the remote is never disconnected. `unverified` uses the `tip-reread` seam;
// `missing` really deletes the branch and runs `ls-remote` for real.

import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  strongDocument,
  run,
} from './helpers.mjs'
import { publishKnowledge, setPublishFaultInjector, classifyRemoteTip, exactRefTip } from '../src/publish.js'
import { stageEntry } from '../src/stage.js'
import { flushStaged } from '../src/flush.js'

const suite = createSuite('suite15 the four remote-tip facts stay distinct')
const root = await scratchDir('s15')
const CANDIDATE = 'knowledge/verified-candidate.md'

async function setup(name) {
  const area = join(root, name)
  const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
  return { area, remote, cacheDir: join(area, 'publish-cache') }
}

const publish = (env, text) => publishKnowledge({
  repoUrl: env.remote.bare,
  contributor: 'alice',
  branch: 'users/alice',
  cacheDir: env.cacheDir,
  candidates: [{ path: CANDIDATE, text }],
})

/** Run `fn` with the tip re-read forced to fail. */
async function withTipFailure(fn) {
  setPublishFaultInjector((point) =>
    (point === 'tip-reread' ? 'simulated: the remote was unreachable during the tip re-read' : null))
  try {
    return await fn()
  } finally {
    setPublishFaultInjector(null)
  }
}

try {
  await suite.check('A15-read-equals-base', '(1) tip read and equal to base -> unchanged:true, unchangedChecked:true, remoteTipNow === baseRev', async () => {
    const env = await setup('read-eq')
    const body = strongDocument('tip 正例')
    assert.equal((await publish(env, body)).pushed, true, 'the first publish did not land')

    const second = await publish(env, body)
    assert.equal(second.unchanged, true, 'a verified duplicate stopped being reported as unchanged: ' + second.errorCode)
    assert.equal(second.unchangedChecked, true, 'unchangedChecked is false on a verified duplicate')
    assert.equal(second.pushed, false, 'a duplicate publish pushed')
    assert.equal(second.remoteTipNow, second.baseRev,
      'remoteTipNow is not the base that was verified (' + second.remoteTipNow + ' vs ' + second.baseRev + ')')
    return { code: 'unchanged', tip: String(second.remoteTipNow).slice(0, 8) }
  })

  await suite.check('A15-advanced', '(2) tip read and different -> remote_advanced, remoteTipNow === the real read SHA', async () => {
    const env = await setup('advanced')
    const body = strongDocument('tip 前进')
    assert.equal((await publish(env, body)).pushed, true, 'the first publish did not land')

    // Advance the branch for real from a second clone.
    const clone = join(env.area, 'adv')
    await run('git', ['clone', '--quiet', env.remote.bare, clone])
    await run('git', ['-c', 'user.name=a', '-c', 'user.email=a@x', 'checkout', '--quiet', '-B', 'users/alice', 'origin/users/alice'], { cwd: clone })
    await run('git', ['-c', 'user.name=a', '-c', 'user.email=a@x', 'commit', '--quiet', '--allow-empty', '-m', 'advance'], { cwd: clone })
    await run('git', ['push', '--quiet', 'origin', 'users/alice'], { cwd: clone })
    const tipOut = await run('git', ['--git-dir', env.remote.bare, 'rev-parse', 'refs/heads/users/alice'])
    const realTip = tipOut.stdout.trim()

    let second
    setPublishFaultInjector(async (point) => {
      if (point === 'base-pinned') {
        // Move it AGAIN inside the window so the re-read genuinely differs from baseRev.
        await run('git', ['-c', 'user.name=a', '-c', 'user.email=a@x', 'commit', '--quiet', '--allow-empty', '-m', 'mid-run'], { cwd: clone })
        await run('git', ['push', '--quiet', 'origin', 'users/alice'], { cwd: clone })
      }
      return null
    })
    try {
      second = await publish(env, body)
    } finally {
      setPublishFaultInjector(null)
    }

    assert.equal(second.errorCode, 'remote_advanced', 'expected remote_advanced, got ' + second.errorCode)
    assert.ok(/^[0-9a-f]{40}$/.test(String(second.remoteTipNow || '')), 'remoteTipNow is not a real SHA: ' + second.remoteTipNow)
    assert.notEqual(second.remoteTipNow, second.baseRev, 'remoteTipNow equals the stale base')
    return { code: second.errorCode, tip: String(second.remoteTipNow).slice(0, 8), realTip: realTip.slice(0, 8) }
  })

  await suite.check('A15-unverified', '(4) tip read FAILS -> tip_unverified, remoteTipNow null, never unchanged/advanced/content-differs', async () => {
    const env = await setup('unverified')
    const body = strongDocument('tip 读不到')
    assert.equal((await publish(env, body)).pushed, true, 'the first publish did not land')

    const second = await withTipFailure(() => publish(env, body))
    assert.equal(second.errorCode, 'tip_unverified',
      'expected tip_unverified, got ' + second.errorCode + ' / ' + second.error)
    assert.notEqual(second.errorCode, 'remote_advanced', 'a failed read was reported as an advance')
    assert.ok(!/content on the branch differs/.test(String(second.error || '')),
      '*** a failed read was reported as a content difference ***')
    assert.equal(second.unchanged, false, '*** unchanged:true with no tip read ***')
    assert.equal(second.unchangedChecked, false, '*** unchangedChecked:true with no tip read ***')
    assert.equal(second.remoteTipNow, null, '*** remoteTipNow was filled in without a read ***')
    // The candidate must not have reached the branch either: a refusal that still published
    // would be a different bug.
    assert.equal(second.pushed, false, 'a publish refused verification but pushed anyway')
    return { code: second.errorCode, unchangedChecked: second.unchangedChecked, remoteTipNow: second.remoteTipNow }
  })

  await suite.check('A15-missing', '(3) tip read SUCCEEDS but returns nothing (branch deleted) -> remote_missing, remoteTipNow null', async () => {
    // `classifyRemoteTip` is the single decision point, so it is exercised directly for the
    // branch-deleted case: deleting the branch makes the earlier "does it exist?" probe take
    // the new-branch path, so a full publish cannot reach the re-read. Driving the
    // classifier with the real repo is still a real `ls-remote` against a real deleted branch.
    const env = await setup('missing')
    assert.equal((await publish(env, strongDocument('tip 删除分支'))).pushed, true, 'the setup publish did not land')

    const deleted = await run('git', ['--git-dir', env.remote.bare, 'branch', '-D', 'users/alice'])
    assert.equal(deleted.ok, true, 'the branch could not be deleted: ' + deleted.stderr)

    // The classifier runs `git ls-remote origin`, so it needs a real clone with an `origin`;
    // `env.area` is just a scratch folder.
    const work = join(env.area, 'classifier-clone')
    await run('git', ['clone', '--quiet', env.remote.bare, work])
    const result = await classifyRemoteTip({
      runDir: work,
      branch: 'users/alice',
      baseRev: 'a'.repeat(40),
      injectFault: null,
    })
    assert.equal(result.state, 'missing', 'expected missing, got ' + result.state + ' / ' + result.reason)
    assert.equal(result.tip, null, 'a tip was invented for a branch that does not exist')
    return { state: result.state, tip: result.tip }
  })

  await suite.check('A15-empty-tip-end-to-end', '(3) an EMPTY tip produced by really deleting the branch mid-run -> remote_missing, staged bytes intact', async () => {
    // NOTE ON THE EXPECTED CODE: a deleted branch is `remote_missing` (read succeeded, returned
    // nothing), not `unchanged_unverified` (the read itself failed). That distinction is the
    // whole point of the four-state classifier, so this case asserts `remote_missing`; a first
    // draft of this check expected `unchanged_unverified` and was wrong. What matters for the
    // dangerous direction is identical in both: NOT unchanged, nothing uploaded, staged bytes
    // intact.
    // The construction the coordinator sanctioned: delete the REAL branch from a hook that
    // fires after the base was pinned, so the verdict-time `ls-remote` genuinely succeeds and
    // returns nothing. Deleting before the run would take the new-branch path instead, which
    // is why the hook point matters. The hook writes a marker file and the check verifies it,
    // so "the hook fired" is proven rather than assumed.
    const area = join(root, 'empty-e2e')
    const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
    const stagingRoot = join(area, 'staging')
    await mkdir(stagingRoot, { recursive: true })
    const cacheDir = join(area, 'publish-cache')
    const reportPath = join(stagingRoot, 'REPORT.md')
    const body = strongDocument('空 tip 端到端')
    const hookMarker = join(area, 'hook-fired.txt')

    const first = await stageEntry({ stagingRoot, content: body, topic: 'empty tip e2e' })
    assert.equal(first.staged, true, 'the setup stage failed')
    const firstFlush = await flushStaged({
      stagingRoot, reportPath, repoUrl: remote.bare, contributor: 'alice', branch: 'users/alice', cacheDir,
    })
    assert.equal((firstFlush.uploaded || []).length, 1, 'the setup flush did not upload: ' + firstFlush.errorCode)

    const staged2 = await stageEntry({ stagingRoot, content: body, topic: 'empty tip e2e' })
    const stagedPath = String(staged2.path)
    const beforeBytes = await readFile(stagedPath, 'utf8')

    let hookFired = false
    setPublishFaultInjector(async (point) => {
      if (point === 'base-pinned' && !hookFired) {
        hookFired = true
        // Really remove the branch from the bare repo, then leave proof for the assertion.
        await run('git', ['--git-dir', remote.bare, 'branch', '-D', 'users/alice'])
        await writeFile(hookMarker, 'fired\n', 'utf8')
      }
      return null
    })
    let flush
    try {
      flush = await flushStaged({
        stagingRoot, reportPath, repoUrl: remote.bare, contributor: 'alice', branch: 'users/alice', cacheDir,
      })
    } finally {
      setPublishFaultInjector(null)
    }

    // PROOF THE HOOK HIT: without this the check could pass because nothing was exercised.
    assert.equal(hookFired, true, 'the base-pinned hook never fired')
    assert.equal(existsSync(hookMarker), true, 'the hook did not leave its proof file, so it may not have run')
    const gone = await run('git', ['--git-dir', remote.bare, 'for-each-ref', 'refs/heads/users/alice'])
    assert.equal(gone.stdout.trim(), '', 'the branch still exists, so the tip would not have been empty')

    assert.equal(flush.ok, false, 'the flush reported ok with no branch to verify against')
    assert.equal(flush.errorCode, 'remote_missing',
      'expected remote_missing for a deleted branch, got ' + flush.errorCode)
    assert.notEqual(flush.errorCode, null, '*** errorCode is null on an empty-tip refusal ***')
    assert.equal((flush.uploaded || []).length, 0, '*** an empty-tip duplicate was counted as uploaded ***')
    assert.equal(existsSync(stagedPath), true, '*** the staged document was deleted on an empty tip ***')
    assert.equal(await readFile(stagedPath, 'utf8'), beforeBytes,
      '*** the staged document still exists but its bytes changed ***')
    return { code: flush.errorCode, hookFired: true }
  })

  await suite.check('A15-remoteTip-exact-ref', 'remoteTip\'s parsing accepts only the exact ref, so a non-matching row is "no tip" rather than a wrong SHA', async () => {
    // `git ls-remote` treats its last argument as a TAIL-MATCHING pattern, and `remoteTip()`
    // used to take the first line without checking which ref it came from. That made it
    // disagree with `classifyRemoteTip()`, which compared the ref name exactly — two readings
    // of the same remote, written out twice. Both now call `exactRefTip()`.
    const want = 'users/alice'

    const SHA_A = 'abc123def456789012345678901234567890abcd'
    const SHA_B = 'f'.repeat(40)

    // (a) A row for a DIFFERENT ref must not be taken as the tip. This is the shape a
    //     tail-matching pattern can produce: a longer ref that ends with the requested name.
    const foreign = SHA_A + '\trefs/heads/x/' + want
    assert.equal(exactRefTip(foreign, want).state, 'absent',
      '*** a row for a different ref was not rejected (the tail-match bug) ***')

    // (b) The right sha at the right ref, exactly two fields, is the one well-formed case.
    const good = SHA_A + '\trefs/heads/' + want
    const goodParsed = exactRefTip(good, want)
    assert.equal(goodParsed.state, 'ok', 'the exact row was not accepted: ' + JSON.stringify(goodParsed))
    assert.equal(goodParsed.sha, SHA_A)

    // (c) B7-1: MALFORMED input must fail CLOSED, not be skipped. Each of these used to be
    //     tolerated because the parser took only the first two fields and ignored the rest.
    const malformed = {
      'short id': 'abc123\trefs/heads/' + want,
      'extra field': good + ' trailing-garbage',
      'three fields': good + '\textra',
      'non-refs-heads ref': SHA_A + '\trefs/tags/' + want,
      'no tab, one field': SHA_A,
      'sha not hex': 'z'.repeat(40) + '\trefs/heads/' + want,
    }
    for (const [label, input] of Object.entries(malformed)) {
      const parsed = exactRefTip(input, want)
      assert.equal(parsed.state, 'malformed',
        '*** ' + label + ' was not treated as malformed: ' + JSON.stringify(input) + ' -> ' +
        JSON.stringify(parsed) + ' ***')
    }

    // (d) Garbage lines mixed with a good one must ALSO fail closed — this is the exact case
    //     audit reproduced: 'not-a-row\n' + good used to return good's sha.
    const mixedGoodGarbage = 'not-a-row\n' + good
    assert.equal(exactRefTip(mixedGoodGarbage, want).state, 'malformed',
      '*** a garbage line before the good one was silently ignored ***')
    assert.equal(exactRefTip(good + '\nnot-a-row', want).state, 'malformed',
      '*** a garbage line after the good one was silently ignored ***')

    // (e) Conflicting sha for the same ref is a conflict, not "first one wins".
    const conflict = good + '\n' + SHA_B + '\trefs/heads/' + want
    const conflictParsed = exactRefTip(conflict, want)
    assert.equal(conflictParsed.state, 'conflict',
      '*** two different shas for one ref were resolved silently: ' + JSON.stringify(conflictParsed) + ' ***')

    // (f) The SAME row repeated is not a conflict — harmless duplication is still ok.
    const repeated = good + '\n' + good
    assert.equal(exactRefTip(repeated, want).state, 'ok', 'a repeated identical row was treated as a conflict')

    // (g) Empty output and blank-only output are `absent`, not a crash and not a value.
    assert.equal(exactRefTip('', want).state, 'absent', 'empty output produced something other than absent')
    assert.equal(exactRefTip('\n\n   \n', want).state, 'absent', 'blank-only output produced something other than absent')

    // (g) REAL remote, REAL tail-match shape: create both a branch and a longer branch whose
    //     name ends with it, ask `ls-remote` for the short name, and verify the parser picks
    //     the exact one no matter which row git emits first.
    const area = join(root, 'exact-ref')
    const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
    for (const name of ['users/alice', 'x/users/alice', 'users/alice-extra']) {
      await run('git', ['--git-dir', remote.bare, 'branch', name, 'master'])
    }
    // Asking for the FULL ref returns only that ref — this is why the original tail-match test
    // was vacuous, and a first attempt at making it non-vacuous failed for the same reason:
    // `git ls-remote <repo> refs/heads/users/alice` is an exact match, so there is nothing to
    // interfere. The interference only appears when the argument is the SHORT branch name,
    // which git treats as a tail-matching pattern. That is the query form the old code used,
    // so that is the form under test.
    const out = await run('git', ['ls-remote', '--heads', remote.bare, 'users/alice'])
    assert.equal(out.ok, true, 'ls-remote failed: ' + out.stderr)
    const rows = out.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
    assert.ok(rows.length >= 1, 'the real ls-remote returned nothing, so this proves nothing')

    // B7-3: the earlier version only required rows.length >= 1 and that the target row was
    // present. If the real query happened to return ONLY the target row, the "reject the other
    // rows" loop below iterated zero times and asserted nothing — the test looked like it
    // covered tail-matching while exercising nothing. The interference must be PROVEN present.
    const others = rows.filter((r) => r.split(/\s+/)[1] !== 'refs/heads/users/alice')
    assert.ok(others.length > 0,
      '*** the real query produced no interfering rows, so the rejection loop would be vacuous. '
      + 'rows were: ' + JSON.stringify(rows) + ' ***')

    const picked = exactRefTip(out.stdout, 'users/alice')
    assert.equal(picked.state, 'ok', 'the real remote did not parse to a single tip: ' + JSON.stringify(picked))
    assert.ok(/^[0-9a-f]{40}$/.test(String(picked.sha || '')), 'the real remote produced no tip: ' + JSON.stringify(rows))
    const expectedRow = rows.find((r) => r.split(/\s+/)[1] === 'refs/heads/users/alice')
    assert.equal(picked.sha, expectedRow.split(/\s+/)[0],
      'the parser returned a different sha than the exact ref row holds')

    // Each non-exact row, fed on its own, must be `absent` — the real tail-match shapes from a
    // real remote, not synthetic strings.
    let rejected = 0
    for (const row of others) {
      const one = exactRefTip(row, 'users/alice')
      assert.equal(one.state, 'absent',
        'a non-exact real row was not rejected: ' + JSON.stringify(row) + ' -> ' + JSON.stringify(one))
      rejected += 1
    }
    assert.equal(rejected, others.length, 'not every interfering row was exercised')
    // The counts go into the diagnostic line so the coverage is visible, not inferred.
    suite.log('    A15-remoteTip-exact-ref: rows=' + rows.length + ' interfering=' + others.length +
      ' rejected=' + rejected + ' picked=' + String(picked.sha).slice(0, 8))
    return { picked: String(picked.sha).slice(0, 8), rows: rows.length, rejected }
  })

  await suite.check('A15-differs-path-unreachable', 'the "content differs" branch cannot be entered, so its classifier call is defensive — proven, not assumed', async () => {
    // WHY THIS IS NOT A BEHAVIOUR TEST OF THE unverified BRANCH:
    //
    // I was asked to add a behaviour-level test for the second `classifyRemoteTip` call (the
    // one on the "content differs" path). While building it I found that branch is
    // UNREACHABLE, so such a test is impossible — and writing one anyway would have meant
    // faking the state.
    //
    // The argument, checked below against a real repo rather than reasoned about:
    //   1. `publishKnowledge` writes the candidate with `writeFile`, then `git add`s it.
    //   2. An EMPTY `git diff --cached --name-only` therefore means the bytes on disk equal
    //      the bytes in `baseRev` — for a path present in base. (A path absent from base
    //      stages as a new file, so the diff is non-empty.)
    //   3. The comparison `git show baseRev:<path>` returns exactly those same bytes, so
    //      `identical` is TRUE.
    //   4. `!identical` is only reached when the diff is NON-empty, and the "content differs"
    //      branch is inside `if (staged.stdout.trim() === '')`.
    //
    // So the verdict is: empty-diff implies identical, and !identical implies non-empty diff.
    // The second classifier call is defensive code, not dead code — it is correct to keep it,
    // and a future change that makes the branch reachable would be exercised by it.
    //
    // First attempt note: an earlier probe reported `diffEmpty=true, identical=false` and I
    // nearly wrote a test from it. That was my probe trimming stdout — `git show` without the
    // trailing newline is not equal to the file content. The real code uses untrimmed stdout,
    // which is what this check replicates.
    const area = join(root, 'reach')
    await mkdir(join(area, 'w'), { recursive: true })
    const w = join(area, 'w')
    await run('git', ['init', '--quiet', '-b', 'master'], { cwd: w })
    await mkdir(join(w, 'knowledge'), { recursive: true })
    await writeFile(join(w, 'knowledge', 'a.md'), 'BASE\n', 'utf8')
    await run('git', ['add', '-A'], { cwd: w })
    await run('git', ['-c', 'user.name=a', '-c', 'user.email=a@x', 'commit', '--quiet', '-m', 'base'], { cwd: w })
    const revOut = await run('git', ['rev-parse', 'HEAD'], { cwd: w })
    const baseRev = revOut.stdout.trim()

    const trials = []
    for (const [label, path, content] of [
      ['same bytes, path present', 'knowledge/a.md', 'BASE\n'],
      ['different bytes, path present', 'knowledge/a.md', 'CHANGED\n'],
      ['path absent from base', 'knowledge/b.md', 'NEW\n'],
    ]) {
      await run('git', ['checkout', '--quiet', '--force', baseRev], { cwd: w })
      await writeFile(join(w, path), content, 'utf8')
      await run('git', ['add', '--', path], { cwd: w })
      const staged = await run('git', ['diff', '--cached', '--name-only'], { cwd: w })
      const shown = await run('git', ['show', baseRev + ':' + path], { cwd: w })
      // Same comparison the shipped code makes: UNTRIMMED stdout.
      const identical = shown.ok && shown.stdout === content
      trials.push({ label, diffEmpty: staged.stdout.trim() === '', identical })
    }

    const reachable = trials.filter((t) => t.diffEmpty && !t.identical)
    assert.deepEqual(reachable, [],
      '*** the content-differs branch became reachable: ' + JSON.stringify(reachable) + '. '
      + 'That is not a failure of the code — it means a behaviour test for its unverified '
      + 'branch is now possible and should be written. ***')
    // And the converse must hold, or the argument above is vacuous.
    const same = trials.find((t) => t.label === 'same bytes, path present')
    assert.equal(same.diffEmpty && same.identical, true,
      'the "same bytes" trial did not produce empty-diff + identical, so the premise is wrong')
    return { trials: trials.map((t) => t.label + ':' + (t.diffEmpty ? 'empty' : 'nonempty') + '/' + t.identical) }
  })

  await suite.check('A15-classifier-is-the-single-decision', 'the classifier returns exactly four states and no call site re-derives them', async () => {
    // Structural check: both publish call sites must use the classifier, so a third entry
    // point cannot reappear with its own private `tipNow !== ''` test.
    const source = await readFile(new URL('../src/publish.js', import.meta.url), 'utf8')
    const calls = (source.match(/classifyRemoteTip\(/g) || []).length
    assert.ok(calls >= 3, 'expected the definition plus two call sites, found ' + calls)
    assert.ok(!/liveTip !== '' &&/.test(source), '*** the old empty-means-unknown guard is still present ***')
    assert.ok(!/tipNow !== '' &&/.test(source), '*** the old empty-means-unknown guard is still present ***')
    assert.ok(!/remoteTipNow = tipNow \|\| baseRev/.test(source), '*** remoteTipNow is still fabricated ***')

    // And there must be ONE exact-ref rule, not two readings of the same remote. Both
    // `remoteTip()` and `classifyRemoteTip()` used to parse `ls-remote` output themselves —
    // one taking the first line, the other comparing the ref name — and they disagreed. Now
    // both delegate to `exactRefTip()`, so the count of that name must show the definition
    // plus two uses, and neither function may re-implement the parse inline.
    const exactUses = (source.match(/exactRefTip\(/g) || []).length
    assert.ok(exactUses >= 3, 'expected exactRefTip definition plus two uses, found ' + exactUses)
    assert.ok(/const parsed = exactRefTip\(lsRemote\.stdout, branch\)/.test(source),
      '*** remoteTip no longer delegates to exactRefTip, so the two readings can diverge again ***')
    assert.ok(!/const line = lsRemote\.stdout\.split\('\\n'\).*find\(Boolean\)/.test(source),
      '*** remoteTip is back to taking the first row without checking the ref name ***')
    // B7-1: strictness must not drift back. A tolerant parse would take only the first two
    // fields and return on first match; both shapes must be absent.
    assert.ok(!/const \[sha, ref\] = trimmed\.split\(\/\\s\+\/\)/.test(source),
      '*** exactRefTip is back to taking only the first two fields, which ignores trailing garbage ***')
    const parsed = /export function exactRefTip[\s\S]*?\n}/.exec(source)?.[0] || ''
    for (const state of ["'malformed'", "'conflict'", "'absent'", "'ok'"]) {
      assert.ok(parsed.includes(state), 'exactRefTip no longer reports ' + state)
    }
    return { calls, exactUses }
  })

  await suite.check('A15-flush-keeps-staged', 'end to end: any non-unchanged tip result must not let flush delete the staged document', async () => {
    const area = join(root, 'flush-keeps')
    const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
    const stagingRoot = join(area, 'staging')
    await mkdir(stagingRoot, { recursive: true })
    const cacheDir = join(area, 'publish-cache')
    const reportPath = join(stagingRoot, 'REPORT.md')
    const body = strongDocument('unverified flush')

    const staged1 = await stageEntry({ stagingRoot, content: body, topic: 'unverified flush' })
    assert.equal(staged1.staged, true, 'the setup stage failed')
    const firstFlush = await flushStaged({
      stagingRoot, reportPath, repoUrl: remote.bare, contributor: 'alice', branch: 'users/alice', cacheDir,
    })
    assert.equal((firstFlush.uploaded || []).length, 1, 'the setup flush did not upload: ' + firstFlush.errorCode)

    const staged2 = await stageEntry({ stagingRoot, content: body, topic: 'unverified flush' })
    const stagedPath = String(staged2.path)
    assert.equal(existsSync(stagedPath), true, 'the staged file is not where it was reported: ' + stagedPath)

    const flush = await withTipFailure(() => flushStaged({
      stagingRoot, reportPath, repoUrl: remote.bare, contributor: 'alice', branch: 'users/alice', cacheDir,
    }))

    assert.equal(existsSync(stagedPath), true,
      '*** the staged document was DELETED although the tip was never verified ***')
    assert.equal(flush.ok, false, 'the flush reported ok although the check could not run')
    assert.equal(flush.errorCode, 'tip_unverified', 'expected tip_unverified at the top level, got ' + flush.errorCode)
    assert.equal((flush.uploaded || []).length, 0,
      '*** the unverified duplicate was counted as uploaded, which is what authorises the delete ***')
    const reportText = await readFile(reportPath, 'utf8')
    assert.ok(reportText.includes('tip_unverified'), 'REPORT.md does not name tip_unverified')
    return { code: flush.errorCode, stagedKept: true }
  })
} finally {
  setPublishFaultInjector(null)
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
