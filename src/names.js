// Skill names derived from repository paths.
//
// A name has to satisfy three separate contracts at once:
//
//   * skill discovery: a `ch-` prefix and strict kebab-case, because a name that
//     discovery cannot parse becomes a file nobody can load;
//   * the host's own limit: DSH refuses a plugin id longer than
//     PLUGIN_ID_MAX_LENGTH, which this machine reports as 64. A longer name is a
//     silent drop, not an error;
//   * uniqueness inside one pull, because two documents that collapse to the same
//     slug would otherwise overwrite each other and one would vanish.
//
// The limit is enforced the same way everywhere: truncate the *stem* first, then
// append the disambiguating suffix. Cutting after the suffix would produce
// `…-1` becoming `…-` and colliding with its own sibling.

import { basename } from 'node:path'

export const SKILL_PREFIX = 'ch-'

/**
 * Host limit on a skill/plugin identifier, read from DSH's own definition
 * (`PLUGIN_ID_MAX_LENGTH = 64`). Hard-coded rather than imported because the plugin
 * is loaded by hosts that do not expose their internals.
 */
export const HOST_NAME_MAX_LENGTH = 64

/**
 * Budget reserved for a disambiguating suffix such as `-2` or `-10`. It is taken
 * out of the stem before the suffix is appended, so the final name can never
 * exceed HOST_NAME_MAX_LENGTH.
 */
export const SUFFIX_BUDGET = 5

function toKebab(value) {
  return String(value)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, '')
    // Anything that is not a-z or 0-9 becomes a separator: underscore and CJK both
    // collapse, which is intended — the fallbacks below handle the empty case.
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

function folderContext(relPath) {
  const parts = relPath.split('/')
  return parts.slice(0, -1).filter((p) => p !== '' && p !== 'cases').join('-')
}

/**
 * Drop characters from the end of `value` until it fits, then strip any trailing
 * hyphen the cut exposed. Cuts only on a hyphen when one is available at or before
 * the limit, so `a-long-sentence-here` becomes `a-long-sentence` rather than
 * `a-long-sentenc`.
 */
function truncateName(value, limit) {
  if (value.length <= limit) return value
  const cut = value.slice(0, limit)
  const lastHyphen = cut.lastIndexOf('-')
  const trimmed = lastHyphen > SKILL_PREFIX.length ? cut.slice(0, lastHyphen) : cut
  return trimmed.replace(/-+$/, '')
}

/**
 * Make a complete, valid skill name out of a raw slug candidate.
 * Exactly one hyphen separator is used between the prefix and the stem.
 */
export function normalizeSkillName(raw) {
  const kebab = toKebab(raw)
  // The prefix is added once, below. Strip it first so a caller that already wrote
  // `ch-…` does not end up with `ch-ch-…`; repeat until the stem no longer starts
  // with it, because `ch-ch-x.md` strips to `ch-x`.
  let stem = kebab
  while (stem.startsWith(SKILL_PREFIX) && stem.length > SKILL_PREFIX.length) {
    stem = stem.slice(SKILL_PREFIX.length)
  }
  if (stem === SKILL_PREFIX) stem = ''
  if (stem === '') stem = 'entry'
  const budget = HOST_NAME_MAX_LENGTH - SKILL_PREFIX.length - SUFFIX_BUDGET
  stem = truncateName(stem, budget)
  return SKILL_PREFIX + stem
}

/**
 * Derive the preferred skill name for one repository document.
 *
 * Generic document names (INDEX.md, README.md) repeat across folders, and a
 * non-ASCII file name collapses to nothing, so both fall back to a
 * folder-qualified name before the `entry-<n>` last resort.
 */
export function skillNameFor(relPath, index) {
  const path = String(relPath || '')
  const parts = path.split('/')
  const stem = basename(parts[parts.length - 1]).replace(/\.md$/i, '')
  const context = folderContext(path)

  let candidate
  if (/^(index|readme)$/i.test(stem)) {
    candidate = toKebab(context + '-' + stem)
  } else {
    candidate = toKebab(stem)
    if (candidate.length < 3) candidate = toKebab(context)
  }
  if (candidate.length < 3) candidate = 'entry-' + index
  return normalizeSkillName(candidate)
}

/**
 * Assign final names to every incoming document.
 *
 * `reserved` holds names that already exist on disk but are not ours to rename
 * (see the unmanaged-target check) — they are included so a duplicate is detected
 * rather than silently overwriting somebody else's skill.
 *
 * Returns `{ ok: true, names }` or `{ ok: false, code, error, duplicates }` when
 * two different documents cannot be given distinct names within the limit.
 */
export function assignSkillNames(items, reserved = []) {
  const taken = new Set(['ch-'])
  for (const name of reserved) taken.add(String(name))
  const used = []

  for (let i = 0; i < items.length; i += 1) {
    const base = normalizeSkillName(items[i].preferred)
    let name = base
    let suffix = 2
    while (taken.has(name)) {
      const withSuffix = base + '-' + suffix
      if (withSuffix.length > HOST_NAME_MAX_LENGTH) {
        // Re-cut the stem to leave room for this suffix, then continue the search.
        const room = HOST_NAME_MAX_LENGTH - SKILL_PREFIX.length - String(suffix).length - 1
        name = SKILL_PREFIX + truncateName(base.slice(SKILL_PREFIX.length), room) + '-' + suffix
      } else {
        name = withSuffix
      }
      suffix += 1
      if (suffix > 9999) {
        return {
          ok: false,
          code: 'duplicate_name',
          error: 'cannot derive a unique skill name for ' + items[i].from,
          duplicates: [base],
        }
      }
    }
    taken.add(name)
    used.push({ name, from: items[i].from })
  }

  // A final guard: uniqueness and the limit are the two properties discovery needs.
  const seen = new Set()
  for (const entry of used) {
    if (seen.has(entry.name)) {
      return { ok: false, code: 'duplicate_name', error: 'duplicate name ' + entry.name, duplicates: [entry.name] }
    }
    seen.add(entry.name)
    if (entry.name.length > HOST_NAME_MAX_LENGTH) {
      return { ok: false, code: 'duplicate_name', error: 'name too long: ' + entry.name, duplicates: [entry.name] }
    }
    if (!/^ch-[a-z0-9]+(-[a-z0-9]+)*$/.test(entry.name)) {
      return { ok: false, code: 'duplicate_name', error: 'name is not kebab-case: ' + entry.name, duplicates: [entry.name] }
    }
  }
  return { ok: true, names: used }
}
