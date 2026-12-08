// A clip's stored state (clips.is_valid) recomputed from the votes it has left.
//
// Runs on the MySQL the server tests use (CI's mysql service; locally the
// CV_MYSQLHOST, CV_MYSQLPORT, CV_DB_ROOT_USER, CV_DB_ROOT_PASS of the config),
// in a scratch database it creates and drops.

import * as mysql from 'mysql2/promise'
import { getConfig } from '../../../../../config-helper'
import {
  clearValidClipFlags,
  Query,
  recomputeAfterVotesDeleted,
  recomputeAllClipStates,
} from './clip_states'

const DB = `cv_test_clip_states_${process.pid}`
const OLD_DATE = '2026-01-15'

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
  await conn.query(`CREATE DATABASE ${DB}`)
  await conn.query(`USE ${DB}`)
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
  await conn.query(`DROP DATABASE IF EXISTS ${DB}`)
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

  it('runs each range in its own transaction, and a second run finds nothing', async () => {
    const statements: string[] = []
    const logged: Query = (sql, params) => {
      statements.push(sql)
      return query(sql, params)
    }
    await recomputeAllClipStates(logged, {
      batchSize: 3,
      transactionPerRange: true,
    })
    // Nine clips, three per range.
    expect(statements.filter(q => q === 'START TRANSACTION')).toHaveLength(3)
    expect(statements.filter(q => q === 'COMMIT')).toHaveLength(3)
    expect(await recomputeAllClipStates(query, { batchSize: 3 })).toEqual({
      clips: 0,
      sentences: 0,
    })
  })

  // The connection autocommits, as under db-migrate --non-transactional.
  // Committed alone, a range's clip states would leave its sentence flags
  // set: a second run finds those clips agreeing with their votes and never
  // reads their sentences again.
  it('rolls back a range that fails between its clip and sentence writes, and a second run ends as a clean run', async () => {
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
        transactionPerRange: true,
      })
    ).rejects.toThrow('lost connection')
    // The failed range wrote nothing: its clip that would lose its sentence's
    // last validated clip is still validated.
    expect((await clip('validatedOneUpLeft')).is_valid).toBe(1)

    await recomputeAllClipStates(query, {
      batchSize: 3,
      transactionPerRange: true,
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

  it('opens no transaction in a dry run', async () => {
    const statements: string[] = []
    await recomputeAllClipStates(
      (sql, params) => {
        statements.push(sql)
        return query(sql, params)
      },
      { batchSize: 3, dryRun: true, transactionPerRange: true }
    )
    expect(statements).not.toContain('START TRANSACTION')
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

  it('counts and writes nothing in a dry run', async () => {
    const counts = await recomputeAllClipStates(query, {
      batchSize: 3,
      dryRun: true,
    })
    expect(counts).toEqual({ clips: STALE.length, sentences: 2 })
    expect(await clip('validatedOneUpLeft')).toEqual({
      is_valid: 1,
      validated_at: OLD_DATE,
    })
    expect((await flags()).s1).toBe(1)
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

      const other = await connect(DB)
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
          const other = await connect(DB)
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

  it('runs the delete for no clip, and changes nothing', async () => {
    const deleteVotes = jest.fn(async () => undefined)
    expect(await recomputeAfterVotesDeleted(query, [], deleteVotes)).toEqual({
      clips: 0,
      sentences: 0,
    })
    expect(deleteVotes).toHaveBeenCalledTimes(1)
  })
})
