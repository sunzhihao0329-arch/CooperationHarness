// Suite 14 — A4-13: the publish comparison base must be a pinned commit, not a mutable ref.
//
// The defect, reproduced by release-owner at roughly 1 in 6 on an idle machine:
//
//   * the clone pulled every branch (`--no-single-branch`), so its own checkout was NOT
//     the target branch;
//   * the inner fetch force-updated `refs/remotes/origin/<branch>` (`+refs/heads/...`);
//   * "nothing staged" was judged against the WORKTREE while "is it already on the branch"
//     read `git show origin/<branch>:<path>` against the TRACKING REF.
//
// When the branch advanced between those two views, a duplicate publish that should have
// been a no-op came back as "nothing staged but the remote content differs" — a hard
// error about correct content.
//
// What this suite pins, and how it avoids being a flake itself:
//
//   * the base is resolved to a commit id (`baseRev`) and every comparison names it;
//   * no public tracking ref is force-updated — the fetch lands in `refs/ch-verify/...`;
//   * a branch that really advanced during the run is reported as `remote_advanced`,
//     which is a DIFFERENT outcome from "the content differs";
//   * a genuine duplicate on an unchanged branch is still a no-op.
//
// The "branch advances mid-run" case cannot be timed from outside, so it is produced
// deterministically by hooking the fault-injection seam (`fetch`) and moving the branch
// from the hook — i.e. the advance happens exactly between the base resolution and the
// comparison. Nothing is randomised.

import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

import {
  assert,
  createSuite,
  scratchDir,
  cleanup,
  makeRemote,
  strongDocument,
  git,
} from './helpers.mjs'
import { publishKnowledge, setPublishFaultInjector } from '../src/publish.js'
import { stageEntry } from '../src/stage.js'
import { flushStaged } from '../src/flush.js'

const suite = createSuite('suite14 A4-13: publish base is a pinned commit')
const root = await scratchDir('s14')
const CANDIDATE = 'knowledge/a413-candidate.md'

async function setup(name) {
  const area = join(root, name)
  const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
  const cacheDir = join(area, 'publish-cache')
  return { area, remote, cacheDir }
}

function publish(env, text, extra = {}) {
  return publishKnowledge({
    repoUrl: env.remote.bare,
    contributor: 'alice',
    branch: 'users/alice',
    cacheDir: env.cacheDir,
    candidates: [{ path: CANDIDATE, text }],
    ...extra,
  })
}

/**
 * Advance the target branch from a SECOND clone, the way another contributor would.
 *
 * `samePathText` is the point of A5-2: the advance must change the SAME path the candidate
 * targets, not merely add an unrelated file. Adding `advance.md` only moves the tip, which
 * any "did the tip move" check catches; overwriting the candidate's own path is what
 * distinguishes "the branch moved" from "someone else put different bytes where I was about
 * to write mine" — and it is exactly the case where reporting `unchanged` would let `flush`
 * delete a staged document whose content is no longer on the remote.
 */
async function advanceBranch(env, text, samePathText = null) {
  const clone = join(env.area, 'advancer-' + Math.random().toString(36).slice(2, 8))
  await git(env.area, ['clone', '--quiet', env.remote.bare, clone])
  await git(clone, ['checkout', '--quiet', '-B', 'users/alice', 'origin/users/alice'])
  await mkdir(join(clone, 'knowledge'), { recursive: true })
  if (samePathText !== null) {
    await writeFile(join(clone, ...CANDIDATE.split('/')), samePathText, 'utf8')
  }
  await writeFile(join(clone, 'knowledge', 'advance.md'), text, 'utf8')
  await git(clone, ['add', '-A'])
  const commit = await git(clone, ['commit', '--quiet', '-m', 'advance'])
  assert.equal(commit.ok, true, 'could not advance the branch: ' + commit.stderr)
  const push = await git(clone, ['push', '--quiet', 'origin', 'users/alice'])
  assert.equal(push.ok, true, 'could not push the advance: ' + push.stderr)
}

/** Every ref in the bare repository, so a force-updated tracking ref would be visible. */
function remoteRefs(bare) {
  return new Promise((resolve) => {
    const out = execFileSync('git', ['--git-dir', bare, 'for-each-ref', '--format=%(refname) %(objectname)'], {
      encoding: 'utf8',
    })
    resolve(out.trim().split('\n').filter(Boolean).sort())
  })
}

try {
  await suite.check('A14-base-pinned', 'every publish reports the commit it compared against, and the worktree was at that commit', async () => {
    const env = await setup('pinned')
    const first = await publish(env, strongDocument('A4-13 基线'))
    assert.equal(first.pushed, true, 'the first publish did not land: ' + first.errorCode + ' / ' + first.error)

    const second = await publish(env, strongDocument('A4-13 基线'))
    assert.equal(second.unchanged, true, 'the duplicate publish was not detected as unchanged: ' + second.errorCode)
    assert.ok(/^[0-9a-f]{40}$/.test(String(second.baseRev || '')),
      'the report does not name the base commit it compared against: ' + JSON.stringify(second.baseRev))
    return { first: String(first.baseRev).slice(0, 8), second: String(second.baseRev).slice(0, 8) }
  })

  await suite.check('A14-no-force-update', 'no public tracking ref is created or force-updated by a publish', async () => {
    const env = await setup('noforce')
    const before = await remoteRefs(env.remote.bare)
    const report = await publish(env, strongDocument('A4-13 不强制改写'))
    assert.equal(report.pushed, true, 'publish failed: ' + report.errorCode + ' / ' + report.error)

    // The bare repo gains only its real branch. A `refs/remotes/...` or `refs/ch-verify/...`
    // entry would mean the run leaked its private refs into the remote; a changed hash on
    // an existing ref would mean something was rewritten.
    const after = await remoteRefs(env.remote.bare)
    const added = after.filter((line) => !before.includes(line))
    const removed = before.filter((line) => !after.some((entry) => entry.split(' ')[0] === line.split(' ')[0]))
    assert.deepEqual(removed, [], 'a ref disappeared from the remote: ' + removed.join(', '))
    // Only the branch itself is expected. This environment also runs `git-ai`, which
    // attaches `refs/notes/ai` to a commit on push — that is the surrounding tooling, not
    // this code, and it is named here so the exclusion is visible rather than silent.
    const TOOLCHAIN_REFS = /^refs\/notes\//
    const unexpected = added.filter((line) => {
      const name = line.split(' ')[0]
      return !/^refs\/heads\/users\/alice$/.test(name) && !TOOLCHAIN_REFS.test(name)
    })
    assert.deepEqual(unexpected, [], 'the publish created refs it should not have: ' + unexpected.join(', '))
    // And specifically: this code must never write its private verify refs into the remote.
    const leaked = added.filter((line) => /refs\/ch-verify\//.test(line))
    assert.deepEqual(leaked, [], '*** the private verification refs leaked into the remote ***: ' + leaked.join(', '))
    const trackingRewrites = added.filter((line) => /^refs\/remotes\//.test(line))
    assert.deepEqual(trackingRewrites, [], '*** a remote-tracking ref was written into the remote ***: ' + trackingRewrites.join(', '))

    // A5-3: this used to be `assert.ok(!existsSync(...) || true)`, which is always true and
    // therefore asserts nothing. Replaced with a real claim: the publish reported a base
    // commit, and that commit is still resolvable in the remote afterwards.
    assert.ok(/^[0-9a-f]{40}$/.test(String(report.baseRev || '')), 'the report names no base commit')
    const stillThere = execFileSync('git', ['--git-dir', env.remote.bare, 'cat-file', '-e', report.baseRev + '^{commit}'], {
      encoding: 'utf8',
    })
    assert.equal(String(stillThere).trim(), '', 'the base commit is not an object in the remote')
    return { added: added.map((l) => l.split(' ')[0]), baseRev: String(report.baseRev).slice(0, 8) }
  })

  await suite.check('A14-remote-advanced', 'a branch that advances mid-run is reported as remote_advanced, NOT as a content difference', async () => {
    const env = await setup('advanced')
    const body = strongDocument('A4-13 中途前进')
    const first = await publish(env, body)
    assert.equal(first.pushed, true, 'the first publish did not land: ' + first.error)

    // Deterministically move the branch between the base resolution and the comparison:
    // the `base-pinned` hook fires exactly once, right after `baseRev` was resolved for
    // this run, so the advance lands inside the A4-13 window.
    // A5-2: the other clone rewrites the SAME path to different content, then pushes.
    // That is the case where a stale `unchanged` would let flush delete a staged document
    // whose bytes are no longer on the remote.
    const CONTENT_B = strongDocument('A4-13 中途前进 B 版本')
    assert.notEqual(CONTENT_B, body, 'fixture bug: B must differ from the published A')
    let advanced = false
    setPublishFaultInjector(async (point) => {
      if (point === 'base-pinned' && !advanced) {
        advanced = true
        await advanceBranch(env, 'advanced mid-run\n', CONTENT_B)
      }
      return null
    })
    let second
    try {
      second = await publish(env, body)
    } finally {
      setPublishFaultInjector(null)
    }

    assert.equal(advanced, true, 'the advance hook never fired, so this check proved nothing')
    assert.equal(second.pushed, false, 'the publish pushed onto a branch it had not validated')

    // A5-2: the strict assertion. This path MUST be remote_advanced — the previous version
    // accepted `pushed`/`unchanged` as well, so a missed advance passed silently.
    assert.equal(second.unchanged, false, '*** reported unchanged although the same path was overwritten remotely ***')
    assert.equal(second.errorCode, 'remote_advanced',
      'expected remote_advanced, got ' + second.errorCode + ': ' + String(second.error || ''))
    assert.equal(second.remoteAdvanced, true, 'remote_advanced is not flagged on the report')
    assert.ok(/^[0-9a-f]{40}$/.test(String(second.baseRevAtStart || '')), 'the base at start is not a commit id')
    assert.ok(/^[0-9a-f]{40}$/.test(String(second.remoteTipNow || '')), 'the new tip is not a commit id')
    assert.notEqual(second.baseRevAtStart, second.remoteTipNow, 'the two commits are the same, so nothing advanced')
    assert.ok(!/nothing staged but the remote content differs/.test(String(second.error || '')),
      '*** the A4-13 symptom is still produced ***')
    return { code: second.errorCode, advancedTo: String(second.remoteTipNow).slice(0, 8) }
  })

  await suite.check('A14-still-idempotent', 'a genuine duplicate on an UNCHANGED branch is still a no-op, three times in a row', async () => {
    const env = await setup('idempotent')
    const body = strongDocument('A4-13 幂等')
    const first = await publish(env, body)
    assert.equal(first.pushed, true, 'the first publish did not land: ' + first.error)
    const outcomes = []
    for (let i = 0; i < 3; i += 1) {
      const again = await publish(env, body)
      outcomes.push({ pushed: again.pushed, unchanged: again.unchanged, code: again.errorCode })
      assert.equal(again.unchanged, true, 'repeat ' + (i + 1) + ' was not a no-op: ' + again.errorCode + ' / ' + again.error)
      assert.equal(again.pushed, false, 'repeat ' + (i + 1) + ' pushed a second time')
    }
    return { outcomes }
  })

  await suite.check('A14-advance-then-publish-again', 'after the advance is noticed, a fresh publish against the new tip succeeds', async () => {
    const env = await setup('retry')
    const body = strongDocument('A4-13 重试')
    assert.equal((await publish(env, body)).pushed, true)
    await advanceBranch(env, 'advanced before retry\n')
    // No hook this time: the branch moved between runs, which must simply work.
    const retry = await publish(env, body)
    assert.equal(retry.pushed === true || retry.unchanged === true, true,
      'a publish after an external advance failed: ' + retry.errorCode + ' / ' + retry.error)
    assert.ok(/^[0-9a-f]{40}$/.test(String(retry.baseRev || '')), 'the retry did not report a base commit')
    return { code: retry.errorCode || (retry.pushed ? 'pushed' : 'unchanged') }
  })

  await suite.check('A14-flush-keeps-staged', 'A5-1 end to end: when the same path is overwritten remotely mid-flush, the staged file is NOT deleted', async () => {
    // The dangerous consequence, asserted where it would actually hurt. `flushStaged`
    // deletes a staged document when publish reports `unchanged` — it treats "already on the
    // branch" as "done". If the branch changed under the run, that deletion destroys the
    // only local copy of content the remote does not hold. So: stage a document, publish it
    // once, stage the same document again, and while the second flush is comparing, have
    // another clone overwrite the same path and push. The staged file must survive.
    const area = join(root, 'flush-keeps')
    const remote = await makeRemote(area, { '.agent/knowledge/seed.md': strongDocument('Seed') })
    const stagingRoot = join(area, 'staging')
    await mkdir(stagingRoot, { recursive: true })
    const cacheDir = join(area, 'publish-cache')
    const body = strongDocument('A5-1 flush 保留暂存')

    // First stage + flush: lands on the branch.
    await stageEntry({ stagingRoot, content: body, topic: 'flush keeps staged' })
    const firstFlush = await flushStaged({
      stagingRoot, reportPath: join(stagingRoot, 'REPORT.md'), repoUrl: remote.bare,
      contributor: 'alice', branch: 'users/alice', cacheDir,
    })
    assert.equal((firstFlush.uploaded || []).length, 1, 'the setup flush did not upload: ' + firstFlush.errorCode)

    // Stage the same content again, so the second flush takes the duplicate path.
    const second = await stageEntry({ stagingRoot, content: body, topic: 'flush keeps staged' })
    assert.equal(second.staged, true, 'the second stage failed: ' + second.error)
    // `stageEntry` reports an absolute path; join nothing onto it.
    const stagedPath = String(second.path)
    assert.equal(existsSync(stagedPath), true, 'the staged file is not where it was reported: ' + stagedPath)
    // Snapshot the actual staged bytes (frontmatter included) so "unchanged" means unchanged
    // rather than "still present, possibly rewritten".
    const stagedBytesBefore = await readFile(stagedPath, 'utf8')

    // Mid-run, another clone overwrites the SAME path with different content and pushes.
    let fired = false
    setPublishFaultInjector(async (point) => {
      if (point === 'base-pinned' && !fired) {
        fired = true
        await advanceBranch(
          { area, remote },
          'advanced during flush\n',
          strongDocument('A5-1 flush B 版本'),
        )
      }
      return null
    })
    let flush
    try {
      flush = await flushStaged({
        stagingRoot, reportPath: join(stagingRoot, 'REPORT.md'), repoUrl: remote.bare,
        contributor: 'alice', branch: 'users/alice', cacheDir,
      })
    } finally {
      setPublishFaultInjector(null)
    }

    assert.equal(fired, true, 'the advance hook never fired, so this check proved nothing')
    assert.equal(existsSync(stagedPath), true,
      '*** the staged document was DELETED although the remote was overwritten with different content ***')
    assert.equal(flush.ok, false, 'the flush reported success although the publish did not settle')
    assert.ok(flush.errorCode, 'the flush has no errorCode: ' + JSON.stringify(flush.errorCode))
    assert.notEqual(flush.errorCode, null, '*** errorCode is null on a not-settled flush ***')

    // Asserting "the local file still exists" is not enough: the whole point is that the
    // REMOTE now holds someone else's bytes for the same path. Read them back from the branch
    // and require them to be B — otherwise the staged copy would legitimately be redundant and
    // the check would be defending nothing. Read through a second clone so what is inspected
    // is what a reader of the branch would actually see.
    const contentB = strongDocument('A5-1 flush B 版本')
    const reader = join(area, 'reader-' + Math.random().toString(36).slice(2, 8))
    await git(area, ['clone', '--quiet', remote.bare, reader])
    const onBranch = await git(reader, ['show', 'origin/users/alice:' + CANDIDATE])
    assert.equal(onBranch.ok, true, 'could not read the candidate path back from the branch: ' + onBranch.stderr)
    assert.equal(onBranch.stdout, contentB,
      '*** the remote does not hold the other contributor\'s bytes, so this check proves nothing ***')
    assert.notEqual(onBranch.stdout, body, 'the remote still holds OUR content, so nothing was overwritten')
    // And the staged bytes are untouched, not merely present. Snapshot them AFTER staging:
    // `stageEntry` writes frontmatter, so the file on disk is not the raw `body` and comparing
    // against `body` would fail for a reason that has nothing to do with this check.
    assert.equal(await readFile(stagedPath, 'utf8'), stagedBytesBefore,
      '*** the staged document still exists but its bytes changed ***')

    // The report must not claim the duplicate check ran. `unchangedChecked` lives on the
    // publish report; `flush` does not surface it, so asserting `flush.unchangedChecked` here
    // would be vacuously true and prove nothing. What flush DOES expose is the consequence:
    // nothing was counted as uploaded (that count is what authorises the delete), the verdict
    // is the named refusal, and the publish-level flag is asserted in suite15 where it exists.
    assert.equal((flush.uploaded || []).length, 0,
      '*** an unverified duplicate was counted as uploaded, which is what authorises the delete ***')
    assert.equal(flush.errorCode, 'remote_advanced',
      'expected remote_advanced for a branch that really moved, got ' + flush.errorCode)
    return { flushed: flush.errorCode, stagedKept: true, remoteHolds: 'B' }
  })
} finally {
  setPublishFaultInjector(null)
  await cleanup(root)
}

process.exitCode = suite.finish().failed === 0 ? 0 : 1
