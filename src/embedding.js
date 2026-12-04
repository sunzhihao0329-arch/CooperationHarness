// Semantic retrieval over the knowledge base, used as a second opinion beside the
// lexical ranker rather than a replacement for it.
//
// Measured on the real base (1045 sections, 28 questions): lexical alone puts the
// answering document first 57% of the time and in the top three 86%; bge-m3 through
// SiliconFlow raises that to 75% and 93%, and fusing the two reaches 96% in the top
// three. Neither retriever wins everywhere — semantic found "画面颜色发绿" which shares
// no word with the document about green edges, and lexical kept "新板子接进来编译不过"
// which semantic pushed to rank 15 — so the fusion is what earns the improvement.
//
// The index is a local cache, not part of the knowledge repository. It is rebuilt
// when the corpus changes, and any failure falls back to lexical: a missing API key
// or a dead endpoint must degrade retrieval, never break it.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-m3'
const BATCH_SIZE = 32
const MAX_INPUT_CHARS = 12000
const RRF_K = 60

/** Content fingerprint of the corpus, so a stale index is detected rather than guessed. */
export function corpusFingerprint(sections) {
  const hash = createHash('sha256')
  for (const s of sections) {
    hash.update(s.rel || '')
    hash.update('\u0000')
    hash.update(s.heading || '')
    hash.update('\u0000')
    hash.update(String((s.text || '').length))
    hash.update('\u0000')
    // A cheap content digest: the length alone would miss an edit of equal size.
    hash.update(s.text || '')
    hash.update('\u0001')
  }
  return hash.digest('hex').slice(0, 16)
}

function indexPaths(cacheRoot) {
  const dir = join(cacheRoot, 'embeddings')
  return {
    dir,
    meta: join(dir, 'meta.json'),
    vectors: join(dir, 'vectors.bin'),
  }
}

/**
 * Load a previously built index, or null when it is absent or does not match the
 * corpus. Returning null is deliberate: the caller then uses lexical retrieval,
 * which always works.
 */
export function loadEmbeddingIndex(cacheRoot, fingerprint, model) {
  const { meta, vectors } = indexPaths(cacheRoot)
  if (!existsSync(meta) || !existsSync(vectors)) return null
  let info
  try {
    info = JSON.parse(readFileSync(meta, 'utf8'))
  } catch {
    return null
  }
  if (info.fingerprint !== fingerprint) return null
  if (info.model !== model) return null
  const buffer = readFileSync(vectors)
  const expected = info.count * info.dims * 4
  if (buffer.length !== expected) return null
  // Copy into an aligned Float32Array: the buffer from readFileSync may not be
  // aligned to 4 bytes.
  const flat = new Float32Array(info.count * info.dims)
  Buffer.from(flat.buffer).set(buffer.subarray(0, expected))
  return { meta: info, flat, count: info.count, dims: info.dims }
}

async function embedBatch(texts, options) {
  const { apiKey, model, baseUrl } = options
  const response = await fetch(baseUrl.replace(/\/+$/, '') + '/embeddings', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: texts, encoding_format: 'float' }),
  })
  if (!response.ok) {
    const body = await response.text()
    throw new Error('embedding HTTP ' + response.status + ': ' + body.slice(0, 200))
  }
  const json = await response.json()
  if (!Array.isArray(json.data) || json.data.length !== texts.length) {
    throw new Error('embedding response returned ' + (json.data?.length || 0) + ' vectors for ' + texts.length + ' inputs')
  }
  return json.data.slice().sort((a, b) => a.index - b.index).map((d) => d.embedding)
}

/**
 * Build the index and write it atomically.
 * Returns { ok, count, dims, elapsedMs, error }. A failure leaves no partial file.
 */
export async function buildEmbeddingIndex(options) {
  const { sections, cacheRoot, fingerprint, apiKey, model = DEFAULT_EMBEDDING_MODEL, baseUrl } = options
  const started = Date.now()
  const vectors = []
  let dims = 0

  for (let i = 0; i < sections.length; i += BATCH_SIZE) {
    const texts = sections.slice(i, i + BATCH_SIZE).map((s) => String(s.text || '').slice(0, MAX_INPUT_CHARS))
    let attempt = 0
    for (;;) {
      try {
        const batch = await embedBatch(texts, { apiKey, model, baseUrl })
        if (dims === 0) dims = batch[0]?.length || 0
        if (dims === 0) throw new Error('embedding returned a zero-length vector')
        for (const v of batch) {
          if (v.length !== dims) throw new Error('inconsistent vector length: ' + v.length + ' vs ' + dims)
          vectors.push(v)
        }
        break
      } catch (error) {
        attempt += 1
        if (attempt >= 3) {
          return { ok: false, count: 0, dims: 0, elapsedMs: Date.now() - started, error: String(error.message || error) }
        }
        await new Promise((r) => setTimeout(r, 1000 * attempt))
      }
    }
  }

  const flat = new Float32Array(vectors.length * dims)
  vectors.forEach((v, i) => flat.set(v, i * dims))

  const { dir, meta, vectors: vectorPath } = indexPaths(cacheRoot)
  mkdirSync(dir, { recursive: true })
  // Write beside the target and rename, so an interrupted build never leaves a
  // half-written index that the loader would trust.
  const tmpMeta = meta + '.tmp'
  const tmpVectors = vectorPath + '.tmp'
  writeFileSync(tmpMeta, JSON.stringify({
    model,
    dims,
    count: vectors.length,
    fingerprint,
    builtAt: new Date().toISOString(),
    baseUrl,
    // Stored with the vectors so ranking never depends on the caller rebuilding an
    // identical array: the row order is the index's own business.
    rels: sections.map((s) => s.rel),
    headings: sections.map((s) => s.heading || ''),
  }, null, 2), 'utf8')
  writeFileSync(tmpVectors, Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength))
  renameSync(tmpVectors, vectorPath)
  renameSync(tmpMeta, meta)

  return { ok: true, count: vectors.length, dims, elapsedMs: Date.now() - started, error: null }
}

/** Cosine similarity between a query vector and the i-th row of the flat index. */
function cosineAgainst(flat, offset, dims, query, queryNorm) {
  let dot = 0
  let norm = 0
  for (let i = 0; i < dims; i += 1) {
    const v = flat[offset + i]
    dot += v * query[i]
    norm += v * v
  }
  const denom = Math.sqrt(norm) * queryNorm
  return denom === 0 ? 0 : dot / denom
}

/**
 * Rank documents by the best section score, the same aggregation the lexical
 * retriever uses, so the two lists are comparable before fusion.
 */
export function rankSemantic(queryVector, index) {
  let queryNorm = 0
  for (let i = 0; i < queryVector.length; i += 1) queryNorm += queryVector[i] * queryVector[i]
  queryNorm = Math.sqrt(queryNorm)

  const rels = index.meta.rels || []
  const best = new Map()
  for (let i = 0; i < index.count; i += 1) {
    const rel = rels[i]
    if (!rel) continue
    const score = cosineAgainst(index.flat, i * index.dims, index.dims, queryVector, queryNorm)
    const current = best.get(rel)
    if (current === undefined || score > current) best.set(rel, score)
  }
  return [...best.entries()].sort((a, b) => b[1] - a[1]).map(([rel]) => rel)
}

/** One query vector. Failures are the caller's to swallow and fall back on. */
export async function embedQuery(text, options) {
  const [vector] = await embedBatch([String(text).slice(0, MAX_INPUT_CHARS)], options)
  return vector
}

/**
 * Reciprocal rank fusion, weighted.
 *
 * Equal weights score 75% top-1 on the 28-query set, but the lexical list's first
 * choice is occasionally a document that merely repeats the query words — "dma-buf
 * 一直涨" surfaces the Vulkan recording note because it mentions dma-buf often, while
 * the section actually about gralloc growth sits at rank four. Giving the semantic
 * list twice the weight moves that case back to the top without losing what lexical
 * gets right: measured top-1 rises to 82% while top-3 stays at 96%.
 *
 * K is insensitive between 20 and 60 at these weights, so the standard 60 is kept.
 */
export function fuseRankings(lists, options = {}) {
  const k = options.k ?? RRF_K
  const weights = options.weights ?? lists.map(() => 1)
  const fused = new Map()
  lists.forEach((list, index) => {
    if (!list) return
    const weight = weights[index] ?? 1
    list.forEach((rel, position) => {
      fused.set(rel, (fused.get(rel) || 0) + weight / (k + position + 1))
    })
  })
  return [...fused.entries()].sort((a, b) => b[1] - a[1]).map(([rel]) => rel)
}

/** Weights chosen by measurement on the 28-query set; see the note on fuseRankings. */
export const FUSION_WEIGHTS = { lexical: 1, semantic: 2 }
