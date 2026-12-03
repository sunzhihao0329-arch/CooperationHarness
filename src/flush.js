// Nightly flush: score staged documents, upload the passing ones, and write a
// local report. Failures keep the document staged so the next run retries it,
// and credential problems are surfaced distinctly because only the user can fix them.

import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { deterministicChecks, bandFor, parseFrontmatter } from './knowledge.js'
import { fingerprintOf, listStaged, removeStaged, slugFor } from './stage.js'
import { publishKnowledge } from './publish.js'
import { findSimilarNames } from './dedupe.js'

/**
 * Nightly upload threshold. Lower than the manual publish floor by design:
 * automatic captures are reviewed by the maintainer on the contributor branch,
 * so a 40-59 document uploads as "pending review" instead of blocking.
 * Below this the document stays local and never leaves the machine.
 */
export const FLUSH_UPLOAD_SCORE = 40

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
  // nothing a Chinese-speaking user would type — measured on the real base, the 31%
  // of documents captured this way were unreachable by query. The heading is what
  // the author wrote, so it carries the words the document is actually about.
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

function reportText(result) {
  const lines = []
  lines.push('# 知识沉淀日报 ' + result.day)
  lines.push('')
  lines.push('生成时间：' + result.finishedAt)
  lines.push('')
  lines.push('## 概览')
  lines.push('')
  lines.push('| 项 | 数量 |')
  lines.push('|---|---|')
  lines.push('| 读取暂存 | ' + result.stagedCount + ' |')
  lines.push('| 上传成功 | ' + result.uploaded.length + ' |')
  lines.push('| 未达门槛（保留本地） | ' + result.rejected.length + ' |')
  lines.push('| 上传失败（保留重试） | ' + result.failed.length + ' |')
  lines.push('| 疑似已有同主题 | ' + result.possibleDuplicates.length + ' |')
  lines.push('')

  if (result.possibleDuplicates.length > 0) {
    lines.push('## 疑似已有同主题')
    lines.push('')
    lines.push('这些条目与本地知识库里已有条目的名字重叠，可能是同一主题的另一种写法。')
    lines.push('**已照常上传**——只有人能区分「换个说法」和「另一个方面」，夜间任务没有人可问。')
    lines.push('合并时请先读两边正文再决定：保留一篇权威版，另一篇合并或退回。')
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
    lines.push('| 主题 | 分值 | 判定 | 远端路径 |')
    lines.push('|---|---|---|---|')
    for (const item of result.uploaded) {
      lines.push('| ' + item.topic + ' | ' + item.score + ' | ' + item.band + ' | ' + item.path + ' |')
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

  if (result.credentialProblem) {
    lines.push('## ⚠ 需要你处理')
    lines.push('')
    lines.push('GitCode 凭据或权限有问题，自动重试无法解决。请在本机执行一次：')
    lines.push('')
    lines.push('```')
    lines.push('git clone https://gitcode.com/Daniel_s/CooperationHarness.git')
    lines.push('```')
    lines.push('')
    lines.push('按提示登录后，内容会在下次自动上传。')
    lines.push('')
  }

  return lines.join('\n')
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
  } = options

  const result = {
    action: 'knowledge_flush',
    stagingRoot,
    reportPath,
    day: now.toISOString().slice(0, 10),
    finishedAt: now.toISOString(),
    stagedCount: 0,
    uploaded: [],
    rejected: [],
    failed: [],
    possibleDuplicates: [],
    credentialProblem: false,
    error: null,
  }

  const entries = await listStaged(stagingRoot)
  result.stagedCount = entries.length
  if (entries.length === 0) {
    const text = reportText(result)
    await mkdir(dirname(reportPath), { recursive: true })
    await writeFile(reportPath, text, 'utf8')
    result.report = text
    return result
  }

  const uploadedPaths = []
  for (const entry of entries) {
    const label = entry.topic || entry.name
    // Build the document first, then score it. Scoring the raw capture penalised
    // exactly the defects that toSkillDocument fixes: a staged body has had its
    // frontmatter stripped by listStaged, so a shape check saw "no frontmatter"
    // and "no ch- prefix" and deducted nine points from every candidate. That made
    // the floor behave as 49 rather than 40 and gave no signal about quality.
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

    // Record the score that was actually used, now that it is known.
    const doc = toSkillDocument(entry, scored.total, contributor)

    // Flag a candidate whose subject already exists. This does not block the upload:
    // only a person can tell a restatement from a genuine second aspect, and the
    // nightly job has nobody to ask. The row goes into the report so the maintainer
    // sees it at triage time instead of discovering it as two entries months later.
    const repeated = findSimilarNames(label, existingNames)
    if (repeated.length > 0) {
      result.possibleDuplicates.push({ topic: label, name: doc.name, similarTo: repeated })
    }

    // Automatic captures land in the contributor's own knowledge folder, the same
    // place manual publishes go, so ownership is obvious in the repository. The
    // content fingerprint keeps documents apart when their topics collapse to the
    // same slug, and keeps re-runs idempotent.
    const targetPath =
      'contributions/' + contributor + '/knowledge/staged-' +
      slugFor(entry.topic || entry.name) + '-' + fingerprintOf(entry.body) + '.md'

    // The automatic path keeps a score floor: nobody is watching at night, so the
    // rule has to be mechanical. Manual publishing is gated by the model instead.
    const publishResult = await publishKnowledge({
      repoUrl,
      contributor,
      branch,
      cacheDir,
      candidates: [{ path: targetPath, score: scored.total, text: doc.content }],
      commitMessage: 'Stage knowledge (' + scored.total + '/70): ' + label,
    })

    if (publishResult.pushed) {
      uploadedPaths.push(entry.path)
      result.uploaded.push({
        topic: label,
        score: scored.total,
        band: band.band,
        path: targetPath,
        commit: publishResult.commit,
      })
      continue
    }

    // Only a genuine "content identical" outcome counts as done. Matching on the
    // message text meant an add or diff failure looked the same, and the staged file
    // was then deleted while the knowledge had never left the machine.
    if (publishResult.unchanged === true) {
      uploadedPaths.push(entry.path)
      result.uploaded.push({
        topic: label,
        score: scored.total,
        band: band.band,
        path: targetPath,
        note: 'already present on the branch',
      })
      continue
    }

    const message = publishResult.error || 'unknown publish failure'
    if (looksLikeCredentialProblem(message)) result.credentialProblem = true
    result.failed.push({ topic: label, score: scored.total, error: message, path: entry.path })
  }

  if (uploadedPaths.length > 0) {
    await removeStaged(uploadedPaths)
  }

  const text = reportText(result)
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, text, 'utf8')
  result.report = text
  return result
}
