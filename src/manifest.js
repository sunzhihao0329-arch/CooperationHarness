// The sync manifest: what this plugin installed, where it came from, and what
// each installed directory actually contained.
//
// Shape written by this version:
//
//   {
//     version: 2,
//     targetRoot:     "<absolute skill root>",
//     targetRootKey:  "<sha256 of the normalized root>",
//     syncedAt, branch, repository,
//     entries: [ { name, from, tree: [ ...treeManifest entries... ] } ]
//   }
//
// The `tree` is what makes safe replacement possible: before overwriting or
// deleting a managed directory the pull compares the recorded tree with what is
// on disk now. Version 0.5.4 wrote only `{ name, from }`, so such a manifest
// cannot answer that question — it needs one explicit `record_baseline` run, which
// is the migration described in the spec. Reading never guesses: an entry without
// a tree, or a manifest recorded for another root, produces a named refusal.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { contentHashOf } from './hashing.js'
import { failure } from './errors.js'

export const MANIFEST_VERSION = 2

/** Key that ties a manifest to one absolute skill root. */
export function targetRootKeyOf(targetRoot) {
  return contentHashOf(resolve(String(targetRoot)).replace(/\\/g, '/').toLowerCase())
}

/**
 * Read the manifest without deciding anything.
 *
 * Returns `{ ok: true, manifest: null }` when the file does not exist (first run),
 * `{ ok: true, manifest }` for a manifest of either version, and a failure with
 * `manifest_unreadable` when the file exists but cannot be parsed. An unparseable
 * manifest is *not* treated as "no manifest": doing so would delete the record and
 * then let a pull overwrite directories whose provenance was unknown.
 */
export async function readManifest(manifestPath) {
  if (!manifestPath) return { ok: true, manifest: null }
  let text
  try {
    text = await readFile(manifestPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, manifest: null }
    return failure('manifest_unreadable', 'cannot read the sync manifest: ' + String(error.message || error), {
      manifestPath,
    })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return failure('manifest_unreadable', 'the sync manifest is not valid JSON: ' + String(error.message || error), {
      manifestPath,
    })
  }
  const entries = Array.isArray(parsed && parsed.entries) ? parsed.entries : []
  return {
    ok: true,
    manifest: {
      raw: parsed,
      version: Number.isFinite(parsed?.version) ? Number(parsed.version) : 1,
      targetRoot: typeof parsed?.targetRoot === 'string' ? parsed.targetRoot : null,
      targetRootKey: typeof parsed?.targetRootKey === 'string' ? parsed.targetRootKey : null,
      syncedAt: typeof parsed?.syncedAt === 'string' ? parsed.syncedAt : null,
      branch: typeof parsed?.branch === 'string' ? parsed.branch : null,
      repository: typeof parsed?.repository === 'string' ? parsed.repository : null,
      entries: entries
        .map((entry) => ({
          name: entry && typeof entry.name === 'string' ? entry.name : null,
          from: entry && typeof entry.from === 'string' ? entry.from : null,
          tree: Array.isArray(entry && entry.tree) ? entry.tree : null,
        }))
        .filter((entry) => entry.name),
    },
  }
}

/**
 * Decide whether a manifest may be used for a pull that is about to replace
 * directories.
 *
 * `record_baseline` is the one-time migration switch: when the manifest is from
 * 0.5.4 (no trees) or was recorded for another root, passing it lets the *first*
 * run rewrite the manifest from what is on disk now. That is a decision only a
 * person can take, which is why it is an explicit argument that appears in the
 * tool schema with the confirmation stated in its description.
 *
 * Returns `{ ok: true, status: 'fresh' | 'v2' }` when the manifest is usable,
 * `{ ok: true, status: 'baseline_record_needed' | 'manifest_other_root', ... }` when
 * the caller must record a baseline, or a failure for anything else.
 */
export function assessManifest(manifest, key, options = {}) {
  if (!manifest) return { ok: true, status: 'fresh' }

  const missingTrees = manifest.entries.filter((entry) => !Array.isArray(entry.tree)).map((entry) => entry.name)
  const rootMismatch = manifest.targetRootKey !== null && manifest.targetRootKey !== key
  const keyAbsent = manifest.targetRootKey === null

  if (rootMismatch) {
    return {
      ok: true,
      // Not overridable: taking over another root's manifest is exactly the
      // "one folder claims another folder's provenance" failure this guards.
      status: 'manifest_other_root',
      overridable: false,
      recordedRoot: manifest.targetRoot,
      recordedKey: manifest.targetRootKey,
      affected: manifest.entries.map((entry) => entry.name),
    }
  }

  if (missingTrees.length > 0) {
    return {
      ok: true,
      status: 'baseline_record_needed',
      overridable: options.recordBaseline === true,
      affected: missingTrees,
      manifestVersion: manifest.version,
    }
  }

  if (keyAbsent) {
    // A manifest carrying trees but no root key cannot prove it belongs here.
    return {
      ok: true,
      status: 'baseline_record_needed',
      overridable: options.recordBaseline === true,
      affected: manifest.entries.map((entry) => entry.name),
      manifestVersion: manifest.version,
      reason: 'manifest has no targetRootKey',
    }
  }

  return { ok: true, status: 'v2' }
}

/**
 * Serialize a manifest. Written to a temporary sibling first and renamed, so a
 * crash leaves either the previous manifest or the new one, never a truncated one.
 */
export async function writeManifest(manifestPath, manifest) {
  if (!manifestPath) return { ok: true, skipped: true }
  const body = {
    version: MANIFEST_VERSION,
    targetRoot: manifest.targetRoot,
    targetRootKey: manifest.targetRootKey,
    syncedAt: manifest.syncedAt ?? null,
    branch: manifest.branch ?? null,
    repository: manifest.repository ?? null,
    entries: manifest.entries.map((entry) => ({
      name: entry.name,
      from: entry.from,
      tree: entry.tree,
    })),
  }
  const text = JSON.stringify(body, null, 2) + '\n'
  const temporary = String(manifestPath) + '.tmp-' + process.pid + '-' + Date.now()
  try {
    await mkdir(dirname(String(manifestPath)), { recursive: true })
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, manifestPath)
    return { ok: true }
  } catch (error) {
    return failure('manifest_unreadable', 'cannot write the sync manifest: ' + String(error.message || error), {
      manifestPath,
      temporaryPath: temporary,
    })
  }
}

/** The trees recorded for `names`, keyed by name; names without a usable tree are absent. */
export function recordedTrees(manifest) {
  const map = new Map()
  if (!manifest) return map
  for (const entry of manifest.entries) {
    if (Array.isArray(entry.tree)) map.set(entry.name, entry.tree)
  }
  return map
}

/** Names the previous pull installed. Only these may be replaced or removed. */
export function managedNames(manifest) {
  return new Set((manifest?.entries || []).map((entry) => entry.name))
}
