// Failure vocabulary shared by pull, stage, flush, publish and the lock.
//
// Two properties matter more than the wording:
//
//   1. Every failure has a stable `code`, so a caller (or a test) can assert on it
//      instead of matching a message that will be reworded later.
//   2. Every code is classified as either transient or recovery-required. A
//      transient failure may succeed if it is simply tried again. A
//      recovery-required failure means the machine is in a state a retry cannot
//      safely repair — a partial replacement, a backup the user may still want, a
//      lock left behind by another process — so the next run must stop and ask a
//      human rather than guess, retry, or "clean up". Classifying this here, once,
//      keeps a nightly unattended run from ever taking the guess.

export const ERROR_CODES = Object.freeze({
  // Pull, before any write.
  SOURCE_INCOMPLETE: 'source_incomplete',
  SOURCE_TRUNCATED: 'source_truncated',
  UNMANAGED_TARGET: 'unmanaged_target',
  BASELINE_CHANGED: 'baseline_changed',
  BASELINE_KEPT_LOCAL: 'baseline_kept_local',
  BASELINE_RECORD_NEEDED: 'baseline_record_needed',
  BASELINE_RECORDED: 'baseline_recorded',
  MANIFEST_OTHER_ROOT: 'manifest_other_root',
  MANIFEST_ENTRY_MISSING: 'manifest_entry_missing',
  BACKUP_INCOMPLETE: 'backup_incomplete',

  // Pull, write phase.
  REPLACE_INCOMPLETE: 'replace_incomplete',
  BACKUP_PRESENT: 'backup_present',
  // The backup directories could not be enumerated. Nothing may be deleted on a guess,
  // so this refuses the whole run instead of treating the container as a leftover.
  BACKUP_SCAN_FAILED: 'backup_scan_failed',
  // The kept-backup marker could not be written, so the next pull may mistake this run's
  // kept backup for an unfinished one. That must not be reported as a clean sync.
  BACKUP_MARKER_FAILED: 'backup_marker_failed',

  // Manifest.
  MANIFEST_UNREADABLE: 'manifest_unreadable',

  // Shared housekeeping.
  CLEANUP_FAILED: 'cleanup_failed',
  LOCK_RELEASE_FAILED: 'lock_release_failed',
  // Release found a lock that is no longer this run's. Not a failure of ours and not a
  // state a person has to repair: the lock that IS there belongs to somebody else and
  // is deliberately left alone. Still `released: false`, because this run did not
  // release anything.
  LOCK_RELEASE_SKIP_NOT_OWNER: 'lock_release_skip_not_owner',

  // Lock.
  RECOVERY_REQUIRED: 'recovery_required',
  LOCK_TIMEOUT: 'lock_timeout',

  // Staging / flush.
  STAGING_READ_FAILED: 'staging_read_failed',
  QUARANTINE_CORRUPT: 'quarantine_corrupt',

  // Publish.
  PUSH_UNVERIFIED: 'push_unverified',
  // The target branch advanced while this publish was running. Distinct from a content
  // difference: nothing is wrong with the candidate, the base simply moved. A retry
  // against the new tip is the correct next step.
  REMOTE_ADVANCED: 'remote_advanced',
  // NOTE: there is no `unchanged_unverified` code. An earlier round registered one, but the
  // shipped classifier reports `tip_unverified` (the read failed) and `remote_missing` (the
  // read succeeded and returned nothing), so that constant was never emitted. It was removed
  // rather than left as a plausible-looking name for the next reader to pick up.
  // The branch tip could not be read at all, so nothing can be said about whether the branch
  // moved or whether the content matches. Distinct from `remote_advanced` (the branch DID
  // move) and from a content difference (the content WAS compared and differs).
  TIP_UNVERIFIED: 'tip_unverified',
  // The read succeeded but returned nothing: the branch no longer exists on the remote.
  // A fact about the remote, not about this run's connectivity.
  REMOTE_MISSING: 'remote_missing',

  // Hashing.
  UNSUPPORTED: 'unsupported',
})

/**
 * Codes a retry cannot resolve on its own. Everything else in ERROR_CODES is
 * transient: the operation simply did not succeed this time.
 *
 * `replace_incomplete` is on the list for the same reason `backup_present` is:
 * the tree may be half replaced and the only safe next step is a person deciding
 * what to keep. `baseline_recorded` is not a failure at all and is deliberately
 * absent — it is a success that asks the caller to run once more.
 */
const RECOVERY_CODES = new Set([
  ERROR_CODES.REPLACE_INCOMPLETE,
  ERROR_CODES.BACKUP_PRESENT,
  ERROR_CODES.RECOVERY_REQUIRED,
  ERROR_CODES.BASELINE_CHANGED,
  ERROR_CODES.BASELINE_RECORD_NEEDED,
  ERROR_CODES.MANIFEST_OTHER_ROOT,
  ERROR_CODES.MANIFEST_ENTRY_MISSING,
  ERROR_CODES.BACKUP_INCOMPLETE,
  ERROR_CODES.BACKUP_SCAN_FAILED,
  ERROR_CODES.BACKUP_MARKER_FAILED,
  ERROR_CODES.UNMANAGED_TARGET,
  ERROR_CODES.QUARANTINE_CORRUPT,
  ERROR_CODES.SOURCE_INCOMPLETE,
  ERROR_CODES.SOURCE_TRUNCATED,
])

/** True when the caller must get a human involved before trying again. */
export function isRecoveryRequired(code) {
  return RECOVERY_CODES.has(String(code || ''))
}

/** True when trying the same operation again is a reasonable next step. */
export function isTransient(code) {
  return !isRecoveryRequired(code)
}

/**
 * Human-facing recovery advice for each failure.
 *
 * These sentences are what the model relays to the user, so they say what state
 * the machine is in and what action is required — never "try again" when trying
 * again will not help, and never anything that implies cleanup happens by
 * itself.
 */
export function recoveryAdvice(code, details = {}) {
  const pick = (value) => (typeof value === 'string' && value !== '' ? value : null)
  switch (code) {
    case ERROR_CODES.REPLACE_INCOMPLETE: {
      const dir = pick(details.backupDir) || 'the backup directory named above'
      return (
        'The replacement did not finish. Nothing was rolled back automatically. ' +
        'The previous skill directories were moved into ' + dir + ' — copy anything you need from there ' +
        'and repair the skill folder by hand. The next knowledge_pull will refuse to run until that ' +
        'backup is gone, because a leftover backup may contain the only copy of a file you still want. ' +
        'Once you no longer need its contents, run knowledge_pull with discard_backup set to true; ' +
        'that deletes the backup directory and everything in it.'
      )
    }
    case ERROR_CODES.BACKUP_PRESENT: {
      const dir = pick(details.backupDir) || 'the backup directory named above'
      return (
        'A backup directory from an earlier, unfinished replacement is still present at ' + dir + '. ' +
        'It holds the skill directories as they were before that replacement. If you need any of them, ' +
        'copy them out now. Nothing is deleted automatically. When you have confirmed you do not need ' +
        'its contents, run knowledge_pull with discard_backup set to true to delete it and let the ' +
        'next pull proceed.'
      )
    }
    case ERROR_CODES.BASELINE_CHANGED: {
      return (
        'The locally installed skill directories no longer match the state recorded when they were ' +
        'pulled, so this pull wrote nothing. Either set the local copy back the way it was, or run ' +
        'knowledge_pull again with overwrite_with_backup=true to replace it while keeping a backup of ' +
        'your current version.'
      )
    }
    case ERROR_CODES.UNMANAGED_TARGET: {
      return (
        'A directory name this pull needs is already used by a skill this plugin did not write. ' +
        'Nothing was written or changed. Rename or remove that directory yourself if it is obsolete, ' +
        'or keep it — the plugin will not overwrite or delete a directory it does not own.'
      )
    }
    case ERROR_CODES.BASELINE_RECORD_NEEDED: {
      return (
        'These entries were installed by an older version that did not record what they contained, so ' +
        'this pull cannot tell whether the local copies have been edited. Nothing was written. Run ' +
        'knowledge_pull once with record_baseline set to true, after confirming the current skill ' +
        'directories are the state you want as the baseline; then run the pull again.'
      )
    }
    case ERROR_CODES.MANIFEST_OTHER_ROOT: {
      return (
        'The recorded sync state belongs to a different skill folder. Nothing was written. Point the ' +
        'plugin at that folder, or use a sync manifest for this folder (manifestPath), rather than ' +
        'having one folder take over the other one\'s state.'
      )
    }
    case ERROR_CODES.MANIFEST_ENTRY_MISSING: {
      return (
        'The recorded sync state names skill directories that are no longer present here, so a ' +
        'baseline cannot be recorded from them. Nothing was written. Find what removed them, then ' +
        'run the pull again from a state that actually matches the record.'
      )
    }
    case ERROR_CODES.BACKUP_SCAN_FAILED: {
      return (
        'The backup directories could not be listed, so this run deleted nothing and wrote nothing. That ' +
        'is deliberate: a directory that cannot be read cannot be told apart from a backup you asked to ' +
        'keep, and `discard_backup` deletes recursively, so guessing here could destroy the only copy of ' +
        'content that is still wanted. Fix access to the paths named above (a file lock, permissions, or ' +
        'a tool holding the folder open) and run the pull again.'
      )
    }
    case ERROR_CODES.BACKUP_MARKER_FAILED: {
      return (
        'The overwrite succeeded and its backup was kept, but the marker that records it as a finished ' +
        'backup could not be written. Until that marker exists the next pull will read this backup as an ' +
        'unfinished one and stop with backup_present. Reproduce the failure (usually a permission or a ' +
        'name collision on the marker path named above), or delete that backup directory by hand once ' +
        'you no longer need what it holds.'
      )
    }
    case ERROR_CODES.BACKUP_INCOMPLETE: {
      return (
        'A backup of a locally changed skill directory could not be proven complete — the directory ' +
        'changed while it was being copied. Nothing was overwritten. Close whatever is editing those ' +
        'files and run the pull again.'
      )
    }
    case ERROR_CODES.SOURCE_INCOMPLETE: {
      return (
        'Part of the knowledge repository could not be read, so the source is possibly incomplete. ' +
        'Nothing was written to the skill folder. Run the pull again; if it fails the same way, the ' +
        'working clone is damaged and has to be removed by hand.'
      )
    }
    case ERROR_CODES.SOURCE_TRUNCATED: {
      return (
        'The source holds more documents than the configured limit, so this run would have synced only ' +
        'part of it. Nothing was written. Raise maxDocuments deliberately, or lower it only if a partial ' +
        'sync is really what you want.'
      )
    }
    case ERROR_CODES.RECOVERY_REQUIRED: {
      const paths = Array.isArray(details.lockPaths) ? details.lockPaths.filter(Boolean) : []
      const list = paths.length > 0 ? ' (' + paths.join(', ') + ')' : ''
      return (
        'Another process holds or appears to hold the lock for this resource' + list + '. This is not ' +
        'retried automatically and the lock is never taken over or removed by this tool, because it ' +
        'cannot tell a live owner from a crashed one. Check that no other sync, flush or publish is ' +
        'running; if none is, delete the lock path listed above by hand. A stale companion directory ' +
        'named <lock>.prepare-<id> beside it may be deleted by hand too, after the same check.'
      )
    }
    case ERROR_CODES.LOCK_TIMEOUT: {
      return 'Another run held the lock for longer than the wait allows. Nothing was changed; run it again.'
    }
    case ERROR_CODES.LOCK_RELEASE_FAILED: {
      return (
        'The lock could not be released, so this run cannot be considered finished. Look at the lock ' +
        'path named above; further runs will stop until it is gone.'
      )
    }
    case ERROR_CODES.LOCK_RELEASE_SKIP_NOT_OWNER: {
      return (
        'The lock at the path named above is no longer the one this run took — another run published ' +
        'its own lock there after this one started — so this run did not delete it. Nothing about ' +
        'that lock was changed; the process that owns it is still the only writer. No cleanup is ' +
        'needed for this message, but read the warnings above: this run wrote files while another run ' +
        'believed it was the only one, so review what it changed.'
      )
    }
    case ERROR_CODES.STAGING_READ_FAILED: {
      return (
        'Part of the staging folder could not be read. Nothing was uploaded or deleted this time, ' +
        'because acting on a partial list would treat unreadable items as already handled. Check the ' +
        'staging folder and its permissions, then run the flush again.'
      )
    }
    case ERROR_CODES.QUARANTINE_CORRUPT: {
      return (
        'The quarantine ledger cannot be parsed. It was left untouched rather than replaced, because ' +
        'replacing it would erase the record of items that were set aside. Read the file by hand and ' +
        'decide what belongs in it.'
      )
    }
    case ERROR_CODES.TIP_UNVERIFIED: {
      return (
        'The branch tip could not be read, so this run cannot tell whether the branch moved, whether the ' +
        'content is already there, or whether it differs. Nothing was published and nothing was removed. ' +
        'This is not a content problem and not an advance: it means the check itself could not run. Run it ' +
        'again once the remote is reachable; the staged document is still where it was.'
      )
    }
    case ERROR_CODES.REMOTE_MISSING: {
      return (
        'The remote branch this publish targets no longer exists. Nothing was published. If the branch was ' +
        'deleted on purpose, the next publish will recreate it from master; if it was not, check whether ' +
        'someone removed it before writing anything. This is not a content difference.'
      )
    }
    case ERROR_CODES.REMOTE_ADVANCED: {
      return (
        'The target branch moved while this publish was running — the base this run started from is no ' +
        'longer the tip — so the duplicate check would have compared against a tree that is already out ' +
        'of date. Nothing was published and nothing is wrong with the content: run the publish again and ' +
        'it will work against the new tip. This is reported separately from "the content differs" because ' +
        'the two need different actions.'
      )
    }
    case ERROR_CODES.CLEANUP_FAILED: {
      return (
        'The work finished but a temporary or backup directory could not be deleted. The path is named ' +
        'above; it is safe to delete by hand once you have confirmed nothing in it is still needed.'
      )
    }
    case ERROR_CODES.STAGING_READ_FAILED + ':upload':
      return 'Nothing was uploaded.'
    default:
      return null
  }
}

/**
 * Build the uniform `error` object carried by a report. `message` is the
 * human-readable line; `code` is what code and tests match on.
 */
export function failure(code, message, details = {}) {
  return {
    // `ok` is always present and always false: a caller must never have to treat a
    // missing field as "maybe it worked".
    ok: false,
    code: String(code),
    message: String(message || ''),
    recoveryRequired: isRecoveryRequired(code),
    ...(Object.keys(details).length > 0 ? { details } : {}),
  }
}
