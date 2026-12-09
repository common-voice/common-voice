// A sentence's stored validation (sentences.is_validated, is_used) after
// sentence votes are deleted.
//
// Runs on the MySQL the server tests use (CI's mysql service; locally the
// CV_MYSQLHOST, CV_MYSQLPORT, CV_DB_ROOT_USER, CV_DB_ROOT_PASS of the config),
// in a scratch database it creates and drops.

import * as mysql from 'mysql2/promise'
import { getConfig } from '../../../../../config-helper'
import type { Query } from '../common'
import {
  approvedSentencesInUse,
  unvalidateSentencesAfterVotesDeleted,
} from './sentence_states'

const DB = `cv_test_sentence_states_${process.pid}`
const ACCOUNT = 'scrubbed'

let conn: mysql.Connection
const query: Query = async (sql, params) => (await conn.query(sql, params))[0]

// Sentences by id, with their stored validation and use, the other voters'
// sentence votes (1 approves, 0 rejects), the deleted account's vote, their
// clips' states and whether they have a taxonomy entry.
type Sentence = {
  validated: 0 | 1
  used: 0 | 1
  votes: (0 | 1)[]
  account?: 0 | 1
  clips?: (0 | 1 | null)[]
  taxonomy?: boolean
}
const SENTENCES: Record<string, Sentence> = {
  // Two approvals before the delete, one after, never recorded:
  votedValidated: { validated: 1, used: 1, votes: [1], account: 1 },
  votedValidatedWithRejection: {
    validated: 1,
    used: 1,
    votes: [1, 0],
    account: 1,
  },
  // Two approvals before, one and two rejections after: rejected, as had the
  // account never voted.
  votedValidatedOutvoted: {
    validated: 1,
    used: 1,
    votes: [1, 0, 0],
    account: 1,
  },
  // Left as they are:
  bulkValidated: { validated: 1, used: 1, votes: [], account: 1 },
  bulkValidatedWithRejection: {
    validated: 1,
    used: 1,
    votes: [0],
    account: 1,
  },
  retired: { validated: 1, used: 0, votes: [1], account: 1 },
  retiredUnvalidated: { validated: 0, used: 0, votes: [1, 1], account: 1 },
  withTaxonomy: {
    validated: 1,
    used: 1,
    votes: [1],
    account: 1,
    taxonomy: true,
  },
  downVoteDeleted: { validated: 1, used: 1, votes: [1, 1], account: 0 },
  twoApprovalsLeft: { validated: 1, used: 1, votes: [1, 1], account: 1 },
  undecidedClip: {
    validated: 1,
    used: 1,
    votes: [1],
    account: 1,
    clips: [null],
  },
  invalidatedClip: {
    validated: 1,
    used: 1,
    votes: [1],
    account: 1,
    clips: [0],
  },
  validatedClip: { validated: 1, used: 1, votes: [1], account: 1, clips: [1] },
  notValidated: { validated: 0, used: 0, votes: [1], account: 1 },
}
const UNVALIDATED = [
  'votedValidated',
  'votedValidatedWithRejection',
  'votedValidatedOutvoted',
]

const seed = async () => {
  await query('DELETE FROM taxonomy_entries')
  await query('DELETE FROM sentence_votes')
  await query('DELETE FROM clips')
  await query('DELETE FROM sentences')
  for (const [id, s] of Object.entries(SENTENCES)) {
    await query(
      'INSERT INTO sentences (id, is_validated, is_used) VALUES (?, ?, ?)',
      [id, s.validated, s.used]
    )
    for (const [i, vote] of s.votes.entries())
      await query(
        'INSERT INTO sentence_votes (sentence_id, client_id, vote) VALUES (?, ?, ?)',
        [id, `voter-${i}`, vote]
      )
    if (s.account !== undefined)
      await query(
        'INSERT INTO sentence_votes (sentence_id, client_id, vote) VALUES (?, ?, ?)',
        [id, ACCOUNT, s.account]
      )
    for (const state of s.clips ?? [])
      await query(
        'INSERT INTO clips (original_sentence_id, is_valid) VALUES (?, ?)',
        [id, state]
      )
    if (s.taxonomy)
      await query(
        'INSERT INTO taxonomy_entries (term_id, sentence_id) VALUES (1, ?)',
        [id]
      )
  }
}

const states = async () =>
  Object.fromEntries(
    (
      await query('SELECT id, is_validated, is_used FROM sentences ORDER BY id')
    ).map((r: { id: string; is_validated: number; is_used: number }) => [
      r.id,
      { is_validated: r.is_validated, is_used: r.is_used },
    ])
  )

const deleteAccountVotes = () =>
  query('DELETE FROM sentence_votes WHERE client_id = ?', [ACCOUNT])

// The scrub's order: read, delete the account's votes, set back.
const scrub = async (sentenceIds: string[]) => {
  const approved = await approvedSentencesInUse(query, sentenceIds)
  await deleteAccountVotes()
  return unvalidateSentencesAfterVotesDeleted(query, approved)
}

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

beforeAll(async () => {
  conn = await connect()
  await conn.query(`CREATE DATABASE ${DB}`)
  await conn.query(`USE ${DB}`)
  // The columns and keys the helpers read, with production's types and
  // nullability (the initialize-db, update-sentences-add-sentence-votes and
  // sentence-tagging-structure migrations).
  await conn.query(`
    CREATE TABLE sentences (
      id varchar(255) NOT NULL PRIMARY KEY,
      is_used tinyint(1) NOT NULL DEFAULT 0,
      is_validated tinyint NOT NULL DEFAULT 0
    )`)
  await conn.query(`
    CREATE TABLE clips (
      id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
      original_sentence_id varchar(255) NOT NULL,
      is_valid tinyint(1) DEFAULT NULL,
      KEY original_sentence_id (original_sentence_id),
      CONSTRAINT FOREIGN KEY (original_sentence_id) REFERENCES sentences (id)
    )`)
  await conn.query(`
    CREATE TABLE sentence_votes (
      id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
      sentence_id varchar(255) NOT NULL,
      client_id char(36) DEFAULT NULL,
      vote tinyint DEFAULT NULL,
      UNIQUE KEY unique_vote (sentence_id, client_id),
      CONSTRAINT FOREIGN KEY (sentence_id) REFERENCES sentences (id) ON DELETE CASCADE
    )`)
  await conn.query(`
    CREATE TABLE taxonomy_entries (
      id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
      term_id int unsigned NOT NULL,
      sentence_id varchar(255) DEFAULT NULL,
      clip_id bigint unsigned DEFAULT NULL,
      CONSTRAINT FOREIGN KEY (sentence_id) REFERENCES sentences (id)
    )`)
})

afterAll(async () => {
  if (!conn) return
  await conn.query(`DROP DATABASE IF EXISTS ${DB}`)
  await conn.end()
})

beforeEach(seed)

describe('approvedSentencesInUse, then unvalidateSentencesAfterVotesDeleted', () => {
  it('unvalidates a sentence that had 2 approvals, has fewer now and no clip', async () => {
    const count = await scrub(Object.keys(SENTENCES))
    const after = await states()
    for (const id of UNVALIDATED)
      expect(after[id]).toEqual({ is_validated: 0, is_used: 0 })
    expect(count).toBe(UNVALIDATED.length)
  })

  it('leaves a sentence that had fewer than 2 approvals before the delete', async () => {
    await scrub(Object.keys(SENTENCES))
    const after = await states()
    expect(after.bulkValidated).toEqual({ is_validated: 1, is_used: 1 })
    expect(after.bulkValidatedWithRejection).toEqual({
      is_validated: 1,
      is_used: 1,
    })
  })

  it('leaves a sentence out of use, validated or not', async () => {
    await scrub(Object.keys(SENTENCES))
    const after = await states()
    expect(after.retired).toEqual({ is_validated: 1, is_used: 0 })
    expect(after.retiredUnvalidated).toEqual({ is_validated: 0, is_used: 0 })
  })

  it('leaves a sentence with a taxonomy entry', async () => {
    await scrub(Object.keys(SENTENCES))
    expect((await states()).withTaxonomy).toEqual({
      is_validated: 1,
      is_used: 1,
    })
  })

  it('leaves a sentence whose deleted vote was a rejection', async () => {
    await scrub(Object.keys(SENTENCES))
    expect((await states()).downVoteDeleted).toEqual({
      is_validated: 1,
      is_used: 1,
    })
  })

  it('leaves a sentence with a clip in any state, with 2 approvals left, or not validated', async () => {
    await scrub(Object.keys(SENTENCES))
    const after = await states()
    for (const id of [
      'twoApprovalsLeft',
      'undecidedClip',
      'invalidatedClip',
      'validatedClip',
    ])
      expect(after[id]).toEqual({ is_validated: 1, is_used: 1 })
    expect(after.notValidated).toEqual({ is_validated: 0, is_used: 0 })
  })

  it('leaves a sentence taken out of use between the read and the update', async () => {
    const approved = await approvedSentencesInUse(query, ['votedValidated'])
    await query("UPDATE sentences SET is_used = 0 WHERE id = 'votedValidated'")
    await deleteAccountVotes()

    expect(await unvalidateSentencesAfterVotesDeleted(query, approved)).toBe(0)
    expect((await states()).votedValidated).toEqual({
      is_validated: 1,
      is_used: 0,
    })
  })

  // The scrub's transaction reads first (the account's voted clips and
  // sentences), which fixes its snapshot. The sentence-validation job then
  // validates a sentence on the account's approval. Read from the snapshot,
  // the sentence is not yet validated: it would be missed, and keep its
  // validation with one approval once the account's vote goes.
  it('reads the sentences and their votes as they are, not as the transaction first saw them', async () => {
    await query(
      "INSERT INTO sentences (id, is_validated, is_used) VALUES ('lateValidated', 0, 0)"
    )
    await query(
      "INSERT INTO sentence_votes (sentence_id, client_id, vote) VALUES ('lateValidated', 'voter-0', 1)"
    )
    let count: number
    await query('START TRANSACTION')
    try {
      await query('SELECT COUNT(*) FROM sentence_votes')

      const other = await connect(DB)
      await other.query(
        "INSERT INTO sentence_votes (sentence_id, client_id, vote) VALUES ('lateValidated', ?, 1)",
        [ACCOUNT]
      )
      await other.query(
        "UPDATE sentences SET is_validated = 1, is_used = 1 WHERE id = 'lateValidated'"
      )
      await other.end()

      count = await scrub(['lateValidated'])
    } finally {
      await query('COMMIT')
    }

    expect(count).toBe(1)
    expect((await states()).lateValidated).toEqual({
      is_validated: 0,
      is_used: 0,
    })
  })

  // Shared locks would let a second scrub read the same rows; both would
  // then need exclusive locks to delete their votes and update the sentence,
  // and deadlock.
  it('holds the sentences and their votes exclusively until the transaction ends', async () => {
    const tried: Record<string, unknown> = {}
    await query('START TRANSACTION')
    try {
      expect(await approvedSentencesInUse(query, ['votedValidated'])).toEqual([
        'votedValidated',
      ])
      const other = await connect(DB)
      try {
        await other.query('START TRANSACTION')
        for (const [table, where] of [
          ['sentences', "id = 'votedValidated'"],
          [
            'sentence_votes',
            "sentence_id = 'votedValidated' AND client_id = 'voter-0'",
          ],
        ])
          await other
            .query(`SELECT 1 FROM ${table} WHERE ${where} FOR SHARE NOWAIT`)
            .catch(err => (tried[table] = err))
      } finally {
        await other.query('ROLLBACK')
        await other.end()
      }
    } finally {
      await query('ROLLBACK')
    }

    expect(tried.sentences).toMatchObject({ code: 'ER_LOCK_NOWAIT' })
    expect(tried.sentence_votes).toMatchObject({ code: 'ER_LOCK_NOWAIT' })
  })

  it('leaves the sentences it is not given', async () => {
    const count = await scrub(['votedValidated'])
    const after = await states()
    expect(count).toBe(1)
    expect(after.votedValidatedWithRejection).toEqual({
      is_validated: 1,
      is_used: 1,
    })
  })

  it('reads only the sentences validated, in use, with no taxonomy entry and 2 approvals or more', async () => {
    const approved = await approvedSentencesInUse(query, Object.keys(SENTENCES))
    expect([...approved].sort()).toEqual(
      [
        'votedValidated',
        'votedValidatedWithRejection',
        'votedValidatedOutvoted',
        'downVoteDeleted',
        'twoApprovalsLeft',
        'undecidedClip',
        'invalidatedClip',
        'validatedClip',
      ].sort()
    )
  })

  it('reads and writes the sentences in id order', async () => {
    const lists: string[][] = []
    const recording: Query = (sql, params) => {
      for (const p of params ?? []) if (Array.isArray(p)) lists.push(p)
      return query(sql, params)
    }
    const ids = ['votedValidated', 'bulkValidated', 'votedValidatedOutvoted']

    const approved = await approvedSentencesInUse(recording, ids)
    await deleteAccountVotes()
    await unvalidateSentencesAfterVotesDeleted(
      recording,
      [...approved].reverse()
    )

    expect(lists).toEqual([
      [...ids].sort(),
      ['votedValidated', 'votedValidatedOutvoted'],
    ])
  })

  it('runs no query for no sentence', async () => {
    const none: Query = () => {
      throw new Error('no query expected')
    }
    expect(await approvedSentencesInUse(none, [])).toEqual([])
    expect(await unvalidateSentencesAfterVotesDeleted(none, [])).toBe(0)
  })

  it('reads and writes in id lists of 1000 at most', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => `many-${i}`)
    await query('INSERT INTO sentences (id, is_validated, is_used) VALUES ?', [
      many.map(id => [id, 1, 1]),
    ])
    await query(
      'INSERT INTO sentence_votes (sentence_id, client_id, vote) VALUES ?',
      [
        many.flatMap(id => [
          [id, 'voter-0', 1],
          [id, ACCOUNT, 1],
        ]),
      ]
    )
    let longestList = 0
    const counting: Query = (sql, params) => {
      for (const p of params ?? [])
        if (Array.isArray(p)) longestList = Math.max(longestList, p.length)
      return query(sql, params)
    }

    const approved = await approvedSentencesInUse(counting, many)
    await deleteAccountVotes()
    const count = await unvalidateSentencesAfterVotesDeleted(counting, approved)

    expect(longestList).toBeLessThanOrEqual(1000)
    expect(approved).toHaveLength(2500)
    expect(count).toBe(2500)
  })
})
