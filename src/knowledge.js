// Knowledge base scanning, frontmatter parsing and deterministic scoring.
// Deterministic checks run in code; the model never guesses them.

import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

export const SKILL_PREFIX = 'ch-'

/**
 * Catalog budget. Every session carries one line per skill in its context, so
 * the catalog is a fixed per-turn cost the user pays whether or not the skill is
 * used. These thresholds are the point where that cost stops being negligible
 * against a typical context budget.
 */
export const CATALOG_SOFT_CHARS = 8000
export const CATALOG_HARD_CHARS = 12000

/**
 * How long a description should be.
 *
 * A description is the only thing the model sees when deciding whether to load an
 * entry, so it has to say when to reach for the entry, not restate the document's
 * table of contents. Entries that copied their own contents ran to 198 characters
 * and pushed the whole catalog to 91% of its budget; after rewriting them to name
 * the situation, the average fell to 27 characters and the total to 49%.
 *
 * 60 is a target, not a hard limit: losing the situation to save characters makes
 * the entry unreachable, which costs more than the characters save.
 */
export const DESCRIPTION_TARGET_CHARS = 60

/** Approximate catalog cost of one entry: its name and description line. */
export function catalogCharsFor(name, description) {
  return String(name || '').length + String(description || '').length + 6
}

/** Report a description that is missing or long enough to crowd the catalog. */
export function descriptionProblems(name, description) {
  const text = String(description || '').trim()
  if (text === '') return { id: 'no-description', advice: 'add a description naming when to use this entry' }
  if (text.length <= DESCRIPTION_TARGET_CHARS) return null
  return {
    id: 'long-description',
    advice:
      'description is ' + text.length + ' characters, target ' + DESCRIPTION_TARGET_CHARS +
      ': say when to reach for this entry instead of copying its outline',
  }
}

/** Sum the catalog cost of every scanned entry, reading only frontmatter. */
export async function catalogUsage(entries) {
  let chars = 0
  let counted = 0
  for (const entry of entries) {
    const read = await readEntryText(entry, 20000)
    if (!read.ok) continue
    const fm = parseFrontmatter(read.text).data
    const name = fm.name || entry.name
    const description = fm.description || deriveShortDescription(read.text)
    chars += catalogCharsFor(name, description)
    counted += 1
  }
  const level =
    chars >= CATALOG_HARD_CHARS ? 'hard' : chars >= CATALOG_SOFT_CHARS ? 'soft' : 'ok'
  return {
    entries: counted,
    chars,
    softLimit: CATALOG_SOFT_CHARS,
    hardLimit: CATALOG_HARD_CHARS,
    level,
    note:
      level === 'hard'
        ? 'Catalog exceeds the hard limit: new low-value entries should be refused and existing ones consolidated or retired.'
        : level === 'soft'
          ? 'Catalog is past the soft limit: consolidate duplicates and retire entries nobody searches for.'
          : 'Catalog is within budget.',
  }
}

/** First heading or sentence, used when an entry has no description. */
function deriveShortDescription(text) {
  const heading = /^#{1,3}\s+(.+)$/m.exec(text)
  if (heading) return heading[1].trim().slice(0, 80)
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '' && !l.startsWith('---') && !l.startsWith('>'))
  return (line || '').trim().slice(0, 80)
}

/**
 * Default re-verification window in days. OpenHarmony Release branches keep a
 * one-year active-maintenance window and LTS branches two, but the documents
 * that decay fastest are environment and version facts, not the platform
 * itself, so the default is deliberately shorter than either.
 */
export const DEFAULT_REVIEW_DAYS = 60

/**
 * Read the freshness of a document.
 * `verified` is the last date someone confirmed the content is still correct;
 * `review_after` overrides the default window for entries that age differently.
 * `verified_basis` records how that date was obtained, because a date copied from
 * a commit only proves the text was written then, not that anyone re-checked it.
 */
export function freshnessOf(frontmatter, now = new Date()) {
  const rawVerified = frontmatter && frontmatter.verified
  const parsed = typeof rawVerified === 'string' ? Date.parse(rawVerified) : Number.NaN
  const hasVerified = Number.isFinite(parsed)
  const configuredDays = Number(frontmatter && frontmatter.review_after)
  const windowDays = Number.isFinite(configuredDays) && configuredDays > 0 ? configuredDays : DEFAULT_REVIEW_DAYS
  const basis = (frontmatter && typeof frontmatter.verified_basis === 'string')
    ? frontmatter.verified_basis
    : hasVerified ? 'review' : null
  if (!hasVerified) {
    return { verified: null, basis: null, windowDays, ageDays: null, stale: true, unconfirmed: true, reason: 'no verified date recorded' }
  }
  const ageDays = Math.floor((now.getTime() - parsed) / 86400000)
  // A date copied from a commit has never been confirmed by a person or a
  // re-check. A date the document states itself ("valid until X") is stronger
  // evidence but still not a re-check, so it is tracked separately.
  const unconfirmed = basis === 'commit' || basis === 'documented'
  const basisNote =
    basis === 'commit'
      ? '; date came from the commit, never re-checked'
      : basis === 'documented'
        ? '; date was stated in the document, not re-checked since'
        : ''
  return {
    verified: new Date(parsed).toISOString().slice(0, 10),
    basis,
    windowDays,
    ageDays,
    stale: ageDays > windowDays,
    unconfirmed,
    reason:
      (ageDays > windowDays ? 'last verified ' + ageDays + ' days ago, window is ' + windowDays : 'within window') +
      basisNote,
  }
}

/** Rewrite the `verified` field of a document, leaving everything else byte-identical. */
export function stampVerified(text, date = new Date(), basis = 'review') {
  const iso = date.toISOString().slice(0, 10)
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!fm) {
    // No frontmatter: add a minimal block so the date has somewhere to live.
    return '---\nverified: ' + iso + '\nverified_basis: ' + basis + '\n---\n\n' + text.replace(/^\uFEFF/, '')
  }
  let inner = fm[1]
  inner = /^verified:.*$/m.test(inner)
    ? inner.replace(/^verified:.*$/m, 'verified: ' + iso)
    : inner.trimEnd() + '\nverified: ' + iso
  // The basis must follow the date it describes, so it is rewritten together.
  inner = /^verified_basis:.*$/m.test(inner)
    ? inner.replace(/^verified_basis:.*$/m, 'verified_basis: ' + basis)
    : inner.trimEnd() + '\nverified_basis: ' + basis
  return text.slice(0, fm.index) + '---\n' + inner + '\n---' + text.slice(fm.index + fm[0].length)
}

/** Resolve the knowledge root: explicit config wins, else DSH user root. */
export function resolveKnowledgeRoot(configured) {
  if (typeof configured === 'string' && configured.trim() !== '') {
    return resolve(configured.trim())
  }
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'skills')
}

/**
 * Confine a caller-supplied path to the knowledge root.
 *
 * knowledge_verify writes to whatever path it is given and knowledge_score reads
 * one, so without this a model — or an instruction injected into its context — can
 * rewrite the frontmatter of any Markdown file on the machine, or read any of them
 * into the conversation and from there into a published document. The tools do
 * advertise absolute paths, so the check is "inside the root", not "no absolute
 * path"; a bare entry name is resolved against the root rather than the process
 * working directory.
 *
 * Returns { ok: true, path } or { ok: false, error }.
 */
export function confineToRoot(root, target) {
  const raw = String(target || '').trim()
  if (raw === '') return { ok: false, error: 'target must not be empty' }
  const base = resolve(String(root))

  // An absolute or drive-qualified path must be judged as given. Joining it onto the
  // root would bury it as a file name ("<root>/C:/Windows/x.md"), which then passes a
  // prefix check while pointing somewhere else entirely.
  const isAbsolute = /^[\\/]/.test(raw) || /^[A-Za-z]:[\\/]/.test(raw)
  const candidates = isAbsolute
    ? [resolve(raw)]
    : [
        /[\\/]/.test(raw) || /\.md$/i.test(raw) ? resolve(raw) : join(base, raw, 'SKILL.md'),
        join(base, raw),
        join(base, raw + '.md'),
      ]

  for (const candidate of candidates) {
    const normalized = resolve(candidate)
    if (normalized === base) continue
    if (normalized.startsWith(base + sep)) {
      return { ok: true, path: normalized }
    }
  }
  return {
    ok: false,
    error:
      'target must resolve inside the knowledge root (' + base + '), got ' + raw,
  }
}

/** Parse YAML-ish frontmatter: only flat `key: value` pairs are needed here. */
export function parseFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(normalized)
  if (!match) return { present: false, data: {}, body: normalized }
  const data = {}
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const sep = line.indexOf(':')
    if (sep <= 0) continue
    const key = line.slice(0, sep).trim()
    let value = line.slice(sep + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    data[key] = value
  }
  return { present: true, data, body: normalized.slice(match[0].length) }
}

async function statFile(path) {
  try {
    const info = await stat(path)
    return info.isFile() ? info : null
  } catch {
    return null
  }
}

/**
 * Scan one knowledge root. Only one level deep, matching dsh-skill-filesystem:
 * `<root>/<name>/SKILL.md` and `<root>/<name>.md`.
 */
export async function scanKnowledge(root) {
  const entries = []
  if (!existsSync(root)) return { root, exists: false, entries }
  let dirents
  try {
    dirents = await readdir(root, { withFileTypes: true })
  } catch (error) {
    return { root, exists: true, error: String(error.message || error), entries }
  }
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.')) continue
    if (dirent.isDirectory()) {
      const file = join(root, dirent.name, 'SKILL.md')
      const info = await statFile(file)
      if (info) entries.push({ name: dirent.name, path: file, size: info.size, shape: 'bundle' })
    } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
      const file = join(root, dirent.name)
      const info = await statFile(file)
      if (info) {
        entries.push({
          name: dirent.name.slice(0, -3),
          path: file,
          size: info.size,
          shape: 'flat',
        })
      }
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  return { root, exists: true, entries }
}

const THROWAWAY_PATTERNS = [
  { re: /(^|[\\/])[^\\/]*\b(tmp|temp|scratch|throwaway|wip|copy|untitled)\b[^\\/]*$/i, why: '文件名疑似临时/草稿' },
  { re: /(^|[\\/])[^\\/]*\d{8}/, why: '文件名含日期，疑似一次性记录' },
  { re: /\b(test|debug|debugging|ad-?hoc|quickfix|fix_?bug|bugfix)\b/i, why: '文件名包含调试/临时字样' },
]

const CODE_EXT = /\.(py|sh|bash|ps1|bat|cmd|js|mjs|cjs|ts)$/i

/** Deterministic checks: facts about the file, not opinions. */
export function deterministicChecks(entry, text) {
  const flags = []
  const fm = parseFrontmatter(text)

  if (CODE_EXT.test(entry.path) || CODE_EXT.test(entry.name)) {
    flags.push({ id: 'is-code-file', weight: -6, why: '候选是代码/脚本文件而非知识文档' })
  }
  for (const pattern of THROWAWAY_PATTERNS) {
    if (pattern.re.test(entry.path)) {
      flags.push({ id: 'looks-throwaway', weight: -4, why: pattern.why })
      break
    }
  }
  if (!fm.present) {
    flags.push({ id: 'no-frontmatter', weight: -8, why: '缺少 YAML frontmatter，不会被 skill 发现机制收录' })
  } else {
    if (!fm.data.name) flags.push({ id: 'no-name', weight: -6, why: 'frontmatter 缺少 name' })
    else if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(fm.data.name)) {
      flags.push({ id: 'bad-name', weight: -5, why: 'name 不是 kebab-case（DSH 会跳过）' })
    }
    if (!fm.data.description) {
      flags.push({ id: 'no-description', weight: -6, why: 'frontmatter 缺少 description（路由唯一依据）' })
    } else if (fm.data.description.length > 500) {
      flags.push({ id: 'long-description', weight: -2, why: 'description 超过 500 字符会在 catalog 中被截断' })
    }
  }
  // Judge the prefix by the name that discovery actually uses. For a bundle the
  // folder name and the frontmatter name usually match, but a flat candidate file
  // is commonly named after its topic; only frontmatter decides discoverability.
  const discoveredName = fm.data.name || entry.name
  if (discoveredName.startsWith(SKILL_PREFIX) === false) {
    flags.push({ id: 'no-prefix', weight: -1, why: `建议统一使用 ${SKILL_PREFIX} 前缀避免与其他 skill 冲突` })
  }
  if (entry.size < 200) {
    flags.push({ id: 'too-small', weight: -5, why: '内容过短（<200 字节），信息量不足以沉淀' })
  } else if (entry.size > 51200) {
    flags.push({ id: 'too-large', weight: -3, why: '内容过大（>50KB），单次加载会占用大量上下文' })
  }
  if (!fm.present || fm.data.name === undefined) {
    flags.push({ id: 'not-discoverable', weight: 0, why: '当前形态不会被 skill 发现机制收录' })
  }

  return {
    frontmatter: fm.data,
    bodyChars: fm.body.trim().length,
    flags,
    rulePenalty: flags.reduce((sum, flag) => sum + Math.min(0, flag.weight), 0),
  }
}

/** Threshold bands. Model scores are unstable, so never trust a bare number. */
export function bandFor(score) {
  if (score < 30) return { band: 'reject', label: '不建议沉淀' }
  if (score < 60) return { band: 'review', label: '需要人工确认' }
  return { band: 'accept', label: '建议沉淀' }
}

export async function readEntryText(entry, limit = 200000) {
  try {
    const info = await stat(entry.path)
    if (!info.isFile()) return { ok: false, error: 'not a file' }
    const raw = await readFile(entry.path, 'utf8')
    if (raw.length > limit) {
      return { ok: true, text: raw.slice(0, limit), truncated: true }
    }
    return { ok: true, text: raw, truncated: false }
  } catch (error) {
    return { ok: false, error: String(error.message || error) }
  }
}
