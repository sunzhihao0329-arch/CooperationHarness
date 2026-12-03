// Ranking for knowledge_search.
//
// Two things went wrong with the original scorer, and both are fixed here.
//
// First, it gave a document a flat +50 for containing the query in its title and
// broke ties by name. Every document sharing a term therefore tied, and once the
// base grew past ~100 entries the correct answer was pushed out of the top slot by
// alphabetical order rather than by relevance. Terms are now weighted by how rare
// they are (idf), the query is split so matching more of it scores higher, and
// Chinese runs are cut into bigrams so a phrase matches text that contains part of it.
//
// Second, it scored whole documents. A 13k-token file that covers four independent
// build failures reported only "this document is relevant", leaving the model to
// read all 13k tokens to find the answer. Sections are indexed instead, and each
// result carries the line range to open.
//
// Everything here is deterministic and needs no model or network.

/** Words too common in this base to signal anything. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'what', 'which',
  'have', 'has', 'not', 'are', 'was', 'were', 'you', 'your', 'but', 'can', 'will',
  '如何', '怎么', '什么', '一个', '这个', '那个', '可以', '需要', '使用', '问题',
])

/**
 * Split a query into weighted matching units.
 * Latin words stay whole; a Chinese run becomes overlapping bigrams so that
 * "图形缓冲区" matches text containing "缓冲区".
 */
export function queryTerms(query) {
  const text = String(query || '').toLowerCase().trim()
  const terms = new Set()
  for (const word of text.match(/[a-z][a-z0-9_.-]{1,}/g) || []) {
    if (!STOPWORDS.has(word) && word.length >= 2) terms.add(word)
  }
  for (const run of text.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    if (STOPWORDS.has(run)) continue
    const chars = [...run]
    if (chars.length === 2) { terms.add(run); continue }
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bigram = chars[i] + chars[i + 1]
      // Bigrams of a stopword phrase ("什么", "可以") carry no signal either.
      if (!STOPWORDS.has(bigram)) terms.add(bigram)
    }
    // Keep the whole run too: an exact phrase is a stronger signal than a bigram.
    terms.add(run)
  }
  return [...terms]
}

/** Count how many documents contain each term, for idf. */
export function buildTermStats(documents) {
  const df = new Map()
  for (const doc of documents) {
    const hay = doc.haystack
    const seen = new Set()
    for (const term of doc.terms) {
      if (hay.includes(term)) seen.add(term)
    }
    for (const term of seen) df.set(term, (df.get(term) || 0) + 1)
  }
  return { df, total: documents.length }
}

/** Inverse document frequency: rare terms weigh more. */
function idf(term, stats) {
  const n = Math.max(stats.total, 1)
  const df = stats.df.get(term) || 0
  // Documents that contain the term are the ones that can score on it, so df is
  // measured against that set; +1 keeps a term absent everywhere from dividing by 0.
  return Math.log(1 + n / (1 + df))
}


/**
 * Cut a document body into sections, keeping line numbers.
 *
 * A long document can hold several unrelated problems: one 13k-token file covers
 * four independent build failures. Scoring it as a single unit says "this document
 * is relevant" and leaves the model to read all 13k tokens to find the paragraph
 * that answers the question. Indexing sections instead names the exact place.
 *
 * Splitting only on `##` is not enough: a document whose structure is one `##` with
 * fifty `###` beneath it would yield one 12k-token section, which is the very
 * problem this is meant to solve. So a `##` section that is still large is split
 * again at its `###` headings.
 */
export function splitSections(body, title, options = {}) {
  const lines = String(body).split(/\r?\n/)
  // Line numbers must match the file on disk, which includes the frontmatter. The
  // caller passes how many lines were stripped so "open lines 40-60" opens the
  // right lines; without this every range is short by the frontmatter height.
  const offset = Number.isFinite(options.lineOffset) ? options.lineOffset : 0
  const abs = (index) => index + offset

  /** Collect the blocks introduced by a `##` heading. */
  const collect = () => {
    const blocks = []
    let current = null
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (/^\s*```/.test(line)) inFence = !inFence
      if (!inFence && /^##\s+/.test(line)) {
        if (current) { current.end = abs(i); blocks.push(current) }
        current = { heading: line.replace(/^#+\s+/, '').trim(), start: abs(i + 1), lines: [] }
        continue
      }
      if (current) current.lines.push(line)
    }
    if (current) { current.end = abs(lines.length); blocks.push(current) }
    return blocks
  }

  // Preamble before the first `##` belongs to the document, not to any section.
  const firstH2 = lines.findIndex((l) => /^##\s+/.test(l))
  const preamble = firstH2 > 0 ? lines.slice(0, firstH2) : []

  let sections = collect()

  // A section that is still large is split at its `###` headings.
  const LARGE = 120   // lines: beyond this the model is reading a chapter, not a section
  const refined = []
  for (const s of sections) {
    const inner = s.lines
    const hasSub = inner.some((l) => /^###\s+/.test(l))
    // s.start/s.end are already absolute; measure size from the block itself.
    if (s.end - s.start > LARGE && hasSub) {
      const sub = []
      let current = null
      let inFence = false
      for (let k = 0; k < inner.length; k += 1) {
        const line = inner[k]
        // inner[k] is the line right after the `##` heading, i.e. s.start + k.
        const absolute = s.start + k
        if (/^\s*```/.test(line)) inFence = !inFence
        if (!inFence && /^###\s+/.test(line)) {
          if (current) { current.end = absolute - 1; sub.push(current) }
          current = { heading: s.heading + ' › ' + line.replace(/^#+\s+/, '').trim(), start: absolute, lines: [line] }
          continue
        }
        if (current) current.lines.push(line)
      }
      if (current) { current.end = s.end; sub.push(current) }
      // Text that sits directly under the `##` heading before the first `###` is its
      // own block. Dropping it loses the summary tables that make a long document
      // worth opening at all. When there is no such text, the parent heading line
      // belongs to the first subsection so no line is orphaned.
      const parentHeadingLine = s.start - 1
      if (sub.length > 0) {
        const leadCount = Math.max(0, sub[0].start - s.start)
        const leadLines = s.lines.slice(0, leadCount)
        if (leadLines.some((l) => l.trim() !== '')) {
          refined.push({
            heading: s.heading,
            start: s.start,
            end: sub[0].start - 1,
            text: (s.heading + '\n' + leadLines.join('\n')).toLowerCase(),
          })
        } else {
          // The first subsection starts at the parent heading, which is the line the
          // model needs anyway to see where it is.
          sub[0].start = Math.min(sub[0].start, parentHeadingLine)
        }
      }
      for (const child of sub) {
        refined.push({
          heading: child.heading,
          start: child.start,
          end: child.end,
          text: (child.heading + '\n' + child.lines.join('\n')).toLowerCase(),
        })
      }
      continue
    }
    refined.push({
      heading: s.heading,
      start: s.start,
      end: s.end,
      text: (s.heading + '\n' + s.lines.join('\n')).toLowerCase(),
    })
  }

  // The document's own opening text is findable under its title. It runs from the
  // first line of the body up to the line before the first `##`, separator lines
  // included, so no line between sections is orphaned.
  if (preamble.some((l) => l.trim() !== '')) {
    // preamble holds body lines [0, firstH2); they map to file lines
    // offset+1 through offset+firstH2.
    refined.unshift({
      heading: title || '(文档开头)',
      start: abs(0) + 1,
      end: firstH2 > 0 ? abs(firstH2) : abs(0) + 1,
      text: ((title || '') + '\n' + preamble.join('\n')).toLowerCase(),
    })
  }

  if (refined.length === 0) {
    return [{
      heading: title || '(正文)',
      start: abs(0) + 1,
      end: abs(lines.length - 1) + 1,
      text: ((title || '') + '\n' + lines.join('\n')).toLowerCase(),
    }]
  }
  return refined
}

/**
 * Score one section. Sections are short, so the length normalisation that protects
 * whole documents would only distort them; what matters is whether the heading
 * names the term or the body does.
 */
export function scoreSection(section, terms, stats) {
  const heading = section.heading.toLowerCase()
  const text = section.text
  let score = 0
  let matched = 0

  for (const term of terms) {
    const weight = idf(term, stats)
    let local = 0
    if (heading.includes(term)) local += 4
    if (text.includes(term)) {
      // Frequency within a section saturates quickly; the capped value keeps a long
      // section from beating a short one that names the term in its heading.
      const occurrences = text.split(term).length - 1
      local += Math.min(0.5 + occurrences * 0.15, 1.5)
    }
    if (local > 0) {
      matched += 1
      score += local * weight
    }
  }

  if (matched > 1) score *= 1 + (matched - 1) * 0.3
  return { score, matched }
}

