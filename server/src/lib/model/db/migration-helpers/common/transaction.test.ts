// runInTransaction on a real MySQL: commit, rollback, and the rerun of a
// transaction that a deadlock or a lock wait timeout ended.
//
// Runs on the MySQL the server tests use (CI's mysql service; locally the
// CV_MYSQLHOST, CV_MYSQLPORT, CV_DB_ROOT_USER, CV_DB_ROOT_PASS of the config),
// in a scratch database it creates and drops.

import * as mysql from 'mysql2/promise'
import { getConfig } from '../../../../../config-helper'
import type { Query } from './query'
import { runInTransaction } from './transaction'

const DB = `cv_test_transaction_${process.pid}`

let conn: mysql.Connection
let other: mysql.Connection
const query: Query = async (sql, params) => (await conn.query(sql, params))[0]

const connect = (database?: string) => {
  const { MYSQLHOST, MYSQLPORT, DB_ROOT_USER, DB_ROOT_PASS } = getConfig()
  return mysql.createConnection({
    host: MYSQLHOST,
    port: MYSQLPORT,
    user: DB_ROOT_USER,
    password: DB_ROOT_PASS,
    database,
  })
}

const values = async (): Promise<Record<number, number>> =>
  Object.fromEntries(
    (await query('SELECT id, n FROM items ORDER BY id')).map(
      (row: { id: number; n: number }) => [row.id, row.n]
    )
  )

// Resolves once a transaction waits for a row lock in this test's database.
const someoneWaits = async () => {
  for (let i = 0; i < 100; i++) {
    const [{ waits }] = await query(
      `SELECT COUNT(*) AS waits
       FROM performance_schema.data_lock_waits w
       JOIN performance_schema.data_locks l
         ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
       WHERE l.OBJECT_SCHEMA = ?`,
      [DB]
    )
    if (Number(waits) > 0) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('no transaction waits for a lock')
}

// On its first attempt, the work runs into a deadlock: the other connection
// changes rows 2 to 5, then waits for row 1, which the work holds; the work
// then asks for row 2. InnoDB rolls back the transaction that changed fewer
// rows, the work's, and the other commits. A later attempt finds no other.
const deadlockOnFirstAttempt = (attempt: () => number) => async () => {
  await query('SELECT id FROM items WHERE id = 1 FOR UPDATE')
  let otherDone: Promise<unknown> | undefined
  if (attempt() === 1) {
    await other.query('START TRANSACTION')
    await other.query('UPDATE items SET n = n + 1 WHERE id BETWEEN 2 AND 5')
    otherDone = other
      .query('UPDATE items SET n = n + 1 WHERE id = 1')
      .then(() => other.query('COMMIT'))
    await someoneWaits()
  }
  try {
    await query('UPDATE items SET n = n + 10 WHERE id = 2')
  } finally {
    await otherDone
  }
  return 'done'
}

beforeAll(async () => {
  conn = await connect()
  await conn.query(`CREATE DATABASE ${DB}`)
  await conn.query(`USE ${DB}`)
  other = await connect(DB)
  await conn.query(
    'CREATE TABLE items (id int NOT NULL PRIMARY KEY, n int NOT NULL)'
  )
})

afterAll(async () => {
  if (other) await other.end()
  if (!conn) return
  await conn.query(`DROP DATABASE IF EXISTS ${DB}`)
  await conn.end()
})

// A failed test can leave the other connection in its transaction, holding
// row locks the next test would wait for.
afterEach(async () => {
  await other.query('ROLLBACK')
})

beforeEach(async () => {
  await query('DELETE FROM items')
  await query('INSERT INTO items VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)')
})

describe('runInTransaction', () => {
  it('commits the work and returns its result', async () => {
    const result = await runInTransaction(query, async () => {
      await query('UPDATE items SET n = 7 WHERE id = 3')
      return 'done'
    })

    expect(result).toBe('done')
    // Read through the other connection: this one sees its own rows before
    // they are committed.
    const [rows] = await other.query('SELECT n FROM items WHERE id = 3')
    expect((rows as { n: number }[])[0].n).toBe(7)
  })

  it('rolls the work back and throws its error', async () => {
    await expect(
      runInTransaction(query, async () => {
        await query('UPDATE items SET n = 7 WHERE id = 3')
        throw new Error('the work failed')
      })
    ).rejects.toThrow('the work failed')
    expect((await values())[3]).toBe(0)
  })

  it('does not run the work again after an error that is not a lock error', async () => {
    let attempts = 0

    await expect(
      runInTransaction(
        query,
        async () => {
          attempts++
          await query('UPDATE items SET n = 7 WHERE id = 3')
          await query('INSERT INTO items VALUES (1, 0)')
        },
        { delayMs: 0 }
      )
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
    expect(attempts).toBe(1)
    expect((await values())[3]).toBe(0)
  })

  it('runs the work again after a deadlock, and commits it once', async () => {
    let attempts = 0
    const lines: string[] = []

    const result = await runInTransaction(
      query,
      () => {
        attempts++
        return deadlockOnFirstAttempt(() => attempts)()
      },
      { delayMs: 0, log: line => lines.push(line) }
    )

    expect(result).toBe('done')
    expect(attempts).toBe(2)
    // The other's +1 on every row, and the work's +10 on row 2 once.
    expect(await values()).toEqual({ 1: 1, 2: 11, 3: 1, 4: 1, 5: 1 })
    expect(lines).toEqual([
      'ER_LOCK_DEADLOCK: the transaction was rolled back, running it again (attempt 2 of 3)',
    ])
  })

  it('throws the deadlock of its last attempt', async () => {
    let attempts = 0

    await expect(
      runInTransaction(
        query,
        () => {
          attempts++
          return deadlockOnFirstAttempt(() => attempts)()
        },
        { attempts: 1 }
      )
    ).rejects.toMatchObject({ code: 'ER_LOCK_DEADLOCK' })
    // The other committed; the work left nothing.
    expect(await values()).toEqual({ 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 })
  })

  // A lock wait timeout rolls back only its statement: the work's earlier
  // write must be undone too, or the second attempt adds it again.
  it('runs the work again after a lock wait timeout, its earlier writes undone', async () => {
    let attempts = 0
    const lines: string[] = []
    // With innodb_rollback_on_timeout ON, MySQL would undo the earlier write
    // itself and the test would prove nothing.
    const [{ whole }] = await query(
      'SELECT @@innodb_rollback_on_timeout AS whole'
    )
    expect(Number(whole)).toBe(0)
    await query('SET SESSION innodb_lock_wait_timeout = 1')

    try {
      const result = await runInTransaction(
        query,
        async () => {
          attempts++
          await query('UPDATE items SET n = n + 100 WHERE id = 3')
          if (attempts === 1) {
            await other.query('START TRANSACTION')
            await other.query('UPDATE items SET n = n + 1 WHERE id = 1')
          }
          try {
            await query('UPDATE items SET n = n + 10 WHERE id = 1')
          } finally {
            if (attempts === 1) await other.query('COMMIT')
          }
          return 'done'
        },
        { delayMs: 0, log: line => lines.push(line) }
      )

      expect(result).toBe('done')
    } finally {
      await query('SET SESSION innodb_lock_wait_timeout = DEFAULT')
    }
    expect(attempts).toBe(2)
    expect(await values()).toEqual({ 1: 11, 2: 0, 3: 100, 4: 0, 5: 0 })
    expect(lines).toEqual([
      'ER_LOCK_WAIT_TIMEOUT: the transaction was rolled back, running it again (attempt 2 of 3)',
    ])
  })

  it('runs the work attempts times in all, then throws the last lock error', async () => {
    const statements: string[] = []
    const lines: string[] = []
    let runs = 0
    const recording: Query = async sql => {
      statements.push(sql)
    }

    await expect(
      runInTransaction(
        recording,
        async () => {
          runs++
          throw Object.assign(new Error(`deadlock ${runs}`), {
            code: 'ER_LOCK_DEADLOCK',
          })
        },
        { delayMs: 0, log: line => lines.push(line) }
      )
    ).rejects.toThrow('deadlock 3')
    expect(runs).toBe(3)
    expect(statements).toEqual([
      'START TRANSACTION',
      'ROLLBACK',
      'START TRANSACTION',
      'ROLLBACK',
      'START TRANSACTION',
      'ROLLBACK',
    ])
    expect(lines).toEqual([
      'ER_LOCK_DEADLOCK: the transaction was rolled back, running it again (attempt 2 of 3)',
      'ER_LOCK_DEADLOCK: the transaction was rolled back, running it again (attempt 3 of 3)',
    ])
  })

  it('runs the work again when the COMMIT ends on a deadlock', async () => {
    let commits = 0
    let runs = 0
    const failsFirstCommit: Query = async sql => {
      if (sql === 'COMMIT' && ++commits === 1) {
        throw Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' })
      }
    }

    const result = await runInTransaction(
      failsFirstCommit,
      async () => ++runs,
      { delayMs: 0 }
    )

    expect(result).toBe(2)
    expect(commits).toBe(2)
  })

  // A COMMIT whose answer is lost may have committed: running the work again
  // could write it twice.
  it('does not run the work again when the COMMIT fails otherwise', async () => {
    let runs = 0
    const lostOnCommit: Query = async sql => {
      if (sql === 'COMMIT') {
        throw Object.assign(new Error('gone'), {
          code: 'PROTOCOL_CONNECTION_LOST',
        })
      }
    }

    await expect(
      runInTransaction(lostOnCommit, async () => ++runs, { delayMs: 0 })
    ).rejects.toThrow('gone')
    expect(runs).toBe(1)
  })

  it('throws the error of a START TRANSACTION that fails, without running the work', async () => {
    let runs = 0
    const refused: Query = async sql => {
      if (sql === 'START TRANSACTION') throw new Error('refused')
    }

    await expect(runInTransaction(refused, async () => ++runs)).rejects.toThrow(
      'refused'
    )
    expect(runs).toBe(0)
  })

  it("throws the work's error when the rollback fails too", async () => {
    const statements: string[] = []
    const lostConnection: Query = async sql => {
      statements.push(sql)
      if (sql === 'ROLLBACK') throw new Error('the connection is gone')
    }

    await expect(
      runInTransaction(lostConnection, async () => {
        throw new Error('the work failed')
      })
    ).rejects.toThrow('the work failed')
    expect(statements).toEqual(['START TRANSACTION', 'ROLLBACK'])
  })
})
