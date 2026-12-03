// Local retrieval counters.
//
// The only way to know whether an entry earns its place is whether anything ever
// searches it. This records hits per entry in a small local file; it is advisory
// input for a cleanup decision, never an automatic deletion rule.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'

/** Read the counter file; returns an empty map when it is absent or unreadable. */
export async function readUsage(counterPath) {
  if (!existsSync(counterPath)) return { entries: {}, updatedAt: null }
  try {
    const parsed = JSON.parse(await readFile(counterPath, 'utf8'))
    return { entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {}, updatedAt: parsed.updatedAt || null }
  } catch {
    return { entries: {}, updatedAt: null }
  }
}

// Writes to one counter file are serialized in this process. Read-modify-write
// without this loses almost every increment when searches overlap, which makes
// the never-used report misleading rather than merely imprecise.
const writeChains = new Map()

function queueWrite(counterPath, task) {
  const previous = writeChains.get(counterPath) || Promise.resolve()
  const next = previous.then(task, task)
  // Keep the chain entry only until this task settles, so the map does not grow.
  writeChains.set(counterPath, next.finally(() => {
    if (writeChains.get(counterPath) === next) writeChains.delete(counterPath)
  }))
  return next
}

/**
 * Record one search: bump the counters for every entry that matched.
 * Writes are best-effort; a counter failure must never break a search.
 */
export async function recordUsage(counterPath, matches, now = new Date()) {
  return queueWrite(counterPath, async () => {
    try {
      const usage = await readUsage(counterPath)
      const iso = now.toISOString()
      for (const match of matches) {
        const key = match.name
        const current = usage.entries[key] || { hits: 0, firstUsed: iso, lastUsed: null }
        current.hits += 1
        current.lastUsed = iso
        if (!current.firstUsed) current.firstUsed = iso
        usage.entries[key] = current
      }
      await mkdir(dirname(counterPath), { recursive: true })
      await writeFile(
        counterPath,
        JSON.stringify({ updatedAt: iso, entries: usage.entries }, null, 2) + '\n',
        'utf8',
      )
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })
}

/**
 * Report entries by usage so a cleanup decision has evidence.
 * Entries never returned by a search are the first candidates for retirement,
 * but the report only advises: nothing is deleted here.
 */
export async function usageReport(counterPath, knownNames, options = {}) {
  const idleDays = Number.isFinite(options.idleDays) ? options.idleDays : 60
  const now = options.now instanceof Date ? options.now : new Date()
  const usage = await readUsage(counterPath)
  const never = []
  const idle = []
  const active = []

  for (const name of knownNames) {
    const record = usage.entries[name]
    if (!record) {
      never.push(name)
      continue
    }
    const last = record.lastUsed ? Date.parse(record.lastUsed) : Number.NaN
    const ageDays = Number.isFinite(last) ? Math.floor((now.getTime() - last) / 86400000) : null
    if (ageDays !== null && ageDays > idleDays) {
      idle.push({ name, hits: record.hits, lastUsed: record.lastUsed, ageDays })
    } else {
      active.push({ name, hits: record.hits, lastUsed: record.lastUsed })
    }
  }

  return {
    action: 'knowledge_usage',
    counterPath,
    updatedAt: usage.updatedAt,
    idleDays,
    total: knownNames.length,
    neverUsedCount: never.length,
    neverUsed: never,
    idleCount: idle.length,
    idle,
    activeCount: active.length,
    note:
      'neverUsed and idle entries are candidates for consolidation or retirement, not automatic deletions. ' +
      'An entry can be idle and still be worth keeping as a reference; decide from the content.',
  }
}
