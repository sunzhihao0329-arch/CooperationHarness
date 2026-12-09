// The single gate that decides whether a suite may write into the DELIVERED bundle.
//
// Why this exists: the delivered bundle is only consistent immediately after `finalize.mjs` seals
// it. Anything written afterwards silently invalidates `SHA256SUMS.txt` while the files on disk
// keep looking authoritative — the failure the reviewers kept finding, where three suite logs and
// a document were rewritten minutes after the hash was taken and nothing re-sealed.
//
// The rule used to be "remember to run finalize last". A rule that depends on memory is not a
// rule. This module makes the wrong thing impossible instead: a suite may write into the delivery
// directory ONLY when a writer token names that exact directory.
//
// WHY A PATH-BOUND TOKEN AND NOT A BOOLEAN — an allow-rule rather than a flag
//
// An allow rule fails SAFE: if the token is absent or wrong, the write does not happen and the
// refusal is printed, which is a visible event. A boolean switch fails UNSAFE: the flag is set
// once, inherited by everything downstream, and the forbidden write simply happens with nothing to
// notice. One failure mode is "did nothing", the other is "did the thing it must not do".
//
// This is the same reasoning as `deletableBackups` requiring `=== true` rather than a truthy check:
// permission to do something destructive must be positively demonstrated at the point of use, not
// inherited from an earlier decision made somewhere else.
//
// WHY A PATH-BOUND TOKEN AND NOT A BOOLEAN
//   A plain `if (process.env.CH_BUNDLE_WRITER) allow()` is defeated by inheritance: any child of a
//   process that set it once inherits the flag, and a script that sets it for itself always
//   passes. Binding the token to the destination path removes both escapes — pointing the token at
//   a temporary directory is not permission to write the delivered bundle, and an inherited token
//   aimed elsewhere is refused.
//
// WHO SETS THE TOKEN
//   `finalize.mjs` sets CH_BUNDLE_WRITER to the directory it is itself writing, immediately before
//   it spawns a suite. Nothing else should set it. A suite run by hand has no token, so it cannot
//   write the bundle at all — it must be given `--out <temporary directory>` or run via finalize.

import { dirname, resolve, sep } from 'node:path'

/** The delivered bundle. Kept in one place so the guard and its tests cannot disagree. */
export const DELIVERED_BUNDLE = 'C:\\Users\\Daniel\\AppData\\Local\\Temp\\ch-v4-evidence'

/** Normalise for comparison: absolute, no trailing separator, case-insensitive on Windows. */
export function normaliseDir(p) {
  let out = resolve(String(p || ''))
  while (out.length > 1 && out.endsWith(sep)) out = out.slice(0, -1)
  return out.toLowerCase()
}

/**
 * Throw unless writing into `targetDir` is permitted.
 *
 * `targetDir` is the directory the caller is about to write INTO (the evidence/output directory),
 * not the individual file. Permitted when:
 *   - the target is not the delivered bundle at all (temp dirs, --out, scratch); or
 *   - CH_BUNDLE_WRITER names exactly that directory.
 *
 * Everything else — no token, or a token for some other path — is refused with a non-zero exit.
 */
export function assertMayWrite(targetDir, what) {
  const target = normaliseDir(targetDir)
  const delivered = normaliseDir(DELIVERED_BUNDLE)
  if (target !== delivered) return { allowed: true, why: 'target is not the delivered bundle' }

  const token = process.env.CH_BUNDLE_WRITER
  if (!token) {
    fail(targetDir, what, 'CH_BUNDLE_WRITER is not set')
  }
  if (normaliseDir(token) !== target) {
    fail(targetDir, what, 'CH_BUNDLE_WRITER names ' + token + ', not the delivery directory')
  }
  return { allowed: true, why: 'CH_BUNDLE_WRITER names this exact directory' }
}

function fail(targetDir, what, reason) {
  const message = [
    '',
    'REFUSING TO WRITE INTO THE DELIVERED BUNDLE',
    '  attempted write: ' + (what || 'a file') ,
    '  destination:     ' + targetDir,
    '  reason:          ' + reason,
    '',
    'The delivered bundle is only self-consistent immediately after finalize.mjs seals it.',
    'Writing into it afterwards invalidates SHA256SUMS.txt while leaving the files looking',
    'authoritative, which is exactly the drift this guard exists to prevent.',
    '',
    'Do one of these instead:',
    '  - run the suite through finalize.mjs, which sets the writer token for you and reseals; or',
    '  - write to a temporary directory:  finalize.mjs --out <temp dir>',
    '',
  ].join('\n')
  process.stderr.write(message)
  process.exit(9)
}
