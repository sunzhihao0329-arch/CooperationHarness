// Nightly flush: score staged documents, upload the passing ones, and write a
// local report. Failures keep the document staged so the next run retries it,
// and credential problems are surfaced distinctly because only the user can fix them.
//
// Rules this file holds itself to:
//
//   * Filter first, group second. Documents below the floor are removed from
//     consideration *before* grouping, so a low-scoring document can never drag a
//     good one into quarantine. Grouping happens on the complete destination path
//     and a group with more than one member is quarantined as a whole — attributing
//     the conflict to whichever document happened to be visited first would be an
//     accident of iteration order.
//   * `verdictFor` is the only place that decides ok / partial / error. There is no
//     second path that can produce a different answer for the same facts.
//   * Every return path releases the staging lock and folds the result in. A
//     release failure is not a detail: the next stage and flush will refuse to run,
//     so it is reported in the JSON, in REPORT.md, with the lock path.
//   * A publish that succeeded but could not clean up after itself is still a
//     success for upload purposes (the commit is real), but the flush result is not
//     ok and says so with the leftover path.

import { writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readFile, rename, rm } from 'node:fs/promises'

import { deterministicChecks, bandFor, parseFrontmatter } from './knowledge.js'
import { fingerprintOf, listStaged, removeStaged, slugFor } from './stage.js'
import { publishKnowledge } from './publish.js'
import { findSimilarNames } from './dedupe.js'
import { acquireLock, stagingLockPath } from './lock.js'
import { recoveryAdvice } from './errors.js'

/**
 * Nightly upload threshold. Lower than the manual publish floor by design:
 * automatic captures are reviewed by the maintainer on the contributor branch,
 * so a 40-59 document uploads as "pending review" instead of blocking.
 * Below this the document stays local and never leaves the machine.
 */
export const FLUSH_UPLOAD_SCORE = 40

/** The quarantine ledger lives beside the staging days. */
export function quarantinePathFor(stagingRoot) {
  return join(String(stagingRoot), '.quarantine.json')
}

/** Phrases that mean the user must act, not just wait for a retry. */
const CREDENTIAL_MARKERS = [
  'authentication failed',
  'could not read username',
  'could not read password',
  'invalid username or password',
  'permission denied',
  'access denied',
  '403',
  '401',
  'terminal prompts disabled',
]

function looksLikeCredentialProblem(message) {
  const text = String(message || '').toLowerCase()
  return CREDENTIAL_MARKERS.some((marker) => text.includes(marker))
}

/**
 * Deterministic pre-score used when no model opinion is available.
 * Returns a 0-70 total consistent with knowledge_score's scale.
 *
 * This scores a document that is ready to publish, not a raw capture. The shape
 * checks exist to catch entries that skill discovery would skip; a document built
 * by toSkillDocument already carries the frontmatter and the `ch-` prefix those
 * checks look for, so they pass on their own merits instead of deducting a fixed
 * penalty from every candidate.
 *
 * `options.name` is the name the document will be published under, used by the
 * prefix check. It is not inferred from the body.
 */
export function autoScore(text, options = {}) {
  const content = String(text || '')
  const fm = parseFrontmatter(content)
  const body = fm.present ? fm.body : content
  const name = typeof options.name === 'string' && options.name !== ''
    ? options.name
    : (fm.data && fm.data.name) || 'staged'
  const entry = {
    name,
    path: '/' + name + '.md',
    size: Buffer.byteLength(content, 'utf8'),
    shape: 'flat',
  }
  const checks = deterministicChecks(entry, content)
  const deterministic = Math.max(0, 20 + checks.rulePenalty)

  // Judgement proxy: structural signals a human reviewer would reward. These are
  // read from the body, since frontmatter is generated rather than authored.
  const hasHeading = /^#{1,3}\s+\S/m.test(body)
  const hasCode = /```|^\s{4}\S|\$ \w|hdc |adb |git /m.test(body)
  const hasSteps = /^(\d+\.|[-*])\s+\S/m.test(body)
  const hasCause = /根因|原因|因为|导致|原因|root cause|caused by/i.test(body)
  const hasFix = /修复|解决|改为|替换|fix|solution/i.test(body)
  const hasEvidence = /日志|log|trace|报错|error|实测|验证/i.test(body)
  const lengthOk = body.length >= 500
  const signals = [hasHeading, hasCode, hasSteps, hasCause, hasFix, hasEvidence, lengthOk]
  const judgement = Math.round((signals.filter(Boolean).length / signals.length) * 50)

  return {
    deterministic,
    judgement,
    total: Math.min(70, deterministic + judgement),
    signals: {
      hasHeading, hasCode, hasSteps, hasCause, hasFix, hasEvidence, lengthOk,
    },
    flags: checks.flags.map((flag) => flag.id),
  }
}

function yamlSafe(value) {
  return String(value).replace(/\s+/g, ' ').trim()
}

/**
 * Give a staged document the frontmatter the skill discovery mechanism needs.
 * `score` may be null while the document is being drafted for scoring; the field is
 * omitted rather than written as 0, so a published file never claims a score it was
 * not evaluated against.
 */
export function toSkillDocument(entry, score, contributor) {
  const slug = slugFor(entry.topic || entry.name.replace(/\.md$/, ''))
  const name = 'ch-' + slug
  const existing = parseFrontmatter(entry.body)
  const body = existing.present ? existing.body : entry.body

  // Describe the document by its own heading rather than by the staging topic.
  // The topic is a slug, usually English, and a description built from it matches
  // nothing a Chinese-speaking user would type.
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || ''
  const description = yamlSafe(
    heading ||
      (entry.topic
        ? '沉淀：' + entry.topic
        : '会话沉淀：' + new Date(entry.stagedAt || Date.now()).toISOString().slice(0, 10)),
  )
  const scoreLine = Number.isFinite(score) ? 'score: ' + score + '\n' : ''
  return {
    name,
    content:
      '---\n' +
      'name: ' + name + '\n' +
      'description: ' + description + '\n' +
      'scored_by: automatic\n' +
      scoreLine +
      (contributor ? 'contributor: ' + yamlSafe(contributor) + '\n' : '') +
      '---\n\n' +
      body.replace(/^\uFEFF/, '').trimEnd() +
      '\n',
    description,
  }
}

/**
 * The single place ok / partial / error is decided.
 *
 *   error   — nothing could be uploaded, or the run could not read what it needs.
 *   partial — the run did real work but something is not fully settled: uploads
 *             still pending retry, integration cleanup left behind, a lock that
 *             could not be released.
 *   ok      — everything the run intended to do, it did.
 */
/**
 * Problems that mean the run could not do its job at all, as opposed to a problem
 * found after the job was done (a leftover directory the real content no longer
 * needs, a lock that could not be cleared). The distinction is what separates
 * `error` from `partial`; without it every cleanup failure would erase the fact
 * that the uploads succeeded.
 */
const FATAL_PROBLEM_CODES = new Set([
  'staging_read_failed',
  'quarantine_corrupt',
  'lock_timeout',
  'recovery_required',
  'flush_failed',
])

export function verdictFor(problems, succeeded, outstanding, options = {}) {
  const list = Array.isArray(problems) ? problems : []
  const fatal = list.filter((problem) => FATAL_PROBLEM_CODES.has(String(problem && problem.code)))
  if (fatal.length > 0) {
    return {
      status: 'error',
      ok: false,
      problemCount: list.length,
      fatalCount: fatal.length,
      succeeded: succeeded || 0,
      outstanding: outstanding || 0,
    }
  }
  const pending = Number(outstanding) || 0
  // A non-fatal problem found after real work, or work still outstanding, leaves the
  // run partial: something happened, and something is still owed to the user.
  if (list.length > 0 || pending > 0) {
    return {
      status: 'partial',
      ok: false,
      problemCount: list.length,
      fatalCount: 0,
      succeeded: succeeded || 0,
      outstanding: pending,
    }
  }
  // A caller may insist that a specific settling problem is not acceptable even with
  // nothing left outstanding (used for the lock-release case).
  if (options.forcePartial === true) {
    return { status: 'partial', ok: false, problemCount: 0, fatalCount: 0, succeeded: succeeded || 0, outstanding: 0 }
  }
  return { status: 'ok', ok: true, problemCount: 0, fatalCount: 0, succeeded: succeeded || 0, outstanding: 0 }
}

async function readQuarantine(path) {
  if (!existsSync(path)) return { ok: true, state: 'absent', items: [] }
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    return { ok: false, state: 'unreadable', error: String(error.message || error), items: [] }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, state: 'corrupt', error: String(error.message || error), items: [] }
  }
  if (!parsed || !Array.isArray(parsed.quarantined)) {
    return { ok: false, state: 'corrupt', error: 'quarantine ledger has no "quarantined" array', items: [] }
  }
  return { ok: true, state: 'present', items: parsed.quarantined }
}

/**
 * Record the groups quarantined by this run on top of the previous ledger.
 *
 * The previous entries are kept: the ledger is the record of what was set aside,
 * and dropping history would let the same conflict be silently forgotten. A ledger
 * that cannot be parsed is never rewritten — that would erase the record — the run
 * stops with `quarantine_corrupt` instead.
 */
async function appendQuarantine(path, previousItems, groups, now) {
  const merged = [
    ...previousItems,
    ...groups.map((group) => ({
      path: group.targetPath,
      at: now.toISOString(),
      members: group.members.map((member) => ({
        name: member.entry.name,
        stagedPath: member.entry.path,
        score: member.score,
      })),
      reason: 'several staged documents resolve to the same destination path',
    })),
  ]
  const body = JSON.stringify({ version: 1, quarantined: merged }, null, 2) + '\n'
  const temporary = String(path) + '.tmp-' + process.pid + '-' + Date.now()
  await writeFile(temporary, body, 'utf8')
  await rename(temporary, path)
  return merged
}

function reportText(result) {
  const lines = []
  lines.push('# 知识沉淀日报 ' + result.day)
  lines.push('')
  lines.push('生成时间：' + result.finishedAt)
  lines.push('')
  lines.push('总体状态：**' + String(result.status || 'unknown') + '**' + (result.ok ? '' : '（不是 ok，请读下面的“需要你处理”）'))
  lines.push('')
  lines.push('## 概览')
  lines.push('')
  lines.push('| 项 | 数量 |')
  lines.push('|---|---|')
  lines.push('| 读取暂存 | ' + result.stagedCount + ' |')
  lines.push('| 上传成功 | ' + result.uploaded.length + ' |')
  lines.push('| 未达门槛（保留本地） | ' + result.rejected.length + ' |')
  lines.push('| 上传失败（保留重试） | ' + result.failed.length + ' |')
  lines.push('| 整组隔离（目标路径冲突） | ' + result.quarantined.length + ' |')
  lines.push('| 疑似已有同主题 | ' + result.possibleDuplicates.length + ' |')
  lines.push('')

  // The historical ledger is always shown, even when nothing was staged this run:
  // an empty staging area is exactly when a reader would otherwise conclude that
  // nothing was ever set aside.
  lines.push('## 历史整组隔离记录（累计）')
  lines.push('')
  if (Array.isArray(result.previousQuarantine) && result.previousQuarantine.length > 0) {
    lines.push('| 目标路径 | 时间 | 成员 |')
    lines.push('|---|---|---|')
    for (const item of result.previousQuarantine) {
      const members = (item.members || []).map((m) => m.name).join(', ')
      lines.push('| ' + (item.path || '') + ' | ' + (item.at || '') + ' | ' + members + ' |')
    }
  } else {
    lines.push('（暂无）')
  }
  lines.push('')

  if (result.quarantined.length > 0) {
    lines.push('## 本次整组隔离')
    lines.push('')
    lines.push('同一目标路径上的所有候选都被隔离，没有任何一份被上传。路径冲突说明文件名无法区分它们，')
    lines.push('需要人工看过后分别改名重传。')
    lines.push('')
    for (const group of result.quarantined) {
      lines.push('- `' + group.targetPath + '`：' + group.members.map((m) => m.name).join(', '))
    }
    lines.push('')
  }

  if (result.possibleDuplicates.length > 0) {
    lines.push('## 疑似已有同主题')
    lines.push('')
    lines.push('这些条目与本地知识库里已有条目的名字重叠，可能是同一主题的另一种写法。')
    lines.push('**已照常上传**——只有人能区分「换个说法」和「另一个方面」，夜间任务没有人可问。')
    lines.push('')
    lines.push('| 本次主题 | 已有条目 | 重叠原因 |')
    lines.push('|---|---|---|')
    for (const item of result.possibleDuplicates) {
      for (const hit of item.similarTo) {
        lines.push('| ' + item.topic + ' | ' + hit.name + ' | ' + hit.reason + ' |')
      }
    }
    lines.push('')
  }

  if (result.uploaded.length > 0) {
    lines.push('## 已上传')
    lines.push('')
    lines.push('| 主题 | 分值 | 判定 | 远端路径 | commit |')
    lines.push('|---|---|---|---|---|')
    for (const item of result.uploaded) {
      lines.push(
        '| ' + item.topic + ' | ' + item.score + ' | ' + item.band + ' | ' + item.path + ' | ' +
          (item.commit || '（已在远端）') + ' |',
      )
    }
    lines.push('')
  }

  if (result.rejected.length > 0) {
    lines.push('## 未达门槛（仅保存在本地暂存区）')
    lines.push('')
    lines.push('| 主题 | 分值 | 原因 |')
    lines.push('|---|---|---|')
    for (const item of result.rejected) {
      lines.push('| ' + item.topic + ' | ' + item.score + ' | ' + item.reason + ' |')
    }
    lines.push('')
  }

  if (result.failed.length > 0) {
    lines.push('## 上传失败（将在下次重试）')
    lines.push('')
    lines.push('| 主题 | 分值 | 原因 |')
    lines.push('|---|---|---|')
    for (const item of result.failed) {
      lines.push('| ' + item.topic + ' | ' + item.score + ' | ' + item.error + ' |')
    }
    lines.push('')
  }

  const needsHuman = []
  if (result.lockReleaseFailed) {
    needsHuman.push(
      '**锁没有释放（lock_release_failed）**：锁路径 `' + (result.lockPath || '') + '`。' +
        '在它消失之前，knowledge_stage 与 knowledge_flush 都会拒绝运行。确认没有别的同步在跑之后手工删除它。',
    )
  }
  if (result.cleanupProblems && result.cleanupProblems.length > 0) {
    for (const problem of result.cleanupProblems) {
      needsHuman.push(
        '**上传成功但收尾没完成（' + problem.step + '）**：残留路径 `' + (problem.path || '') + '`。' +
          '原因：' + (problem.reason || '') + '。内容已经在远端，这个目录确认无用后可以手工删除。',
      )
    }
  }
  if (result.status === 'error') {
    needsHuman.push(
      '**本次没有完成（' + (result.errorCode || 'error') + '）**：' +
        String(result.error || '') +
        (result.lockPath ? ' 锁路径 `' + result.lockPath + '`。' : ''),
    )
  } else if (Array.isArray(result.problems) && result.problems.length > 0) {
    // B3'': a non-fatal problem still has to reach the file on disk.
    //
    // This block used to fire only for `status === 'error'`. A failed upload is
    // `partial`, not `error`, so the very failure a person needs to read left REPORT.md
    // with no code and no reason in it — the JSON said `clone_failed`, the report said
    // nothing, and anyone looking only at the report had no starting point. Every
    // problem is now listed with its code, its path and its reason.
    for (const problem of result.problems) {
      needsHuman.push(
        '**' + (problem.code || 'problem') + '**：' + (problem.reason || '') +
          (problem.path ? ' 路径 `' + problem.path + '`。' : ''),
      )
    }
  }
  if (result.credentialProblem) {
    needsHuman.push(
      '**GitCode 凭据或权限有问题**，自动重试无法解决。请在本机执行一次 ' +
        '`git clone https://gitcode.com/Daniel_s/CooperationHarness.git`，按提示登录后内容会在下次自动上传。',
    )
  }
  if (result.stagingReadFailed) {
    needsHuman.push(
      '**暂存区读不全（staging_read_failed）**：`' + (result.stagingReadPath || '') + '`。' +
        '本次没有上传也没有删除任何东西，因为按残缺的列表处理会把读不到的文件当作已处理。',
    )
  }
  if (result.quarantined.length > 0) {
    needsHuman.push(
      '**' + result.quarantined.length + ' 组暂存文档目标路径冲突，本次一组都没有上传（' +
        result.quarantined.reduce((n, g) => n + g.members.length, 0) + ' 份）**：' +
        result.quarantined.map((g) => '`' + g.targetPath + '`').join('、') +
        '。请分别改名后重传。',
    )
  }
  if (result.quarantineCorrupt) {
    needsHuman.push(
      '**隔离台账损坏（quarantine_corrupt）**：`' + (result.quarantinePath || '') + '`。' +
        '文件原样保留、没有重写，需要人工检查后决定。',
    )
  }
  if (needsHuman.length > 0) {
    lines.push('## ⚠ 需要你处理')
    lines.push('')
    for (const line of needsHuman) lines.push('- ' + line)
    lines.push('')
  }

  return lines.join('\n')
}

async function writeReport(result, reportPath) {
  const text = reportText(result)
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, text, 'utf8')
  result.report = text
  return text
}

/**
 * Run one flush: read the staging area, score, upload what passes, write a report.
 * Credential failures are reported separately because they need user action.
 */
export async function flushStaged(options) {
  const {
    stagingRoot,
    reportPath,
    repoUrl,
    contributor,
    branch,
    cacheDir,
    // Names this installation can see. Used only to describe a candidate as a
    // possible restatement; never to block an upload.
    existingNames = [],
    now = new Date(),
    dryRun = false,
    lockWaitMs,
    lockStaleAfterMs,
    quarantinePath = quarantinePathFor(stagingRoot),
  } = options

  const result = {
    action: 'knowledge_flush',
    stagingRoot,
    reportPath,
    day: now.toISOString().slice(0, 10),
    finishedAt: now.toISOString(),
    ok: false,
    status: 'error',
    stagedCount: 0,
    uploaded: [],
    rejected: [],
    failed: [],
    quarantined: [],
    possibleDuplicates: [],
    previousQuarantine: [],
    credentialProblem: false,
    cleanupProblems: [],
    lockReleaseFailed: false,
    lockPath: stagingLockPath(stagingRoot),
    error: null,
    errorCode: null,
  }

  const lockPath = stagingLockPath(stagingRoot)
  const acquired = await acquireLock(lockPath, {
    owner: { purpose: 'knowledge_flush' },
    resource: stagingRoot,
    protectedResources: [quarantinePath, reportPath, cacheDir],
    ...(Number.isFinite(lockWaitMs) ? { waitMs: lockWaitMs } : {}),
    ...(Number.isFinite(lockStaleAfterMs) ? { staleAfterMs: lockStaleAfterMs } : {}),
  })

  /**
   * The one exit. It releases the lock first and then renders the report, so a
   * release failure is present in both the JSON and REPORT.md — a report rendered
   * before the release could not mention it.
   */
  const finish = async () => {
    if (acquired.ok && !acquired.handle.released) {
      const released = await acquired.handle.release()
      if (!released.released) {
        // B1': the lock at that path is no longer this run's, so it was left alone.
        // Report it under its own code — it is a not-released outcome, not a failure
        // somebody has to repair.
        const code = released.code === 'lock_release_skip_not_owner'
          ? 'lock_release_skip_not_owner'
          : 'lock_release_failed'
        result.lockReleaseFailed = true
        result.lockPath = released.lockPath || lockPath
        result.lockReleaseError = released.error || null
        if (released.lockState) result.lockState = released.lockState
        if (released.holder) result.lockHolder = released.holder
        result.problems.push({
          code,
          path: result.lockPath,
          reason: released.error || 'the lock could not be released',
        })
        result.advice = recoveryAdvice(code)
      }
    }
    // A run that had eligible documents but uploaded none of them is always owed an
    // explanation. If nothing already explains it, say so explicitly instead of letting
    // `failed`/`rejected`/`quarantined` silently read as "nothing to do".
    const eligible = result.eligibleCount || 0
    if (eligible > 0 && result.uploaded.length === 0 && result.failed.length === 0 &&
        result.quarantined.length === 0 && result.problems.length === 0) {
      result.problems.push({
        code: 'nothing_uploaded',
        path: null,
        reason: eligible + ' eligible document(s) were neither uploaded, failed, rejected nor quarantined',
      })
    }

    const verdict = verdictFor(result.problems, result.uploaded.length, result.outstanding)
    result.ok = verdict.ok
    result.status = verdict.status
    if (!result.errorCode && result.problems.length > 0) {
      result.errorCode = result.problems[0].code
    }
    if (!result.error && result.problems.length > 0) {
      result.error = result.problems.map((p) => p.code + ': ' + (p.reason || p.path)).join('; ')
    }
    try {
      await writeReport(result, reportPath)
    } catch (error) {
      result.reportWriteError = String(error.message || error)
    }
    delete result.problemsInternal
    return result
  }

  result.problems = []
  result.outstanding = 0

  if (!acquired.ok) {
    result.problems.push({
      code: acquired.code,
      path: acquired.details?.lockPath || lockPath,
      reason: acquired.message,
    })
    result.errorCode = acquired.code
    result.error = acquired.message
    result.recoveryRequired = acquired.recoveryRequired
    result.advice = recoveryAdvice(acquired.code, acquired.details || {})
    // Nothing was read or written; render the (empty) report and return.
    return await finish()
  }

  try {
    // ---------------------------------------------------------------- read
    const listed = await listStaged(stagingRoot)
    if (!listed.ok) {
      result.stagingReadFailed = true
      result.stagingReadPath = listed.path
      result.problems.push({
        code: 'staging_read_failed',
        path: listed.path,
        reason: listed.error,
      })
      result.errorCode = 'staging_read_failed'
      result.error = 'cannot read the staging area: ' + listed.error
      result.advice = recoveryAdvice('staging_read_failed')
      result.verdictNote = 'nothing was uploaded or deleted'
      return await finish()
    }
    const entries = listed.entries
    result.stagedCount = entries.length

    // ---------------------------------------------------------------- ledger
    const ledger = await readQuarantine(quarantinePath)
    result.quarantinePath = quarantinePath
    if (!ledger.ok) {
      result.quarantineCorrupt = true
      result.problems.push({
        code: 'quarantine_corrupt',
        path: quarantinePath,
        reason: ledger.error,
      })
      result.errorCode = 'quarantine_corrupt'
      result.error = 'the quarantine ledger cannot be used: ' + ledger.error
      result.advice = recoveryAdvice('quarantine_corrupt')
      return await finish()
    }
    result.previousQuarantine = ledger.items

    if (entries.length === 0) {
      // Nothing staged is a legitimate ok; the report still carries the history.
      return await finish()
    }

    // ---------------------------------------------------------------- score
    const scoredEntries = []
    for (const entry of entries) {
      const label = entry.topic || entry.name
      // Build the document first, then score it. Scoring the raw capture penalised
      // exactly the defects that toSkillDocument fixes: a staged body has had its
      // frontmatter stripped by listStaged, so a shape check saw "no frontmatter"
      // and "no ch- prefix" and deducted nine points from every candidate.
      const draft = toSkillDocument(entry, null, contributor)
      const scored = autoScore(draft.content, { name: draft.name })
      const band = bandFor(scored.total)
      if (scored.total < FLUSH_UPLOAD_SCORE) {
        result.rejected.push({
          topic: label,
          score: scored.total,
          band: band.band,
          reason:
            'below ' + FLUSH_UPLOAD_SCORE + '（确定性 ' + scored.deterministic + ' + 判断 ' + scored.judgement +
            '）；低于自动上传门槛，仅保留本地',
          path: entry.path,
        })
        continue
      }
      // The automatic path keeps a score floor: nobody is watching at night, so the
      // rule has to be mechanical. The fingerprint keeps documents apart when their
      // topics collapse to the same slug, and keeps re-runs idempotent.
      const targetPath =
        'contributions/' + contributor + '/knowledge/staged-' +
        slugFor(entry.topic || entry.name) + '-' + fingerprintOf(entry.body) + '.md'
      scoredEntries.push({ entry, label, score: scored, band, targetPath, doc: toSkillDocument(entry, scored.total, contributor) })
    }

    // ---------------------------------------------------------------- group
    // Grouping happens *after* the floor filter, on the complete destination path.
    // Every member of a group with more than one member is quarantined together:
    // there is no honest way to say which of two documents that resolved to the
    // same path "won".
    const groups = new Map()
    for (const item of scoredEntries) {
      if (!groups.has(item.targetPath)) groups.set(item.targetPath, [])
      groups.get(item.targetPath).push(item)
    }
    const conflicting = []
    const uploadable = []
    for (const [targetPath, members] of groups.entries()) {
      if (members.length > 1) conflicting.push({ targetPath, members })
      else uploadable.push(...members)
    }
    // How many documents this run intended to upload. Kept so the final report can say
    // "nothing was uploaded although N were eligible" rather than leaving it unexplained.
    result.eligibleCount = uploadable.length

    if (conflicting.length > 0) {
      try {
        // Written now so the ledger is durable even if the rest of the run fails;
        // the report is built from the merged list, not from the pre-run one.
        await appendQuarantine(quarantinePath, ledger.items, conflicting, now)
      } catch (error) {
        result.quarantineCorrupt = true
        result.problems.push({
          code: 'quarantine_corrupt',
          path: quarantinePath,
          reason: 'cannot write the quarantine ledger: ' + String(error.message || error),
        })
        return await finish()
      }
      for (const group of conflicting) {
        result.quarantined.push({
          targetPath: group.targetPath,
          members: group.members.map((m) => ({ name: m.entry.name, path: m.entry.path, score: m.score.total })),
          reason: 'several staged documents resolve to the same destination path',
        })
        // B3: setting documents aside is work this run did not finish, so it has to
        // reach the verdict. Recording it only in `quarantined` let a run that
        // uploaded nothing at all still report ok:true, which is exactly the sort of
        // quiet "success" that loses knowledge.
        result.problems.push({
          code: 'duplicate_target',
          path: group.targetPath,
          reason:
            group.members.length + ' staged documents resolve to the same destination path; the whole group ' +
            'was set aside and none of them was uploaded',
          members: group.members.map((m) => m.entry.name),
        })
        result.outstanding += group.members.length
      }
    }

    // Groups set aside by *this* run also belong to the historical record.
    result.previousQuarantine = [
      ...ledger.items,
      ...conflicting.map((group) => ({
        path: group.targetPath,
        at: now.toISOString(),
        members: group.members.map((m) => ({ name: m.entry.name, stagedPath: m.entry.path, score: m.score.total })),
        reason: 'several staged documents resolve to the same destination path',
      })),
    ]

    // ---------------------------------------------------------------- upload
    const uploadedPaths = []
    for (const item of uploadable) {
      const repeated = findSimilarNames(item.label, existingNames)
      if (repeated.length > 0) {
        result.possibleDuplicates.push({ topic: item.label, name: item.doc.name, similarTo: repeated })
      }

      if (dryRun) continue

      const publishResult = await publishKnowledge({
        repoUrl,
        contributor,
        branch,
        cacheDir,
        candidates: [{ path: item.targetPath, score: item.score.total, text: item.doc.content }],
        commitMessage: 'Stage knowledge (' + item.score.total + '/70): ' + item.label,
      })

      // A publish that landed but could not clean up after itself is a success for
      // the staging area (the commit exists) and a failure for the run. Both facts
      // are kept: `uploaded` gets the entry, `problems` gets the leftover path.
      const publishCleanupFailed = publishResult.cleanupFailed === true || publishResult.errorCode === 'cleanup_failed'
      if (publishCleanupFailed) {
        for (const path of publishResult.failedPaths || []) {
          result.cleanupProblems.push({
            step: publishResult.pushed ? 'publish(pushed)' : publishResult.unchanged ? 'publish(unchanged)' : 'publish',
            path,
            reason: publishResult.error || 'the run directory could not be deleted',
            remoteVerified: publishResult.remoteVerified === true,
          })
          result.problems.push({
            code: 'cleanup_failed',
            path,
            reason: (publishResult.error || 'the run directory could not be deleted') +
              ' [remoteVerified=' + String(publishResult.remoteVerified === true) + ']',
          })
        }
      }

      if (publishResult.pushed) {
        uploadedPaths.push(item.entry.path)
        result.uploaded.push({
          topic: item.label,
          score: item.score.total,
          band: item.band.band,
          path: item.targetPath,
          commit: publishResult.commit,
        })
        continue
      }

      // Only a genuine "content identical on the remote" outcome counts as done.
      if (publishResult.unchanged === true) {
        uploadedPaths.push(item.entry.path)
        result.uploaded.push({
          topic: item.label,
          score: item.score.total,
          band: item.band.band,
          path: item.targetPath,
          note: 'already present on the branch',
        })
        continue
      }

      // B3'': a publish failure must reach `problems`, not only `failed[]`.
      //
      // `error`/`errorCode` at the top level are filled from `problems` in `finish()`, and
      // nothing else. Recording the failure in `failed[]` alone therefore produced a
      // report that said `ok:false, error:null, errorCode:null` — which is exactly the
      // shape `A4-15b` showed and exactly why it could not be diagnosed: the one field a
      // reader looks at first was empty. The publish report already knows what happened
      // (its `errorCode`, the phase that failed, the work directory it kept and the
      // `recovery.json` beside it); all of that is carried up here.
      const message = publishResult.error || 'unknown publish failure'
      if (looksLikeCredentialProblem(message)) result.credentialProblem = true

      const publishCode = typeof publishResult.errorCode === 'string' && publishResult.errorCode !== ''
        ? publishResult.errorCode
        : 'publish_failed'
      const failedPhase = Array.isArray(publishResult.phases?.failed) && publishResult.phases.failed.length > 0
        ? publishResult.phases.failed[publishResult.phases.failed.length - 1].phase
        : null
      // The recovery note lives beside the kept work directory; publish writes it on the
      // failure paths, so this path is reported whenever the work directory survived.
      const workDir = typeof publishResult.workDir === 'string' && publishResult.workDir !== '' ? publishResult.workDir : null
      const recoveryPath = workDir === null ? null : join(workDir, 'recovery.json')
      const evidence = {
        topic: item.label,
        score: item.score.total,
        error: message,
        path: item.entry.path,
        errorCode: publishCode,
        phase: failedPhase,
        runId: publishResult.runId || null,
        workDir,
        recovery: recoveryPath,
        remoteVerified: publishResult.remoteVerified === true,
        pushed: publishResult.pushed === true,
      }
      result.failed.push(evidence)
      result.outstanding += 1

      // One structured problem per failed document, so `finish()` derives a non-null
      // `errorCode` and `error` from it. `path` is the recovery note when one exists
      // (that is the thing a person has to look at), otherwise the staged file.
      result.problems.push({
        code: publishCode,
        path: recoveryPath || item.entry.path,
        reason: message +
          (failedPhase ? ' [phase=' + failedPhase + ']' : '') +
          (workDir ? ' [workDir=' + workDir + ']' : '') +
          (publishResult.runId ? ' [runId=' + publishResult.runId + ']' : ''),
      })
    }

    if (dryRun) {
      result.status = 'dry-run'
      result.ok = true
      result.dryRun = true
      result.wouldUpload = uploadable.map((item) => ({ topic: item.label, path: item.targetPath, score: item.score.total }))
      return await finish()
    }

    // ---------------------------------------------------------------- remove
    if (uploadedPaths.length > 0) {
      const removed = await removeStaged(uploadedPaths)
      result.removedCount = removed.removed
      if (removed.failed.length > 0) {
        for (const item of removed.failed) {
          result.problems.push({ code: 'cleanup_failed', path: item.path, reason: item.error })
        }
      }
    }

    return await finish()
  } catch (error) {
    result.problems.push({ code: 'flush_failed', path: null, reason: String(error.message || error) })
    result.error = String(error.message || error)
    return await finish()
  }
}
