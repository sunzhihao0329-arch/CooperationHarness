// Byte-exact hashing and full-tree manifests.
//
// Two things here are load-bearing for data safety:
//
//   1. Files are hashed from their raw bytes. An earlier version hashed a string
//      decoded as UTF-8, which made two different byte sequences with the same
//      decoded text (0x80 and 0x81 both decode through a replacement character)
//      compare equal. That is a silent "nothing changed" on a file that did change.
//
//   2. A "tree" here means everything a directory holds: regular files by raw
//      bytes and size, empty directories (which a file walk forgets), symbolic
//      links by their target without following them, and anything else as `other`.
//      Drift detection compares these, so a file added beside SKILL.md counts, and
//      a link swapped in where a file used to be counts too.
//
// Both are used only for forward comparison — is this what we recorded, and is
// that what we are about to replace. Nothing here is used to restore anything;
// that direction was deliberately left out of this version.

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'

/** Kinds a manifest entry can have. `other` is a device, socket or FIFO. */
export const TREE_KINDS = Object.freeze(['file', 'dir', 'link', 'other'])

/** SHA-256 of the raw bytes. A string is hashed as UTF-8, which is a chosen encoding, not a guess. */
export function contentHashOf(input) {
  const hash = createHash('sha256')
  // Buffer.isBuffer is the unambiguous check; a Uint8Array (what some callers hold)
  // must also be hashed as bytes rather than coerced to "1,2,3".
  if (Buffer.isBuffer(input)) {
    hash.update(input)
  } else if (input instanceof Uint8Array) {
    hash.update(Buffer.from(input.buffer, input.byteOffset, input.byteLength))
  } else if (typeof input === 'string') {
    hash.update(input, 'utf8')
  } else {
    throw new TypeError('contentHashOf expects a Buffer, a Uint8Array or a string')
  }
  return hash.digest('hex')
}

function compareEntries(a, b) {
  if (a.path < b.path) return -1
  if (a.path > b.path) return 1
  return 0
}

/**
 * Walk `root` and describe everything in it.
 *
 * Returns `{ ok: true, root, entries, contentHash }`, or
 * `{ ok: false, code: 'unsupported' | 'unreadable', error, path }` when something
 * cannot be classified or read. It never silently skips an entry: a manifest with
 * a hole in it would report "no drift" for the very file that changed.
 *
 * `root` itself becomes the single entry `.` so an empty top directory is still
 * distinguishable from a missing one.
 */
export async function treeManifest(root) {
  const base = String(root)
  const entries = []

  async function visit(relPath, absPath) {
    let info
    try {
      // lstat, never stat: a symbolic link must be recorded as a link, not followed.
      info = await lstat(absPath)
    } catch (error) {
      return { ok: false, code: 'unreadable', path: absPath, error: String(error.message || error) }
    }

    if (info.isSymbolicLink()) {
      try {
        const target = await readlink(absPath)
        entries.push({ kind: 'link', path: relPath, target })
      } catch (error) {
        return { ok: false, code: 'unreadable', path: absPath, error: String(error.message || error) }
      }
      return { ok: true }
    }

    if (info.isDirectory()) {
      entries.push({ kind: 'dir', path: relPath })
      let dirents
      try {
        dirents = await readdir(absPath, { withFileTypes: true })
      } catch (error) {
        return { ok: false, code: 'unreadable', path: absPath, error: String(error.message || error) }
      }
      const names = dirents.map((dirent) => dirent.name).sort()
      for (const name of names) {
        const childRel = relPath === '.' ? name : relPath + '/' + name
        const step = await visit(childRel, join(absPath, name))
        if (!step.ok) return step
      }
      return { ok: true }
    }

    if (info.isFile()) {
      let bytes
      try {
        bytes = await readFile(absPath)
      } catch (error) {
        return { ok: false, code: 'unreadable', path: absPath, error: String(error.message || error) }
      }
      entries.push({ kind: 'file', path: relPath, hash: contentHashOf(bytes), size: bytes.length })
      return { ok: true }
    }

    // A device, socket or FIFO is real and occupies a name. It cannot be hashed, so
    // it is recorded as `other` — it still participates in drift detection.
    entries.push({ kind: 'other', path: relPath })
    return { ok: true }
  }

  const walked = await visit('.', base)
  if (!walked.ok) return walked
  entries.sort(compareEntries)
  return { ok: true, root: base, entries, contentHash: contentHashOf(JSON.stringify(entries)) }
}

/** Field-by-field comparison of two entries, or false when their kinds differ. */
function entryEqual(a, b) {
  if (a.kind !== b.kind || a.path !== b.path) return false
  if (a.kind === 'file') return a.hash === b.hash && a.size === b.size
  if (a.kind === 'link') return a.target === b.target
  return true
}

/**
 * True when two manifests describe the same tree: same kinds, paths, hashes,
 * link targets and sizes. Deliberately total — an extra empty directory or a link
 * pointing somewhere new both make it false.
 */
export function treeManifestsEqual(a, b) {
  const left = Array.isArray(a) ? a : a && Array.isArray(a.entries) ? a.entries : null
  const right = Array.isArray(b) ? b : b && Array.isArray(b.entries) ? b.entries : null
  if (!left || !right) return false
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort(compareEntries)
  const sortedRight = [...right].sort(compareEntries)
  for (let i = 0; i < sortedLeft.length; i += 1) {
    if (!entryEqual(sortedLeft[i], sortedRight[i])) return false
  }
  return true
}

/**
 * Every way in which `live` differs from `recorded`, as readable sentences.
 * An empty array means the trees match. Used for the report, not for the decision:
 * the decision is treeManifestsEqual.
 */
export function treeDifferences(recorded, live) {
  const left = Array.isArray(recorded) ? recorded : []
  const right = Array.isArray(live) ? live : []
  const byPath = new Map(left.map((entry) => [entry.path, entry]))
  const livePaths = new Set(right.map((entry) => entry.path))
  const out = []
  for (const entry of right) {
    const was = byPath.get(entry.path)
    if (!was) out.push('added: ' + entry.path + ' (' + entry.kind + ')')
    else if (!entryEqual(was, entry)) {
      if (was.kind !== entry.kind) out.push('kind changed: ' + entry.path + ' ' + was.kind + ' -> ' + entry.kind)
      else if (entry.kind === 'file') out.push('content changed: ' + entry.path)
      else if (entry.kind === 'link') out.push('link target changed: ' + entry.path)
    }
  }
  for (const entry of left) {
    if (!livePaths.has(entry.path)) out.push('removed: ' + entry.path + ' (' + entry.kind + ')')
  }
  return out
}
