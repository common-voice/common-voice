// A transaction run again when InnoDB rolls it back as a deadlock victim.
//
// Runs on the MySQL the server tests use (CI's mysql service; locally the
// CV_MYSQLHOST, CV_MYSQLPORT, CV_DB_ROOT_USER, CV_DB_ROOT_PASS of the config),
// in a scratch database it creates and drops.

import * as mysql from 'mysql2/promise'
import { getConfig } from '../../../../../config-helper'
import type { Query } from '../clips'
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

const counts = async () =>
  Object.fromEntries(
    (await query('SELECT id, n FROM items ORDER BY id')).map(
      (r: { id: number; n: number }) => [r.id, r.n]
    )
  )

// Resolves once a transaction waits for a row lock.
const someoneWaits = async () => {
  for (let i = 0; i < 100; i++) {
    const [{ waits }] = await query(
      'SELECT COUNT(*) AS waits FROM performance_schema.data_lock_waits'
    )
    if (Number(waits) > 0) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('no transaction waits for a lock')
}

// The other transaction changes rows 2 to 5, then waits for row 1, which this
// transaction holds; this one then asks for row 2. InnoDB rolls back the
// transaction that changed fewer rows: this one. The other then commits.
const deadlockOnce = (attemptsMade: () => number) => async () => {
  await query('SELECT id FROM items WHERE id = 1 FOR UPDATE')
  let otherDone: Promise<unknown> | undefined
  if (attemptsMade() === 1) {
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

beforeEach(async () => {
  await query('DELETE FROM items')
  await query('INSERT INTO items VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)')
})

describe('runInTransaction', () => {
  it('commits the work and returns what it returns', async () => {
    expect(
      await runInTransaction(query, async () => {
        await query('UPDATE items SET n = 7 WHERE id = 3')
        return 'done'
      })
    ).toBe('done')
    expect((await counts())[3]).toBe(7)
  })

  it('rolls the work back and throws its error', async () => {
    await expect(
      runInTransaction(query, async () => {
        await query('UPDATE items SET n = 7 WHERE id = 3')
        throw new Error('the work failed')
      })
    ).rejects.toThrow('the work failed')
    expect((await counts())[3]).toBe(0)
  })

  // Without a second run, the deadlock fails the transaction.
  it('throws the deadlock after its last attempt', async () => {
    let attempts = 0
    await expect(
      runInTransaction(
        query,
        () => {
          attempts++
          return deadlockOnce(() => attempts)()
        },
        { attempts: 1 }
      )
    ).rejects.toMatchObject({ code: 'ER_LOCK_DEADLOCK' })
    // The other transaction committed; this one left nothing.
    expect(await counts()).toEqual({ 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 })
  })

  it('runs a transaction InnoDB rolled back as a deadlock victim again, and commits it', async () => {
    let attempts = 0
    const lines: string[] = []

    const result = await runInTransaction(
      query,
      () => {
        attempts++
        return deadlockOnce(() => attempts)()
      },
      { delayMs: 0, log: line => lines.push(line) }
    )

    expect(result).toBe('done')
    expect(attempts).toBe(2)
    // Both committed: the other's +1 everywhere, this one's +10 on row 2 once.
    expect(await counts()).toEqual({ 1: 1, 2: 11, 3: 1, 4: 1, 5: 1 })
    expect(lines).toEqual([
      'ER_LOCK_DEADLOCK: the transaction was rolled back, running it again (attempt 2 of 3)',
    ])
  })
})
