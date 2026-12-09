// A transaction that is run again when InnoDB ends it on a lock.
//
// The helpers that recompute clip and sentence states lock a clip or a
// sentence with all its votes. Beside live voting, or beside a second scrub of
// an account that voted on the same item, two transactions can each hold a
// lock the other waits for: InnoDB rolls one back with ER_LOCK_DEADLOCK, and
// MySQL's advice is to run it again, whole. A lock wait that times out
// (ER_LOCK_WAIT_TIMEOUT) rolls back only its statement; the ROLLBACK below
// undoes the rest, so a second run starts clean either way.

import type { Query } from './query'

const LOCK_ERRORS = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])

const lockErrorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && LOCK_ERRORS.has(code) ? code : undefined
}

/**
 * Runs work between START TRANSACTION and COMMIT and returns its result. Any
 * error rolls the transaction back. A deadlock or a lock wait timeout runs the
 * work again, whole, up to attempts times in all, delayMs times the attempt
 * apart; any other error, or the last attempt's, is thrown as it came. The
 * work must read what it needs inside the transaction, so that a second
 * attempt reads it again. query must run every statement on one connection,
 * never a pool, and the work must not call runInTransaction itself: a second
 * START TRANSACTION commits the first.
 */
export const runInTransaction = async <T>(
  query: Query,
  work: () => Promise<T>,
  {
    attempts = 3,
    delayMs = 200,
    log,
  }: {
    attempts?: number
    delayMs?: number
    log?: (line: string) => void
  } = {}
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    await query('START TRANSACTION')
    try {
      const result = await work()
      await query('COMMIT')
      return result
    } catch (error) {
      // A connection that cannot roll back has lost the transaction already;
      // the work's error says more than the rollback's.
      await query('ROLLBACK').catch(() => undefined)
      const code = lockErrorCode(error)
      if (!code || attempt >= attempts) throw error
      log?.(
        `${code}: the transaction was rolled back, running it again (attempt ${
          attempt + 1
        } of ${attempts})`
      )
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt))
    }
  }
}
