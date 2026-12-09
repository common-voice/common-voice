// A clip's stored state (clips.is_valid) recomputed from the votes it has left.
//
// Runs on the MySQL the server tests use (CI's mysql service; locally the
// CV_MYSQLHOST, CV_MYSQLPORT, CV_DB_ROOT_USER, CV_DB_ROOT_PASS of the config),
// in a scratch database it creates and drops.

import * as mysql from 'mysql2/promise'
import { getConfig } from '../../../../../config-helper'
import DB from '../../../db'
import type { Query } from '../common'
import {
  clearValidClipFlags,
  ClipStateBackup,
  createClipStateBackup,
  recomputeAfterVotesDeleted,
  recomputeAllClipStates,
  restoreClipStateBackup,
} from './clip_states'

// db.ts, read for saveVote, connects to Redis when its cache module loads.
jest.mock('../../../../redis-cache', () => ({
  __esModule: true,
  default: jest.fn(),
  redisSetAddManyWithExpiry: jest.fn(),
  redisSetMembers: jest.fn(),
}))

const TEST_DB = `cv_test_clip_states_${process.pid}`
const OLD_DATE = '2026-01-15'
const BACKUP: ClipStateBackup = {
  clips: 'backup_clip_states',
  sentences: 'backup_clip_state_sentences',
}

let conn: mysql.Connection
const query: Query = async (sql, params) => (await conn.query(sql, params))[0]

// Clips by name, with their sentence, stored state and votes (1 up, 0 down).
const CLIPS: Record<
  string,
  { sentence: string; state: 0 | 1 | null; votes: (0 | 1)[] }
> = {
  // Stored states their votes no longer give:
  validatedOneUpLeft: { sentence: 's1', state: 1, votes: [1] },
  validatedNoVoteLeft: { sentence: 's2', state: 1, votes: [] },
  validatedNowInvalid: { sentence: 's3', state: 1, votes: [0, 0] },
  invalidatedNowUndecided: { sentence: 's4', state: 0, votes: [1, 0] },
  invalidatedNowValid: { sentence: 's5', state: 0, votes: [1, 1] },
  // Stored states their votes give, or out of scope:
  validatedAgrees: { sentence: 's2', state: 1, votes: [1, 1, 0] },
  invalidatedAgrees: { sentence: 's4', state: 0, votes: [0, 0] },
  undecidedAgrees: { sentence: 's6', state: null, votes: [1] },
  invalidatedNoVote: { sentence: 's6', state: 0, votes: [] },
}
const STALE = [
  'validatedOneUpLeft',
  'validatedNoVoteLeft',
  'validatedNowInvalid',
  'invalidatedNowUndecided',
  'invalidatedNowValid',
]

// Every sentence holds a validated clip by its flag, except s5.
const SENTENCES: Record<string, 0 | 1> = {
  s1: 1,
  s2: 1,
  s3: 1,
  s4: 0,
  s5: 0,
  s6: 1,
}

const ids: Record<string, number> = {}

// A clip with its votes, cast by voter-0, voter-1, ... in order. A NULL vote
// is a votes row with no is_valid.
const addClip = async (
  name: string,
  sentence: string,
  state: 0 | 1 | null,
  votes: (0 | 1 | null)[]
) => {
  const r = await query(
    'INSERT INTO clips (original_sentence_id, is_valid, validated_at) VALUES (?, ?, ?)',
    [sentence, state, state === null ? null : OLD_DATE]
  )
  ids[name] = r.insertId
  for (const [i, vote] of votes.entries()) {
    await query(
      'INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, ?, ?)',
      [r.insertId, `voter-${i}`, vote]
    )
  }
}

const seed = async () => {
  await query('DROP TABLE IF EXISTS ??, ??', [BACKUP.clips, BACKUP.sentences])
  await query('DELETE FROM votes')
  await query('DELETE FROM clips')
  await query('DELETE FROM sentences')
  for (const [id, flag] of Object.entries(SENTENCES)) {
    await query('INSERT INTO sentences (id, has_valid_clip) VALUES (?, ?)', [
      id,
      flag,
    ])
  }
  for (const [name, clip] of Object.entries(CLIPS))
    await addClip(name, clip.sentence, clip.state, clip.votes)
}

const clip = async (name: string) => {
  const [row] = await query(
    'SELECT is_valid, DATE_FORMAT(validated_at, "%Y-%m-%d") AS validated_at FROM clips WHERE id = ?',
    [ids[name]]
  )
  return row as { is_valid: 0 | 1 | null; validated_at: string | null }
}

const flags = async () =>
  Object.fromEntries(
    (await query('SELECT id, has_valid_clip FROM sentences ORDER BY id')).map(
      (r: { id: string; has_valid_clip: number }) => [r.id, r.has_valid_clip]
    )
  )

const today = async () =>
  (await query('SELECT DATE_FORMAT(NOW(), "%Y-%m-%d") AS d'))[0].d as string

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
  await conn.query(`CREATE DATABASE ${TEST_DB}`)
  await conn.query(`USE ${TEST_DB}`)
  // The columns and keys these helpers read, with production's types and
  // nullability (the initialize-db, add-is-valid-to-clips,
  // add-clip-validated-at, add-valid-clip-column and cascade-client-id-delete
  // migrations).
  await conn.query(`
    CREATE TABLE sentences (
      id varchar(255) NOT NULL PRIMARY KEY,
      has_valid_clip tinyint(1) DEFAULT 0
    )`)
  await conn.query(`
    CREATE TABLE clips (
      id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
      original_sentence_id varchar(255) NOT NULL,
      is_valid tinyint(1) DEFAULT NULL,
      validated_at date DEFAULT NULL,
      KEY original_sentence_id (original_sentence_id),
      CONSTRAINT FOREIGN KEY (original_sentence_id) REFERENCES sentences (id)
    )`)
  await conn.query(`
    CREATE TABLE votes (
      id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
      clip_id bigint unsigned NOT NULL,
      is_valid tinyint(1) DEFAULT NULL,
      client_id char(36) NOT NULL,
      UNIQUE KEY clip_client_index (clip_id, client_id),
      KEY client_id (client_id),
      CONSTRAINT FOREIGN KEY (clip_id) REFERENCES clips (id) ON DELETE CASCADE
    )`)
})

afterAll(async () => {
  if (!conn) return
  await conn.query(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await conn.end()
})

beforeEach(seed)

describe('recomputeAllClipStates', () => {
  it('gives every stale clip the state its votes give, as saveVote decides it', async () => {
    const counts = await recomputeAllClipStates(query, { batchSize: 3 })
    const d = await today()
    expect(await clip('validatedOneUpLeft')).toEqual({
      is_valid: null,
      validated_at: null,
    })
    expect(await clip('validatedNoVoteLeft')).toEqual({
      is_valid: null,
      validated_at: null,
    })
    expect(await clip('validatedNowInvalid')).toEqual({
      is_valid: 0,
      validated_at: d,
    })
    expect(await clip('invalidatedNowUndecided')).toEqual({
      is_valid: null,
      validated_at: null,
    })
    expect(await clip('invalidatedNowValid')).toEqual({
      is_valid: 1,
      validated_at: d,
    })
    expect(counts.clips).toBe(STALE.length)
  })

  it('leaves a clip whose votes give its state, and an invalidated clip with no vote', async () => {
    await recomputeAllClipStates(query, { batchSize: 3 })
    expect(await clip('validatedAgrees')).toEqual({
      is_valid: 1,
      validated_at: OLD_DATE,
    })
    expect(await clip('invalidatedAgrees')).toEqual({
      is_valid: 0,
      validated_at: OLD_DATE,
    })
    expect(await clip('undecidedAgrees')).toEqual({
      is_valid: null,
      validated_at: null,
    })
    expect(await clip('invalidatedNoVote')).toEqual({
      is_valid: 0,
      validated_at: OLD_DATE,
    })
  })

  it('clears a sentence flag only when the sentence keeps no validated clip', async () => {
    const counts = await recomputeAllClipStates(query, { batchSize: 3 })
    // s1 and s3 lose their only validated clip; s2 keeps validatedAgrees;
    // s6 lost none; s5 gains one, but the flag is only ever cleared.
    expect(await flags()).toEqual({ s1: 0, s2: 1, s3: 0, s4: 0, s5: 0, s6: 1 })
    expect(counts.sentences).toBe(2)
  })

  it('runs each list in its own transaction, reads each range outside one, and a second run finds nothing', async () => {
    const statements: string[] = []
    const logged: Query = (sql, params) => {
      statements.push(sql.trim())
      return query(sql, params)
    }
    await recomputeAllClipStates(logged, {
      batchSize: 3,
      transactionPerList: true,
    })
    // Nine clips, three per range: the first two ranges have stale clips, one
    // list each; the third has none and opens no transaction. Each range read
    // is followed by a COMMIT of its own.
    expect(statements.filter(q => q === 'START TRANSACTION')).toHaveLength(2)
    expect(statements.filter(q => q === 'COMMIT')).toHaveLength(2 + 3)
    // Every range read comes when no transaction is open.
    let open = false
    for (const q of statements) {
      if (q === 'START TRANSACTION') open = true
      else if (q === 'COMMIT') open = false
      else if (q.startsWith('SELECT c.id')) expect(open).toBe(false)
    }
    expect(await recomputeAllClipStates(query, { batchSize: 3 })).toEqual({
      clips: 0,
      sentences: 0,
    })
  })

  it('ends each range read before the next, with autocommit off', async () => {
    await conn.query('SET autocommit = 0')
    try {
      const statements: string[] = []
      const logged: Query = (sql, params) => {
        statements.push(sql.trim())
        return query(sql, params)
      }
      await recomputeAllClipStates(logged, {
        batchSize: 3,
        transactionPerList: true,
      })
      // Three ranges, the last with nothing stale: after each read, a COMMIT
      // before any other statement.
      const reads = statements
        .map((q, i) => (q.startsWith('SELECT c.id') ? i : -1))
        .filter(i => i >= 0)
      expect(reads).toHaveLength(3)
      for (const i of reads) expect(statements[i + 1]).toBe('COMMIT')
    } finally {
      await conn.query('SET autocommit = 1')
    }
  })

  // The connection autocommits, as under db-migrate --non-transactional.
  // Committed alone, a list's clip states would leave its sentence flags
  // set: a second run finds those clips agreeing with their votes and never
  // reads their sentences again.
  it('rolls back a list that fails between its clip and sentence writes, and a second run ends as a clean run', async () => {
    let failed = false
    const failing: Query = async (sql, params) => {
      if (!failed && sql.startsWith('UPDATE sentences')) {
        failed = true
        throw new Error('lost connection')
      }
      return query(sql, params)
    }
    await expect(
      recomputeAllClipStates(failing, {
        batchSize: 3,
        transactionPerList: true,
      })
    ).rejects.toThrow('lost connection')
    // The failed list wrote nothing: its clip that would lose its sentence's
    // last validated clip is still validated.
    expect((await clip('validatedOneUpLeft')).is_valid).toBe(1)

    await recomputeAllClipStates(query, {
      batchSize: 3,
      transactionPerList: true,
    })
    expect(await flags()).toEqual({ s1: 0, s2: 1, s3: 0, s4: 0, s5: 0, s6: 1 })
    for (const name of STALE)
      expect(await clip(name)).toEqual(
        expect.objectContaining({
          is_valid:
            name === 'invalidatedNowValid'
              ? 1
              : name === 'validatedNowInvalid'
              ? 0
              : null,
        })
      )
  })

  it('writes a dense range in id lists of 1000 at most', async () => {
    // A range where most clips are stale, as in ps: 2500 validated clips with
    // no vote left, all on s7. One long IN list is past what the range
    // optimizer holds, and MySQL then scans and locks every clip.
    await query("INSERT INTO sentences (id, has_valid_clip) VALUES ('s7', 1)")
    await query(
      'INSERT INTO clips (original_sentence_id, is_valid, validated_at) VALUES ?',
      [Array.from({ length: 2500 }, () => ['s7', 1, OLD_DATE])]
    )
    let longestList = 0
    const counting: Query = (sql, params) => {
      for (const p of params ?? [])
        if (Array.isArray(p)) longestList = Math.max(longestList, p.length)
      return query(sql, params)
    }

    const counts = await recomputeAllClipStates(counting)

    expect(longestList).toBeLessThanOrEqual(1000)
    expect(counts).toEqual({ clips: STALE.length + 2500, sentences: 3 })
    expect((await flags()).s7).toBe(0)
  })

  // s7's 2500 validated clips fall in three lists of one range. The first two
  // lists commit; the third fails, and s7 keeps its flag with 500 validated
  // clips left. Those stay stale, so a second run reads them, and clears s7.
  it('keeps the lists before one that fails, and a second run clears a sentence whose clips span them', async () => {
    await query("INSERT INTO sentences (id, has_valid_clip) VALUES ('s7', 1)")
    await query(
      'INSERT INTO clips (original_sentence_id, is_valid, validated_at) VALUES ?',
      [Array.from({ length: 2500 }, () => ['s7', 1, OLD_DATE])]
    )
    let updates = 0
    const failing: Query = async (sql, params) => {
      if (/^\s*UPDATE clips/.test(sql) && ++updates === 3)
        throw new Error('lost connection')
      return query(sql, params)
    }
    const validatedOnS7 = async () =>
      Number(
        (
          await query(
            "SELECT COUNT(*) AS n FROM clips WHERE original_sentence_id = 's7' AND is_valid = 1"
          )
        )[0].n
      )

    await expect(
      recomputeAllClipStates(failing, { transactionPerList: true })
    ).rejects.toThrow('lost connection')
    // 2000 of the 2505 stale clips were written, at most 5 of them not s7's.
    expect(await validatedOnS7()).toBeGreaterThanOrEqual(500)
    expect(await validatedOnS7()).toBeLessThanOrEqual(505)
    expect((await flags()).s7).toBe(1)

    await recomputeAllClipStates(query, { transactionPerList: true })
    expect(await validatedOnS7()).toBe(0)
    expect((await flags()).s7).toBe(0)
  })

  it('keeps a sentence flag when a vote validates its clip between the read and the update', async () => {
    // validatedOneUpLeft is s1's only clip. A second up vote arrives after the
    // range is read: the update finds the clip validated again and skips it.
    const racing: Query = async (sql, params) => {
      if (/^\s*UPDATE clips/.test(sql))
        await query(
          "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'late-voter', 1)",
          [ids.validatedOneUpLeft]
        )
      return query(sql, params)
    }

    await recomputeAllClipStates(racing, { batchSize: 100 })

    expect((await clip('validatedOneUpLeft')).is_valid).toBe(1)
    expect((await flags()).s1).toBe(1)
  })

  it('clears a sentence flag when votes validate and then unvalidate its clip between the read and the update', async () => {
    // s9's only clip is undecided, and its two up votes say validated: the
    // range read finds it stale at NULL. Before its list runs, live votes
    // validate it (saveVote stores 1), then two down votes are cast and the
    // list sets it to NULL before saveVote does: s9 is left with no validated
    // clip, though the clip was read at NULL.
    await query("INSERT INTO sentences (id, has_valid_clip) VALUES ('s9', 1)")
    await addClip('validatedBetween', 's9', null, [1, 1])
    let raced = false
    const racing: Query = async (sql, params) => {
      if (!raced && /^\s*UPDATE clips/.test(sql)) {
        raced = true
        await query('UPDATE clips SET is_valid = 1 WHERE id = ?', [
          ids.validatedBetween,
        ])
        await query(
          "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'late-0', 0), (?, 'late-1', 0)",
          [ids.validatedBetween, ids.validatedBetween]
        )
      }
      return query(sql, params)
    }

    await recomputeAllClipStates(racing, { batchSize: 100 })

    expect(raced).toBe(true)
    expect((await clip('validatedBetween')).is_valid).toBeNull()
    expect((await flags()).s9).toBe(0)
  })

  it('counts a NULL vote as neither up nor down, but as a vote', async () => {
    await query("INSERT INTO sentences (id, has_valid_clip) VALUES ('s8', 1)")
    // Two up and two NULL: validated, as two NULL down votes would not allow.
    await addClip('validatedWithNullVotes', 's8', 1, [1, 1, null, null])
    // Only a NULL vote: undecided, and not an invalidated clip with no vote.
    await addClip('invalidatedNullVoteOnly', 's8', 0, [null])

    await recomputeAllClipStates(query)

    expect(await clip('validatedWithNullVotes')).toEqual({
      is_valid: 1,
      validated_at: OLD_DATE,
    })
    expect(await clip('invalidatedNullVoteOnly')).toEqual({
      is_valid: null,
      validated_at: null,
    })
  })

  it('finds no clip when the query returns nothing, as db-migrate does in a dry run', async () => {
    await expect(
      recomputeAllClipStates(async () => undefined)
    ).resolves.toEqual({ clips: 0, sentences: 0 })
  })
})

// scrub-user.js: the account's own clips are deleted.
describe('clearValidClipFlags', () => {
  it('clears the flag of a given sentence left with no validated clip', async () => {
    // s1 loses its only clip; s2 keeps validatedAgrees.
    await query('DELETE FROM clips WHERE id IN (?)', [
      [ids.validatedOneUpLeft, ids.validatedNoVoteLeft],
    ])
    expect(await clearValidClipFlags(query, ['s1', 's2'])).toBe(1)
    expect(await flags()).toMatchObject({ s1: 0, s2: 1, s3: 1 })
  })

  it('does nothing for no sentence', async () => {
    expect(await clearValidClipFlags(query, [])).toBe(0)
  })

  it('clears the sentences list by list, in id order, each once', async () => {
    const lists: string[][] = []
    const recording: Query = (sql, params) => {
      if (/^\s*UPDATE sentences/.test(sql)) lists.push(params?.[0] as string[])
      return query(sql, params)
    }
    // 2500 ids, given in descending order, the first one twice.
    const given = Array.from(
      { length: 2500 },
      (_, i) => `x${String(2499 - i).padStart(4, '0')}`
    )

    await clearValidClipFlags(recording, [...given, given[0]])

    expect(lists.map(list => list.length)).toEqual([1000, 1000, 500])
    expect(lists.flat()).toEqual([...given].sort())
  })
})

// scrub-user.js: the account's votes go between the read and the recompute.
describe('recomputeAfterVotesDeleted', () => {
  const deleteVoter = (clientId: string) => () =>
    query('DELETE FROM votes WHERE client_id = ?', [clientId])

  it('makes undecided a clip its votes had invalidated and that loses them all', async () => {
    // invalidatedAgrees: two down votes, both from one scrubbed account.
    const counts = await recomputeAfterVotesDeleted(
      query,
      [ids.invalidatedAgrees],
      () => query("DELETE FROM votes WHERE client_id IN ('voter-0', 'voter-1')")
    )
    expect(await clip('invalidatedAgrees')).toEqual({
      is_valid: null,
      validated_at: null,
    })
    expect(counts).toEqual({ clips: 1, sentences: 0 })
  })

  // Stored invalidated by markInvalid (a broken file), while its votes give
  // undecided.
  it('leaves a clip marked invalid whose voter goes and leaves other votes', async () => {
    // Up then down: undecided. The up vote goes: one down vote left, which
    // the migration's rule would make undecided.
    await addClip('markedInvalidTwoVotes', 's6', 0, [1, 0])

    const counts = await recomputeAfterVotesDeleted(
      query,
      [ids.markedInvalidTwoVotes],
      deleteVoter('voter-0')
    )

    expect(await clip('markedInvalidTwoVotes')).toEqual({
      is_valid: 0,
      validated_at: OLD_DATE,
    })
    expect(counts).toEqual({ clips: 0, sentences: 0 })
  })

  it('leaves a clip marked invalid whose one vote goes, and makes undecided a clip its votes had invalidated', async () => {
    // One up vote: undecided. Both clips lose every vote: only what their
    // votes gave before the delete tells them apart.
    await addClip('markedInvalidOneVote', 's6', 0, [1])

    const counts = await recomputeAfterVotesDeleted(
      query,
      [ids.markedInvalidOneVote, ids.invalidatedAgrees],
      () => query("DELETE FROM votes WHERE client_id IN ('voter-0', 'voter-1')")
    )

    expect(await clip('markedInvalidOneVote')).toEqual({
      is_valid: 0,
      validated_at: OLD_DATE,
    })
    expect((await clip('invalidatedAgrees')).is_valid).toBeNull()
    expect(counts).toEqual({ clips: 1, sentences: 0 })
  })

  it('reads the clips as they are, not as the transaction first saw them', async () => {
    // validatedOneUpLeft gets the account's up vote and another up vote:
    // three up, validated, the state its votes give. After the scrub's
    // transaction first reads, another session marks the clip invalid, as
    // markInvalid does for a broken file. The account's vote goes: two up
    // left, which give validated. Read from the snapshot, the clip would
    // still look validated by its votes, and the update would write
    // validated over markInvalid's state.
    await query(
      "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'scrubbed', 1), (?, 'voter-1', 1)",
      [ids.validatedOneUpLeft, ids.validatedOneUpLeft]
    )
    await query('START TRANSACTION')
    try {
      // The transaction's first read fixes its snapshot.
      await query('SELECT COUNT(*) FROM clips')

      const other = await connect(TEST_DB)
      await other.query('UPDATE clips SET is_valid = 0 WHERE id = ? LIMIT 1', [
        ids.validatedOneUpLeft,
      ])
      await other.end()

      const counts = await recomputeAfterVotesDeleted(
        query,
        [ids.validatedOneUpLeft],
        () => query("DELETE FROM votes WHERE client_id = 'scrubbed'")
      )
      expect(counts).toEqual({ clips: 0, sentences: 0 })
    } finally {
      await query('COMMIT')
    }

    expect(await clip('validatedOneUpLeft')).toEqual({
      is_valid: 0,
      validated_at: OLD_DATE,
    })
  })

  it('holds its clips exclusively, so a second scrub of them waits instead of deadlocking', async () => {
    // Shared locks let a second scrub read the same clip; both would then
    // need the exclusive lock at the update and deadlock.
    // invalidatedAgrees: two down votes, stored invalid, so the read takes it.
    let secondRead: unknown
    await query('START TRANSACTION')
    try {
      await recomputeAfterVotesDeleted(
        query,
        [ids.invalidatedAgrees],
        async () => {
          const other = await connect(TEST_DB)
          try {
            await other.query('START TRANSACTION')
            await other.query(
              'SELECT id FROM clips WHERE id = ? FOR SHARE NOWAIT',
              [ids.invalidatedAgrees]
            )
          } catch (err) {
            secondRead = err
          } finally {
            await other.query('ROLLBACK')
            await other.end()
          }
          await query(
            "DELETE FROM votes WHERE client_id = 'voter-0' AND clip_id = ?",
            [ids.invalidatedAgrees]
          )
        }
      )
    } finally {
      await query('COMMIT')
    }

    expect(secondRead).toMatchObject({ code: 'ER_LOCK_NOWAIT' })
  })

  it('recomputes a clip its votes had validated, and clears its sentence flag', async () => {
    // validatedNowInvalid is s3's only clip.
    await query(
      "UPDATE votes SET is_valid = 1 WHERE clip_id = ? AND client_id = 'voter-0'",
      [ids.validatedNowInvalid]
    )
    await query(
      "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'voter-2', 1)",
      [ids.validatedNowInvalid]
    )
    // Votes up, down, up: validated. voter-0 goes: one down, one up left.
    const counts = await recomputeAfterVotesDeleted(
      query,
      [ids.validatedNowInvalid],
      deleteVoter('voter-0')
    )
    expect(await clip('validatedNowInvalid')).toEqual({
      is_valid: null,
      validated_at: null,
    })
    expect(counts).toEqual({ clips: 1, sentences: 1 })
    expect((await flags()).s3).toBe(0)
  })

  it('reads the clips in id order', async () => {
    let read: number[] = []
    const recording: Query = (sql, params) => {
      if (/FOR UPDATE/.test(sql)) read = (params?.[0] as number[]) ?? []
      return query(sql, params)
    }
    const given = [
      ids.validatedNowInvalid,
      ids.invalidatedNowValid,
      ids.validatedOneUpLeft,
    ]
    await recomputeAfterVotesDeleted(recording, given, async () => undefined)
    expect(read).toEqual([...given].sort((a, b) => a - b))
  })

  it('leaves a clip whose remaining votes give the state it holds', async () => {
    // validatedAgrees: up, up, down. The down voter goes: two up left.
    const counts = await recomputeAfterVotesDeleted(
      query,
      [ids.validatedAgrees],
      deleteVoter('voter-2')
    )
    expect(await clip('validatedAgrees')).toEqual({
      is_valid: 1,
      validated_at: OLD_DATE,
    })
    expect(counts).toEqual({ clips: 0, sentences: 0 })
  })

  it('reads and writes in lists of 1000 at most, and clears a sentence whose clips span them', async () => {
    // 2500 validated clips on s7, each on two up votes, one the account's.
    await query("INSERT INTO sentences (id, has_valid_clip) VALUES ('s7', 1)")
    const first = (
      await query(
        'INSERT INTO clips (original_sentence_id, is_valid, validated_at) VALUES ?',
        [Array.from({ length: 2500 }, () => ['s7', 1, OLD_DATE])]
      )
    ).insertId
    const many = Array.from({ length: 2500 }, (_, i) => first + i)
    await query('INSERT INTO votes (clip_id, client_id, is_valid) VALUES ?', [
      many.flatMap(id => [
        [id, 'voter-0', 1],
        [id, 'scrubbed', 1],
      ]),
    ])
    let longestList = 0
    const counting: Query = (sql, params) => {
      for (const p of params ?? [])
        if (Array.isArray(p)) longestList = Math.max(longestList, p.length)
      return query(sql, params)
    }

    const counts = await recomputeAfterVotesDeleted(
      counting,
      many,
      deleteVoter('scrubbed')
    )

    expect(longestList).toBeLessThanOrEqual(1000)
    expect(counts).toEqual({ clips: 2500, sentences: 1 })
    expect((await flags()).s7).toBe(0)
  })

  it('runs the delete for no clip, and changes nothing', async () => {
    const deleteVotes = jest.fn(async () => undefined)
    expect(await recomputeAfterVotesDeleted(query, [], deleteVotes)).toEqual({
      clips: 0,
      sentences: 0,
    })
    expect(deleteVotes).toHaveBeenCalledTimes(1)
  })
})

// The migration keeps what it changed, so that its down can put it back.
describe('the backup of recomputeAllClipStates', () => {
  const backedUpClips = async () =>
    Object.fromEntries(
      (
        await query(
          'SELECT id, is_valid, DATE_FORMAT(validated_at, "%Y-%m-%d") AS validated_at, is_valid_after FROM ?? ORDER BY id',
          [BACKUP.clips]
        )
      ).map(
        (r: {
          id: number
          is_valid: number | null
          validated_at: string | null
          is_valid_after: number | null
        }) => [
          Object.keys(ids).find(name => ids[name] === Number(r.id)),
          [r.is_valid, r.validated_at, r.is_valid_after],
        ]
      )
    )

  const backedUpSentences = async () =>
    (await query('SELECT id FROM ?? ORDER BY id', [BACKUP.sentences])).map(
      (r: { id: string }) => r.id
    )

  const backedUpEverything = {
    validatedOneUpLeft: [1, OLD_DATE, null],
    validatedNoVoteLeft: [1, OLD_DATE, null],
    validatedNowInvalid: [1, OLD_DATE, 0],
    invalidatedNowUndecided: [0, OLD_DATE, null],
    invalidatedNowValid: [0, OLD_DATE, 1],
  }

  beforeEach(() => createClipStateBackup(query, BACKUP))

  it('keeps each changed clip as it was, with the state written, and each cleared sentence', async () => {
    await recomputeAllClipStates(query, {
      batchSize: 3,
      transactionPerList: true,
      backup: BACKUP,
    })

    expect(await backedUpClips()).toEqual(backedUpEverything)
    expect(await backedUpSentences()).toEqual(['s1', 's3'])
  })

  it('keeps nothing of a list that fails, and the rerun keeps what it changes', async () => {
    let failed = false
    const failing: Query = async (sql, params) => {
      if (!failed && sql.startsWith('UPDATE sentences')) {
        failed = true
        throw new Error('lost connection')
      }
      return query(sql, params)
    }
    await expect(
      recomputeAllClipStates(failing, {
        batchSize: 3,
        transactionPerList: true,
        backup: BACKUP,
      })
    ).rejects.toThrow('lost connection')
    expect(await backedUpClips()).toEqual({})
    expect(await backedUpSentences()).toEqual([])

    await recomputeAllClipStates(query, {
      batchSize: 3,
      transactionPerList: true,
      backup: BACKUP,
    })
    expect(await backedUpClips()).toEqual(backedUpEverything)
    expect(await backedUpSentences()).toEqual(['s1', 's3'])
  })

  it('keeps the first state of a clip a second run changes again', async () => {
    await recomputeAllClipStates(query, {
      transactionPerList: true,
      backup: BACKUP,
    })
    // validatedOneUpLeft, undecided now, gets a down vote and a second one:
    // the state written last time is gone, and a second run writes another.
    await query('UPDATE clips SET is_valid = 1 WHERE id = ?', [
      ids.validatedOneUpLeft,
    ])
    await query(
      "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'voter-8', 0), (?, 'voter-9', 0)",
      [ids.validatedOneUpLeft, ids.validatedOneUpLeft]
    )

    await recomputeAllClipStates(query, {
      transactionPerList: true,
      backup: BACKUP,
    })

    expect((await backedUpClips()).validatedOneUpLeft).toEqual([1, OLD_DATE, 0])
    // The votes are those of the second change: down puts the first state
    // back.
    await restoreClipStateBackup(query, BACKUP)
    expect(await clip('validatedOneUpLeft')).toEqual({
      is_valid: 1,
      validated_at: OLD_DATE,
    })
  })

  it('reruns a list that deadlocks, and counts and keeps its clips once', async () => {
    let deadlocked = false
    const deadlocking: Query = async (sql, params) => {
      if (!deadlocked && /^\s*UPDATE clips/.test(sql)) {
        deadlocked = true
        throw Object.assign(new Error('Deadlock found'), {
          code: 'ER_LOCK_DEADLOCK',
        })
      }
      return query(sql, params)
    }

    const counts = await recomputeAllClipStates(deadlocking, {
      transactionPerList: true,
      backup: BACKUP,
    })

    expect(deadlocked).toBe(true)
    expect(counts).toEqual({ clips: STALE.length, sentences: 2 })
    expect(await backedUpClips()).toEqual(backedUpEverything)
    expect(await backedUpSentences()).toEqual(['s1', 's3'])
  })

  // validatedOneUpLeft is s1's only clip. A second up vote arrives after the
  // range is read, before its list's transaction: the list neither changes
  // the clip nor keeps it, and s1 keeps its flag.
  it('keeps only what it writes when a vote lands between the read and the list', async () => {
    let voted = false
    const racing: Query = async (sql, params) => {
      if (!voted && sql === 'START TRANSACTION') {
        voted = true
        await query(
          "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'late-voter', 1)",
          [ids.validatedOneUpLeft]
        )
      }
      return query(sql, params)
    }

    const counts = await recomputeAllClipStates(racing, {
      transactionPerList: true,
      backup: BACKUP,
    })

    const { validatedOneUpLeft, ...rest } = backedUpEverything
    expect(validatedOneUpLeft).toBeDefined()
    expect(await backedUpClips()).toEqual(rest)
    expect(await backedUpSentences()).toEqual(['s3'])
    expect(counts).toEqual({ clips: STALE.length - 1, sentences: 1 })
    expect((await clip('validatedOneUpLeft')).is_valid).toBe(1)
    expect((await flags()).s1).toBe(1)
  })

  it('refuses a backup without a transaction per list', async () => {
    await expect(
      recomputeAllClipStates(query, { backup: BACKUP })
    ).rejects.toThrow('A backup of clip states needs transactionPerList')
    expect((await clip('validatedOneUpLeft')).is_valid).toBe(1)
  })

  it('keeps nothing of a list that fails between its backup and its update', async () => {
    let failed = false
    const failing: Query = async (sql, params) => {
      if (!failed && /^\s*UPDATE clips/.test(sql)) {
        failed = true
        throw new Error('lost connection')
      }
      return query(sql, params)
    }
    await expect(
      recomputeAllClipStates(failing, {
        batchSize: 100,
        transactionPerList: true,
        backup: BACKUP,
      })
    ).rejects.toThrow('lost connection')
    expect(await backedUpClips()).toEqual({})
  })

  it('copies the id columns of clips and sentences', async () => {
    const columns = async (table: string) =>
      (
        await query(
          `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type,
             COLLATION_NAME AS collation
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'id'`,
          [table]
        )
      )[0]
    expect(await columns(BACKUP.clips)).toEqual(await columns('clips'))
    expect(await columns(BACKUP.sentences)).toEqual(await columns('sentences'))
  })

  it('keeps nothing without a backup', async () => {
    await recomputeAllClipStates(query, { batchSize: 3 })
    expect(await backedUpClips()).toEqual({})
  })
})

describe('restoreClipStateBackup', () => {
  beforeEach(async () => {
    await createClipStateBackup(query, BACKUP)
    await recomputeAllClipStates(query, {
      batchSize: 3,
      transactionPerList: true,
      backup: BACKUP,
    })
  })

  it('puts back every clip and sentence flag the migration changed', async () => {
    const counts = await restoreClipStateBackup(query, BACKUP)

    expect(counts).toEqual({ clips: STALE.length, sentences: 2 })
    for (const name of Object.keys(CLIPS))
      expect(await clip(name)).toEqual({
        is_valid: CLIPS[name].state,
        validated_at: CLIPS[name].state === null ? null : OLD_DATE,
      })
    expect(await flags()).toEqual(SENTENCES)
  })

  it('leaves a clip whose state changed since, and a sentence whose flag did', async () => {
    // A vote since the migration validated invalidatedNowUndecided; s3 got
    // its flag back from a new validated clip.
    await query('UPDATE clips SET is_valid = 1 WHERE id = ?', [
      ids.invalidatedNowUndecided,
    ])
    await query("UPDATE sentences SET has_valid_clip = 1 WHERE id = 's3'")

    const counts = await restoreClipStateBackup(query, BACKUP)

    expect(counts).toEqual({ clips: STALE.length - 1, sentences: 1 })
    expect((await clip('invalidatedNowUndecided')).is_valid).toBe(1)
    expect((await clip('validatedOneUpLeft')).is_valid).toBe(1)
  })

  // s1's only clip was validatedOneUpLeft. Votes since the migration
  // invalidated it: the clip stays, and so does the cleared flag.
  it('leaves a sentence flag cleared when its clip was not put back', async () => {
    await query('UPDATE clips SET is_valid = 0 WHERE id = ?', [
      ids.validatedOneUpLeft,
    ])

    const counts = await restoreClipStateBackup(query, BACKUP)

    expect(counts).toEqual({ clips: STALE.length - 1, sentences: 1 })
    expect(await flags()).toMatchObject({ s1: 0, s3: 1 })
  })

  // Each of these clips still holds the state the migration wrote, but the
  // votes it rests on changed since: putting the old state back would undo
  // what those votes decided.
  it('leaves a clip whose votes changed since, though its state did not', async () => {
    // invalidatedNowUndecided (up, down): one more up and one more down.
    await query(
      "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'voter-8', 1), (?, 'voter-9', 0)",
      [ids.invalidatedNowUndecided, ids.invalidatedNowUndecided]
    )
    // validatedOneUpLeft (up): the vote is changed to down.
    await query(
      "UPDATE votes SET is_valid = 0 WHERE clip_id = ? AND client_id = 'voter-0'",
      [ids.validatedOneUpLeft]
    )
    // validatedNowInvalid (down, down): one goes with its account, and no
    // vote recomputes the clip.
    await query(
      "DELETE FROM votes WHERE clip_id = ? AND client_id = 'voter-0'",
      [ids.validatedNowInvalid]
    )

    const counts = await restoreClipStateBackup(query, BACKUP)

    expect(counts).toEqual({ clips: STALE.length - 3, sentences: 0 })
    expect((await clip('invalidatedNowUndecided')).is_valid).toBeNull()
    expect((await clip('validatedOneUpLeft')).is_valid).toBeNull()
    expect((await clip('validatedNowInvalid')).is_valid).toBe(0)
    expect(await clip('validatedNoVoteLeft')).toEqual({
      is_valid: 1,
      validated_at: OLD_DATE,
    })
    expect(await flags()).toMatchObject({ s1: 0, s3: 0 })
  })

  // The votes changed, but their up and down counts did not: a count would
  // not see it.
  it('leaves a clip whose votes changed since, though their counts did not', async () => {
    // invalidatedNowValid (up, up): a new up vote, and voter-0's goes with
    // its account.
    await query(
      "INSERT INTO votes (clip_id, client_id, is_valid) VALUES (?, 'voter-8', 1)",
      [ids.invalidatedNowValid]
    )
    await query(
      "DELETE FROM votes WHERE clip_id = ? AND client_id = 'voter-0'",
      [ids.invalidatedNowValid]
    )
    // invalidatedNowUndecided (up, down): each vote is changed the other way.
    await query('UPDATE votes SET is_valid = 1 - is_valid WHERE clip_id = ?', [
      ids.invalidatedNowUndecided,
    ])

    const counts = await restoreClipStateBackup(query, BACKUP)

    expect(counts.clips).toBe(STALE.length - 2)
    expect((await clip('invalidatedNowValid')).is_valid).toBe(1)
    expect((await clip('invalidatedNowUndecided')).is_valid).toBeNull()
  })

  // s5 had no validated clip; the migration validated invalidatedNowValid,
  // and a recording since set s5's flag from it, as saveClip does. Putting
  // the clip back to invalidated leaves s5 with no validated clip.
  it('clears the flag of a sentence whose last validated clip it puts back out of validated', async () => {
    await query("UPDATE sentences SET has_valid_clip = 1 WHERE id = 's5'")

    await restoreClipStateBackup(query, BACKUP)

    expect((await clip('invalidatedNowValid')).is_valid).toBe(0)
    expect((await flags()).s5).toBe(0)
  })

  it('restores in id lists of 1000 at most', async () => {
    let longestList = 0
    const counting: Query = (sql, params) => {
      for (const p of params ?? [])
        if (Array.isArray(p)) longestList = Math.max(longestList, p.length)
      return query(sql, params)
    }
    await query(
      'INSERT INTO ?? (id, is_valid, is_valid_after, votes_digest) VALUES ?',
      [
        BACKUP.clips,
        Array.from({ length: 2500 }, (_, i) => [1_000_000 + i, 1, null, 0]),
      ]
    )

    await restoreClipStateBackup(counting, BACKUP)

    expect(longestList).toBeGreaterThan(0)
    expect(longestList).toBeLessThanOrEqual(1000)
  })

  it('commits each restored list on its own', async () => {
    await conn.query('SET autocommit = 0')
    try {
      const statements: string[] = []
      const logged: Query = (sql, params) => {
        statements.push(sql.trim())
        return query(sql, params)
      }
      await query(
        'INSERT INTO ?? (id, is_valid, is_valid_after, votes_digest) VALUES ?',
        [
          BACKUP.clips,
          Array.from({ length: 1500 }, (_, i) => [1_000_000 + i, 1, null, 0]),
        ]
      )
      await query('COMMIT')

      await restoreClipStateBackup(logged, BACKUP)

      // Clips: the five backed up and 1500 more, two lists; sentences: one.
      expect(statements.filter(q => q === 'START TRANSACTION')).toHaveLength(3)
      expect(statements.filter(q => q === 'COMMIT')).toHaveLength(3)
      // Each list is committed: another connection sees the first restored.
      const other = await connect(TEST_DB)
      try {
        const [rows] = await other.query(
          'SELECT is_valid FROM clips WHERE id = ?',
          [ids.validatedOneUpLeft]
        )
        expect((rows as { is_valid: number }[])[0].is_valid).toBe(1)
      } finally {
        await other.end()
      }
    } finally {
      await conn.query('SET autocommit = 1')
    }
  })

  it('restores nothing from empty tables', async () => {
    await query('DELETE FROM ??', [BACKUP.clips])
    await query('DELETE FROM ??', [BACKUP.sentences])
    expect(await restoreClipStateBackup(query, BACKUP)).toEqual({
      clips: 0,
      sentences: 0,
    })
  })
})

// saveVote (db.ts) stores a clip's state on every vote, by its own copy of
// the rule these helpers apply.
describe('the rule saveVote applies', () => {
  it('gives every mix of votes the state recomputeAllClipStates gives', async () => {
    await query('DELETE FROM votes')
    await query('DELETE FROM clips')
    const saving = {
      mysql: {
        query: (sql: string, params?: unknown[]) => conn.query(sql, params),
      },
      createOrVerifyUserClient: async (): Promise<void> => undefined,
    } as unknown as DB
    const states = new Set<number | null>()
    for (let up = 0; up <= 3; up++)
      for (let down = 0; down <= 3; down++)
        for (const nulls of [0, 1]) {
          if (up + down === 0) continue
          const votes: (0 | 1 | null)[] = [
            ...Array(up).fill(1),
            ...Array(down).fill(0),
            ...Array(nulls).fill(null),
          ]
          const name = `mix-${up}-${down}-${nulls}`
          await addClip(name, 's1', null, votes)
          // voter-0 casts its vote again, so saveVote stores the state of all
          // the votes. saveVote takes any truthy value as an up vote.
          await DB.prototype.saveVote.call(
            saving,
            String(ids[name]),
            'voter-0',
            votes[0] === 1 ? '1' : ''
          )
          states.add((await clip(name)).is_valid)
        }

    expect(states).toEqual(new Set([0, 1, null]))
    expect(await recomputeAllClipStates(query)).toEqual({
      clips: 0,
      sentences: 0,
    })
  })
})
