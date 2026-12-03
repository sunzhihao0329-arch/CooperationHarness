// Detect candidates that look like they restate something the base already holds.
//
// Measured on this base: a document that duplicates an existing one does NOT share
// its wording. `env/directlink.md` (2 KB) and `env/linux-direct-link-ssh.md` (13 KB)
// describe the same subject but score 0.03 on a token Jaccard — one is written
// around static IP and routing, the other around SSH keys and ports. A search built
// from the body ranks the entry itself first and everything else near zero, and
// INDEX.md, which carries every title, outranks the real duplicate. So content
// similarity cannot answer this question.
//
// What does carry signal is naming, but only when the signal is strong. Applied to
// the whole base, a single shared word flags almost everything: "build", "repo",
// "windows" and "openharmony" appear in dozens of unrelated titles, and the CST92F42
// series shares its chip name across five documents that each cover a different
// layer. A list that long is a list nobody reads.
//
// So a pair only counts when the overlap is specific: two distinct shared words, or
// one shared run of eight or more characters. That is deliberately strict. A missed
// duplicate costs one entry in the base; a report full of noise costs the whole
// mechanism, because the reader stops looking.

// Words that carry no subject on their own: function words, structural suffixes, and
// the domain's own vocabulary, which every other title also uses.
const STOPWORDS = new Set([
  // function words
  'the', 'and', 'for', 'with', 'from', 'into', 'when', 'what', 'how', 'why',
  'use', 'using', 'read', 'fix', 'issue', 'note', 'md',
  // structural suffixes
  'new', 'old', 'guide', 'intro', 'brief', 'notes', 'list', 'setup', 'config',
  'tool', 'tools', 'test', 'tests', 'case', 'cases', 'faq', 'docs', 'doc',
  'index', 'overview', 'summary', 'report', 'common', 'problem', 'problems',
  'architecture', 'mismatch', 'root', 'cause', 'analysis', 'triage', 'deep',
  'method', 'methods', 'steps', 'process', 'detail', 'details',
  // this base's own vocabulary: every other entry mentions one of these
  'openharmony', 'ohos', 'platform', 'build', 'repo', 'manifest', 'windows',
  'linux', 'wsl', 'dsh', 'harness', 'cooperation', 'knowledge', 'skill',
  'git', 'gitcode', 'hdc', 'device', 'system', 'source', 'code', 'env',
  'display', 'graphics', 'driver', 'audio', 'video', 'logo', 'img',
  // version and environment noise
  'lts', 'l0', 'l2', 'arm', 'x64', 'amd64', 'win32',
])

/** Distinctive words in a name or topic, lower-cased. */
export function topicTokens(text) {
  const out = new Set()
  for (const raw of String(text || '').toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/)) {
    // Numeric fragments are section numbers, not subjects.
    if (/^[0-9]+$/.test(raw)) continue
    if (raw.length >= 3 && !STOPWORDS.has(raw)) out.add(raw)
  }
  return out
}

/** Squashed form so "direct link" and "directlink" compare equal. */
function squash(text) {
  return String(text || '').toLowerCase().replace(/^ch-/, '').replace(/[^a-z0-9\u4e00-\u9fff]/g, '')
}

/** Graceful name for a token in the reason text. */
function quote(token) {
  return '"' + token + '"'
}

/**
 * Does `candidate` look like it covers the same ground as `existing`?
 * Returns a reason string, or null. Both arguments are names or topics.
 *
 * Two independent shared words are required, because one is usually the platform or
 * the component every document in that area mentions. A long shared run stands on
 * its own: "directlink" identifies a subject where "link" does not.
 */
export function looksLikeSameSubject(candidate, existing) {
  const a = topicTokens(candidate)
  const b = topicTokens(existing)
  if (a.size === 0 || b.size === 0) return null

  const shared = []
  for (const token of a) if (b.has(token)) shared.push(token)
  if (shared.length >= 2) return 'shares ' + shared.slice(0, 2).map(quote).join(' and ')

  const na = squash(candidate)
  const nb = squash(existing)
  if (na && nb) {
    const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na]
    // Eight characters is long enough to name a subject rather than a category.
    if (shorter.length >= 8 && longer.includes(shorter)) return 'shares the run ' + quote(shorter)
  }
  return null
}

/**
 * Compare one candidate against every existing name.
 * Returns [{ name, reason }], strongest overlap first.
 */
export function findSimilarNames(candidate, existingNames, limit = 5) {
  const hits = []
  for (const name of existingNames) {
    if (name === candidate) continue
    const reason = looksLikeSameSubject(candidate, name)
    if (reason) hits.push({ name, reason })
  }
  // A pair sharing two rarer words is a better lead than one sharing two common ones.
  hits.sort((x, y) => topicTokens(y.name).size - topicTokens(x.name).size)
  return hits.slice(0, limit)
}
