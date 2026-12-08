// db-migrate ships no types: its db object is typed any.
/* eslint-disable @typescript-eslint/no-explicit-any */
//
// 2020 - Give every clip the state its votes give.
//
// Recomputes each clip's is_valid and validated_at from its votes, and clears
// has_valid_clip on the sentences whose last validated clip it un-validates.
//
// It runs each id range in its own transaction (START TRANSACTION, COMMIT),
// so a range's clip states and sentence flags commit together, with or
// without db-migrate's own transaction (--non-transactional), and a range's
// locks are held only while it works on that range. A range that live voting
// deadlocks is rolled back and run again, up to 3 times. A range that fails is
// rolled back; the ranges committed before it stay written, and a second run
// finds nothing to change in them. db-migrate does not record it as run, but the
// server's maintenance logs the error and still marks this app version as
// done: the next run is at the next app version's deploy, or by running the
// migrations again in a pod (yarn migrate:production in server/, or the
// environment's migrate:* script).
//
import { recomputeAllClipStates } from '../migration-helpers'

export const up = async function (db: any): Promise<void> {
  const query = (sql: string, params?: unknown[]) =>
    params === undefined ? db.runSql(sql) : db.runSql(sql, params)
  const counts = await recomputeAllClipStates(query, {
    transactionPerRange: true,
    log: line => console.log(line),
  })
  console.log(
    `Recomputed ${counts.clips} clip states; ${counts.sentences} sentences lost their validated clip`
  )
}

export const down = async function (): Promise<null> {
  // The earlier states are not kept: nothing to restore them from.
  console.warn('This migration cannot be safely rolled back')
  return null
}
