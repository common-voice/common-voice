// A transaction run again when InnoDB rolls it back as a deadlock victim, or
// a lock wait in it times out.
//
// The helpers that change clip and sentence states lock a clip or sentence and
// all its votes. Run beside live voting, or beside a second scrub of an account
// that voted on the same item, two transactions can each hold a lock the other
// waits for: InnoDB rolls one back with ER_LOCK_DEADLOCK. MySQL's advice is to
// run such a transaction again, whole.

import type { Query } from '../clips'

// The transaction is rolled back (a deadlock), or its last statement is and
// the ROLLBACK below undoes the rest (a lock wait timeout): either way a
// second run starts clean.
const RETRYABLE = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'])

const isRetryable = (error: unknown): boolean =>
  RETRYABLE.has((error as { code?: unknown } | null)?.code as string)

/**
 * Runs work in a transaction (START TRANSACTION, COMMIT), and returns what it
 * returns. Any error rolls the transaction back. A deadlock or a lock wait
 * timeout runs it again, whole, up to attempts times, delayMs times the
 * attempt apart; any other error, or the last attempt's, is thrown. The work
 * reads everything it needs inside the transaction: a second attempt reads it
 * again.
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
      // A connection that cannot roll back has lost the transaction already:
      // the work's own error tells more.
      await query('ROLLBACK').catch(() => undefined)
      if (attempt >= attempts || !isRetryable(error)) throw error
      const { code } = error as { code: string }
      const next = `attempt ${attempt + 1} of ${attempts}`
      log?.(
        `${code}: the transaction was rolled back, running it again (${next})`
      )
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt))
    }
  }
}
