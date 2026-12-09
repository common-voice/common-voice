// A clip's stored state (clips.is_valid) recomputed from the votes it has left.
//
// saveVote (db.ts) sets a clip's state from its votes on every vote.
// markInvalid (db.ts, from bucket.ts) sets it to invalidated, whatever the
// votes give, when the clip's file is under 256 bytes or cannot be read.
//
// Used by the recompute-clip-states migration on every clip, and by
// scripts/scrub-user.js (from the build, server/js) on the clips a deleted
// account voted on. Plain SQL through a query function, so both can call it.

import { CHUNK, chunks, idLists, Query, runInTransaction } from '../common'

export type ClipStateCounts = { clips: number; sentences: number }

/** The names of the two tables that keep what recomputeAllClipStates changed. */
export type ClipStateBackup = { clips: string; sentences: string }

type StaleClip = { id: number; sentence_id: string; state_now: number | null }

// The state a clip's votes give, as saveVote decides it: validated at two or
// more up votes and more up than down, invalidated at two or more down votes
// and more down than up, otherwise undecided (NULL). A vote with a NULL
// is_valid counts as neither. Over `votes v`, grouped by clip.
const STATE_BY_VOTES = `CASE
    WHEN SUM(v.is_valid = 1) >= 2 AND SUM(v.is_valid = 1) > SUM(v.is_valid = 0) THEN 1
    WHEN SUM(v.is_valid = 0) >= 2 AND SUM(v.is_valid = 0) > SUM(v.is_valid = 1) THEN 0
  END`

// A fingerprint of a clip's vote rows, over `votes v`: 64 bits of each row's
// id and value, XORed. Any vote added or deleted, or left with another value,
// changes it (vote ids are unique, so no two rows cancel); its order does not.
// A vote recast with the same value, or changed and changed back, keeps its
// row and value (saveVote updates the row in place), and does not: nothing in
// votes or clips records it. A clip with no vote gives 0, in a GROUP BY and in
// a subquery alike.
const VOTES_DIGEST = `BIT_XOR(CAST(CONV(LEFT(SHA2(
    CONCAT(v.id, ':', COALESCE(v.is_valid, 'n')), 256), 16), 16, 10) AS UNSIGNED))`

// HAVING sees c.is_valid only through the select list: every query that uses
// these conditions selects c.is_valid.

// A clip whose stored state is the one its votes give.
const VOTE_DRIVEN = `c.is_valid <=> ${STATE_BY_VOTES}`

// A clip whose stored state is not the one its votes give.
const CHANGED = `NOT (${VOTE_DRIVEN})`

// A clip to recompute when nothing is known of its earlier votes: its state is
// not the one its votes give, and it has a vote or is stored as validated. An
// invalidated clip with no vote stays as it is. An invalidated clip with a
// vote is recomputed even when markInvalid set it: the stored state does not
// say which wrote it. Made undecided, it goes back to the listen pool, and
// bucket.ts checks its file again before serving it. Made validated (two or
// more up votes), it is not served and its file is not checked again: such a
// 0 comes from a storage error or from serving an already validated clip, so
// the file is most likely good, and the release reads only the votes.
const STALE = `${CHANGED} AND (COUNT(v.id) > 0 OR c.is_valid = 1)`

const staleClips = (where: string) => `
  SELECT c.id, c.original_sentence_id AS sentence_id, c.is_valid AS state_now
  FROM clips c
  LEFT JOIN votes v ON v.clip_id = c.id
  WHERE ${where}
  GROUP BY c.id
  HAVING ${STALE}`

// The given clips that still meet having, with the state their votes give now.
const changing = (having: string) => `
  SELECT c.id, c.is_valid AS state_now, c.validated_at AS validated_at_now,
    ${STATE_BY_VOTES} AS state,
    ${VOTES_DIGEST} AS votes_digest
  FROM clips c
  LEFT JOIN votes v ON v.clip_id = c.id
  WHERE c.id IN (?)
  GROUP BY c.id
  HAVING ${having}`

// The state is computed again in the update, so a vote cast since the read
// counts. validated_at as saveVote sets it: the time of a decided state, NULL
// when undecided.
const updateClips = (having: string) => `
  UPDATE clips upd
  INNER JOIN (${changing(having)}) t ON t.id = upd.id
  SET upd.validated_at = IF(t.state IS NULL, NULL, NOW()),
      upd.is_valid = t.state`

// A clip's state and validated_at before the change, the state written, and
// the fingerprint of the votes it was written from. A clip changed twice keeps the
// state it had before the first change, and the rest of the last change.
const backUpClips = (having: string) => `
  INSERT INTO ?? (id, is_valid, validated_at, is_valid_after, votes_digest)
  SELECT t.id, t.state_now, t.validated_at_now, t.state, t.votes_digest
  FROM (${changing(having)}) t
  ON DUPLICATE KEY UPDATE is_valid_after = VALUES(is_valid_after),
    votes_digest = VALUES(votes_digest)`

// A sentence whose flag says it has a validated clip, and that has none left.
// The flag is only cleared here: setting it on a sentence would drop its
// undecided clips from the listen pool.
const LOSES_LAST_VALIDATED = `
  s.id IN (?) AND s.has_valid_clip = 1
  AND NOT EXISTS (
    SELECT 1 FROM clips c
    WHERE c.original_sentence_id = s.id AND c.is_valid = 1
  )`

const ZERO: ClipStateCounts = { clips: 0, sentences: 0 }

const add = (a: ClipStateCounts, b: ClipStateCounts): ClipStateCounts => ({
  clips: a.clips + b.clips,
  sentences: a.sentences + b.sentences,
})

const clearFlags = async (
  query: Query,
  sentenceIds: readonly string[],
  backup?: ClipStateBackup
): Promise<number> => {
  let cleared = 0
  for (const chunk of idLists(sentenceIds)) {
    if (backup)
      await query(
        `INSERT IGNORE INTO ?? (id)
         SELECT s.id FROM sentences s WHERE ${LOSES_LAST_VALIDATED}`,
        [backup.sentences, chunk]
      )
    cleared += (
      await query(
        `UPDATE sentences s SET s.has_valid_clip = 0 WHERE ${LOSES_LAST_VALIDATED}`,
        [chunk]
      )
    ).affectedRows
  }
  return cleared
}

/**
 * Clears sentences.has_valid_clip on the given sentences that have no
 * validated clip left, and returns how many it cleared.
 */
export const clearValidClipFlags = (
  query: Query,
  sentenceIds: readonly string[]
): Promise<number> => clearFlags(query, sentenceIds)

// Writes the given stale clips, and clears the flag of the sentences they
// leave with no validated clip. Every decision is made from reads in the
// caller's transaction, not from the given rows: the update keeps only the
// clips that still meet having, and every sentence of the list is checked,
// whatever state its clip was read in, since a vote can change a clip after
// the read. A sentence whose clips span two calls is cleared by the second:
// the first has written its clips by then.
const write = async (
  query: Query,
  stale: StaleClip[],
  having: string,
  backup?: ClipStateBackup
): Promise<ClipStateCounts> => {
  const ids = stale.map(r => r.id)
  if (backup) await query(backUpClips(having), [backup.clips, ids])
  const clips = (await query(updateClips(having), [ids])).affectedRows

  const sentences = await clearFlags(
    query,
    stale.map(r => r.sentence_id),
    backup
  )
  return { clips, sentences }
}

/**
 * Recomputes the state of the clips a deleted account voted on. Reads which of
 * them hold the state their votes give, runs deleteVotes, then recomputes
 * those, including the ones left with no vote: a clip the account's votes had
 * invalidated becomes undecided. A clip whose state its votes did not give
 * (markInvalid's) is left as it is. Run it in the transaction that deletes the
 * votes.
 *
 * The read is a locking read: it sees the latest committed votes and states,
 * not the transaction's snapshot, and holds the clips and their votes until
 * the transaction ends, so no vote or markInvalid changes them before the
 * update. Its locks are exclusive: shared ones would have to be upgraded at
 * the update, and two scrubs of the same clips would deadlock there. Its ids
 * go straight to the update, which reads the rows again after the delete; no
 * snapshot read comes between.
 */
export const recomputeAfterVotesDeleted = async (
  query: Query,
  clipIds: readonly number[],
  deleteVotes: () => Promise<unknown>
): Promise<ClipStateCounts> => {
  const voteDriven: StaleClip[] = []
  // In id order: two scrubs lock the clips they share in the same order.
  for (const chunk of idLists(clipIds)) {
    const rows: StaleClip[] = await query(
      `SELECT c.id, c.original_sentence_id AS sentence_id, c.is_valid AS state_now
       FROM clips c
       LEFT JOIN votes v ON v.clip_id = c.id
       WHERE c.id IN (?)
       GROUP BY c.id
       HAVING ${VOTE_DRIVEN}
       FOR UPDATE`,
      [chunk]
    )
    voteDriven.push(...rows)
  }

  await deleteVotes()

  let counts = ZERO
  for (const chunk of chunks(voteDriven))
    counts = add(counts, await write(query, chunk, CHANGED))
  return counts
}

/**
 * Recomputes the state of every clip, in id ranges of batchSize; each range's
 * stale clips are read without locks, then written in lists of 1,000. With
 * transactionPerList, each list runs in its own transaction: its clip states,
 * sentence flags and backup rows commit or roll back together, whatever the
 * connection's autocommit, and its locks last for that list only, so a live
 * vote waits for one list at most. A list that live voting deadlocks is run
 * again (runInTransaction). A list that fails is rolled back and the error
 * thrown; the lists before it stay committed, and a second run finds nothing
 * to change in them. A sentence whose clips fall in two lists is cleared by
 * the later one; if that one fails, its clips stay stale, and a second run
 * clears the sentence. With backup (which needs transactionPerList), each
 * changed clip and each cleared sentence is kept in the backup tables first
 * (createClipStateBackup), for restoreClipStateBackup.
 */
export const recomputeAllClipStates = async (
  query: Query,
  {
    batchSize = 100_000,
    transactionPerList = false,
    backup,
    log,
  }: {
    batchSize?: number
    transactionPerList?: boolean
    backup?: ClipStateBackup
    log?: (line: string) => void
  } = {}
): Promise<ClipStateCounts> => {
  // Without a transaction, a vote between the backup and the update would
  // make the backup differ from what the update wrote.
  if (backup && !transactionPerList)
    throw new Error('A backup of clip states needs transactionPerList')
  // db-migrate's --dry-run resolves every query with undefined: no clip.
  const [{ lo, hi } = { lo: null, hi: null }] =
    (await query('SELECT MIN(id) AS lo, MAX(id) AS hi FROM clips')) ?? []
  if (lo === null) return ZERO

  const first = Number(lo)
  const last = Number(hi)
  const startedAt = Date.now()
  let loggedAt = startedAt
  let counts = ZERO
  for (let from = first; from <= last; from += batchSize) {
    const to = Math.min(from + batchSize - 1, last)
    const stale: StaleClip[] = await query(staleClips('c.id BETWEEN ? AND ?'), [
      from,
      to,
    ])
    // Under autocommit off (db-migrate's own transaction), the read opens a
    // transaction that only the next START TRANSACTION would end: a range
    // with nothing stale would keep its snapshot open into the next range.
    if (transactionPerList) await query('COMMIT')
    for (const chunk of chunks(stale)) {
      const list = () => write(query, chunk, STALE, backup)
      counts = add(
        counts,
        transactionPerList
          ? await runInTransaction(query, list, { log })
          : await list()
      )
    }
    if (log && (Date.now() - loggedAt > 30_000 || to === last)) {
      loggedAt = Date.now()
      log(
        `clip states: ids up to ${to} of ${last}, ` +
          `${counts.clips} clips, ${counts.sentences} sentences, ` +
          `${Math.round((loggedAt - startedAt) / 1000)}s`
      )
    }
  }
  return counts
}

/**
 * Creates the backup tables recomputeAllClipStates fills, when they are
 * missing: a changed clip's id, its state and validated_at before the change,
 * the state written and the fingerprint of the votes it was written from
 * (VOTES_DIGEST); a cleared
 * sentence's id. The columns taken from clips and sentences are copied, so
 * their types and collation are the same.
 */
export const createClipStateBackup = async (
  query: Query,
  tables: ClipStateBackup
): Promise<void> => {
  await query(
    `CREATE TABLE IF NOT EXISTS ?? (
       votes_digest bigint unsigned DEFAULT NULL,
       PRIMARY KEY (id)
     )
     SELECT id, is_valid, validated_at, is_valid AS is_valid_after
     FROM clips LIMIT 0`,
    [tables.clips]
  )
  await query(
    `CREATE TABLE IF NOT EXISTS ?? (PRIMARY KEY (id))
     SELECT id FROM sentences LIMIT 0`,
    [tables.sentences]
  )
}

// Rows of a backup table after id, in id order, at most CHUNK.
const nextIds = async (
  query: Query,
  table: string,
  after: number | string
): Promise<(number | string)[]> =>
  (
    await query('SELECT id FROM ?? WHERE id > ? ORDER BY id LIMIT ?', [
      table,
      after,
      CHUNK,
    ])
  ).map((r: { id: number | string }) => r.id)

/**
 * Puts back what recomputeAllClipStates changed, from the backup tables: a
 * clip's state and validated_at, where the clip still holds the state the
 * recompute wrote and its vote rows (ids and values) are still the ones it was
 * written from, by their fingerprint (VOTES_DIGEST): a vote cast or deleted
 * since, or left with another value, decided it anew, and it stays. A vote
 * recast with the same value, or changed and changed back, leaves no trace,
 * and the clip is put back. And a sentence's flag, where it is still cleared and the sentence has a validated
 * clip again. A clip put back out of validated can leave its sentence with
 * none: each clip list rechecks the sentences of its clips in the same
 * transaction, and clears the flag where no validated clip is left (not
 * counted). Returns how many of each it put back. Each list of 1,000 runs in
 * its own transaction (run again on a deadlock), so a live vote waits for one
 * list at most, whatever the connection's autocommit.
 */
export const restoreClipStateBackup = async (
  query: Query,
  tables: ClipStateBackup
): Promise<ClipStateCounts> => {
  let counts = ZERO
  for (
    let ids = await nextIds(query, tables.clips, 0);
    ids.length > 0;
    ids = await nextIds(query, tables.clips, ids[ids.length - 1])
  )
    counts = add(counts, {
      clips: await runInTransaction(query, async () => {
        const sentenceIds = (
          await query(
            'SELECT DISTINCT original_sentence_id AS id FROM clips WHERE id IN (?)',
            [ids]
          )
        ).map((r: { id: string }) => r.id)
        const restored = (
          await query(
            `UPDATE clips c INNER JOIN ?? b ON b.id = c.id
             SET c.is_valid = b.is_valid, c.validated_at = b.validated_at
             WHERE b.id IN (?) AND c.is_valid <=> b.is_valid_after
               AND b.votes_digest = (
                 SELECT ${VOTES_DIGEST} FROM votes v WHERE v.clip_id = c.id
               )`,
            [tables.clips, ids]
          )
        ).affectedRows
        await clearFlags(query, sentenceIds)
        return restored
      }),
      sentences: 0,
    })
  for (
    let ids = await nextIds(query, tables.sentences, '');
    ids.length > 0;
    ids = await nextIds(query, tables.sentences, ids[ids.length - 1])
  )
    counts = add(counts, {
      clips: 0,
      sentences: (
        await runInTransaction(query, () =>
          query(
            `UPDATE sentences s SET s.has_valid_clip = 1
             WHERE s.id IN (?) AND s.has_valid_clip = 0
             AND EXISTS (
               SELECT 1 FROM clips c
               WHERE c.original_sentence_id = s.id AND c.is_valid = 1
             )`,
            [ids]
          )
        )
      ).affectedRows,
    })
  return counts
}
