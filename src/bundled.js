// Installation of skills bundled inside the plugin.
// The DSH skill provider only scans one level of a skill root, so a bundled
// skill must be copied out to <root>/<name>/ with its own SKILL.md intact.

import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Resolve the package directory regardless of how the plugin was loaded. */
export function packageRoot() {
  return fileURLToPath(new URL('..', import.meta.url))
}

async function readFrontmatterName(skillDir) {
  try {
    const text = await readFile(join(skillDir, 'SKILL.md'), 'utf8')
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
    if (!m) return null
    const n = /^name:\s*(.+)$/m.exec(m[1])
    return n ? n[1].trim() : null
  } catch {
    return null
  }
}

/**
 * Install every directory under `bundled-skills/` into the target skill root.
 * Existing directories are replaced so an upgraded bundle refreshes the copy.
 */
export async function installBundledSkills(options) {
  const { targetRoot, bundledDir, dryRun = false, only } = options
  const report = {
    action: 'knowledge_install_skills',
    bundledDir,
    targetRoot,
    dryRun: Boolean(dryRun),
    installed: [],
    skipped: [],
    error: null,
  }

  if (!existsSync(bundledDir)) {
    report.error = 'no bundled skills directory at ' + bundledDir
    return report
  }

  let dirents
  try {
    dirents = await readdir(bundledDir, { withFileTypes: true })
  } catch (error) {
    report.error = 'cannot read bundled skills: ' + String(error.message || error)
    return report
  }

  const wanted = Array.isArray(only) && only.length > 0 ? new Set(only) : null

  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    const source = join(bundledDir, dirent.name)
    const declared = await readFrontmatterName(source)
    if (!declared) {
      report.skipped.push({ name: dirent.name, reason: 'no valid SKILL.md frontmatter' })
      continue
    }
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(declared)) {
      report.skipped.push({ name: declared, reason: 'skill name is not kebab-case' })
      continue
    }
    if (wanted && !wanted.has(declared)) continue

    const destination = join(targetRoot, declared)
    if (dryRun) {
      report.installed.push({ name: declared, from: source, to: destination, planned: true })
      continue
    }
    await mkdir(targetRoot, { recursive: true })
    await rm(destination, { recursive: true, force: true })
    await cp(source, destination, { recursive: true })
    report.installed.push({ name: declared, from: source, to: destination })
  }

  return report
}
