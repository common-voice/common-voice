// db-migrate ships no types: its db object is typed any.
/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Gives every clip the state its votes give.
//
// Recomputes each clip's is_valid and validated_at from its votes, and clears
// has_valid_clip on the sentences whose last validated clip it un-validates.
//
// It reads the clips by id ranges, without locks, and writes each range's
// stale clips in lists of 1,000, each list in its own transaction (START
// TRANSACTION, COMMIT): a list's clip states, sentence flags and backup rows
// commit together, with or without db-migrate's own transaction, and a live
// vote waits for one list at most. A list that live voting deadlocks is
// rolled back and run again, up to 3 times. A list that fails is rolled back
// and the error thrown; the lists committed before it stay written, and a
// second run finds nothing to change in them. db-migrate does not record the
// migration as run, and the server's maintenance, which skips its later steps
// for this start, does not mark the app version as done: the next pod that
// starts runs them again. To run it sooner: yarn migrate:production up in
// server/, or the environment's migrate:* script.
//
// Each changed clip (its id, is_valid and validated_at before, the state
// written, and the up and down votes it was written from) and each cleared
// sentence id is kept first in the two backup tables below. They stay after
// up: down restores from them and drops them, and nothing else does. Drop
// them by hand once this release is trusted.
//
import {
  ClipStateBackup,
  createClipStateBackup,
  recomputeAllClipStates,
  restoreClipStateBackup,
} from '../migration-helpers'

const BACKUP: ClipStateBackup = {
  clips: 'backup_20261208120000_clip_states',
  sentences: 'backup_20261208120000_clip_state_sentences',
}

const queryOf =
  (db: any) =>
  (sql: string, params?: unknown[]): Promise<any> =>
    params === undefined ? db.runSql(sql) : db.runSql(sql, params)

export const up = async function (db: any): Promise<void> {
  const query = queryOf(db)
  await createClipStateBackup(query, BACKUP)
  const counts = await recomputeAllClipStates(query, {
    transactionPerList: true,
    backup: BACKUP,
    log: line => console.log(line),
  })
  console.log(
    `Recomputed ${counts.clips} clip states; ${counts.sentences} sentences lost their validated clip`
  )
}

export const down = async function (db: any): Promise<void> {
  const query = queryOf(db)
  // db-migrate's --dry-run resolves every query with undefined.
  const [{ n } = { n: 0 }] =
    (await query(
      `SELECT COUNT(*) AS n FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?)`,
      [BACKUP.clips, BACKUP.sentences]
    )) ?? []
  if (Number(n) === 0) {
    console.warn('No backup of clip states: nothing to restore')
    return
  }
  // One table alone was dropped or never made: restoring half would leave
  // the clips and the sentence flags out of step.
  if (Number(n) === 1)
    throw new Error(
      `Only one of ${BACKUP.clips} and ${BACKUP.sentences} exists: not restoring`
    )
  const counts = await restoreClipStateBackup(query, BACKUP)
  console.log(
    `Restored ${counts.clips} clip states and ${counts.sentences} sentence flags`
  )
  await query('DROP TABLE IF EXISTS ??, ??', [BACKUP.clips, BACKUP.sentences])
}
