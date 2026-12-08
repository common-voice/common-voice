// A clip's stored state (clips.is_valid) recomputed from the votes it has left.
//
// saveVote (db.ts) sets a clip's state from its votes on every vote.
// markInvalid (db.ts, from bucket.ts) sets it to invalidated, whatever the
// votes give, when the clip's file is under 256 bytes or cannot be read.
//
// Used by the 20261207130000-recompute-clip-states migration on every clip, and
// by scripts/scrub-user.js (from the build, server/js) on the clips a deleted
// account voted on. Plain SQL through a query function, so both can call it.

// (sql, params) => rows for a SELECT, the result header for an UPDATE, so its
// result is typed any.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Query = (sql: string, params?: unknown[]) => Promise<any>

export type ClipStateCounts = { clips: number; sentences: number }

type StaleClip = { id: number; sentence_id: string; state_now: number | null }

// The state a clip's votes give, as saveVote decides it: validated at two or
// more up votes and more up than down, invalidated at two or more down votes
// and more down than up, otherwise undecided (NULL). Over `votes v`, grouped
// by clip.
const STATE_BY_VOTES = `CASE
    WHEN SUM(v.is_valid = 1) >= 2 AND SUM(v.is_valid = 1) > SUM(v.is_valid = 0) THEN 1
    WHEN SUM(v.is_valid = 0) >= 2 AND SUM(v.is_valid = 0) > SUM(v.is_valid = 1) THEN 0
  END`

// HAVING sees c.is_valid only through the select list: every query that uses
// these selects c.is_valid.

// A clip whose stored state is the one its votes give.
const VOTE_DRIVEN = `c.is_valid <=> ${STATE_BY_VOTES}`

// A clip whose stored state is not the one its votes give.
const CHANGED = `NOT (${VOTE_DRIVEN})`

// A clip to recompute when nothing is known of its earlier votes: its state
// is not the one its votes give, and it has a vote or is stored as validated.
// An invalidated clip with no vote stays as it is. An invalidated clip with a
// vote is recomputed even when
// markInvalid set it: the stored state does not say which wrote it, and
// bucket.ts marks a broken file again the next time it would serve it.
const STALE = `${CHANGED} AND (COUNT(v.id) > 0 OR c.is_valid = 1)`

const staleClips = (where: string) => `
  SELECT c.id, c.original_sentence_id AS sentence_id, c.is_valid AS state_now
  FROM clips c
  LEFT JOIN votes v ON v.clip_id = c.id
  WHERE ${where}
  GROUP BY c.id
  HAVING ${STALE}`

// The state is computed again in the update, so a vote cast since the read
// counts. validated_at as saveVote sets it: the time of a decided state,
// NULL when undecided.
const updateClips = (having: string) => `
  UPDATE clips upd
  INNER JOIN (
    SELECT c.id, c.is_valid AS state_now, ${STATE_BY_VOTES} AS state
    FROM clips c
    LEFT JOIN votes v ON v.clip_id = c.id
    WHERE c.id IN (?)
    GROUP BY c.id
    HAVING ${having}
  ) t ON t.id = upd.id
  SET upd.validated_at = IF(t.state IS NULL, NULL, NOW()),
      upd.is_valid = t.state`

// A sentence whose flag says it has a validated clip, and that has none left.
// The flag is only cleared here: setting it on a sentence would drop its
// undecided clips from the listen pool.
const LOSES_LAST_VALIDATED = `
  s.id IN (?) AND s.has_valid_clip = 1
  AND NOT EXISTS (
    SELECT 1 FROM clips c
    WHERE c.original_sentence_id = s.id AND c.is_valid = 1
  )`

// The same, as it would be once the given clips are no longer validated: a
// dry run counts with it, as it has written nothing.
const WOULD_LOSE_LAST_VALIDATED = `
  s.id IN (?) AND s.has_valid_clip = 1
  AND NOT EXISTS (
    SELECT 1 FROM clips c
    WHERE c.original_sentence_id = s.id AND c.is_valid = 1 AND c.id NOT IN (?)
  )`

const ZERO: ClipStateCounts = { clips: 0, sentences: 0 }

const add = (a: ClipStateCounts, b: ClipStateCounts): ClipStateCounts => ({
  clips: a.clips + b.clips,
  sentences: a.sentences + b.sentences,
})

// The most ids one query gets in a list. MySQL looks a list up by primary key
// only while it fits range_optimizer_max_mem_size (8 MB by default, about
// 10,000 ids is past it); past it, the update scans and locks every clip, so
// a list holds at most 1,000 ids.
const CHUNK = 1000

/** Splits items into lists of at most CHUNK. */
export const chunks = <T>(items: readonly T[]): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += CHUNK)
    out.push(items.slice(i, i + CHUNK))
  return out
}

/**
 * Clears sentences.has_valid_clip on the given sentences that have no
 * validated clip left, and returns how many it cleared.
 */
export const clearValidClipFlags = async (
  query: Query,
  sentenceIds: readonly string[]
): Promise<number> => {
  let cleared = 0
  for (const chunk of chunks([...new Set(sentenceIds)]))
    cleared += (
      await query(
        `UPDATE sentences s SET s.has_valid_clip = 0 WHERE ${LOSES_LAST_VALIDATED}`,
        [chunk]
      )
    ).affectedRows
  return cleared
}

// Writes the given stale clips, and clears the flag of the sentences they
// leave with no validated clip. The update skips a clip a vote cast since the
// read made agree with its state again; the flag is cleared from what the
// update left, so such a clip keeps its sentence's flag. A sentence whose
// clips span two calls is cleared by the second: the first has written its
// clips by then.
const write = async (
  query: Query,
  stale: StaleClip[],
  having: string,
  dryRun: boolean
): Promise<ClipStateCounts> => {
  const clips = dryRun
    ? stale.length
    : (await query(updateClips(having), [stale.map(r => r.id)])).affectedRows

  const losing = stale.filter(r => Number(r.state_now) === 1)
  if (losing.length === 0) return { clips, sentences: 0 }
  const sentenceIds = [...new Set(losing.map(r => r.sentence_id))]
  const sentences = dryRun
    ? Number(
        (
          await query(
            `SELECT COUNT(*) AS n FROM sentences s WHERE ${WOULD_LOSE_LAST_VALIDATED}`,
            [sentenceIds, losing.map(r => r.id)]
          )
        )[0].n
      )
    : await clearValidClipFlags(query, sentenceIds)
  return { clips, sentences }
}

const recompute = async (
  query: Query,
  where: string,
  params: unknown[],
  dryRun: boolean
): Promise<ClipStateCounts> => {
  const stale: StaleClip[] = await query(staleClips(where), params)
  let counts = ZERO
  for (const chunk of chunks(stale))
    counts = add(counts, await write(query, chunk, STALE, dryRun))
  return counts
}

/**
 * Recomputes the state of the clips a deleted account voted on. Reads which of them hold the state
 * their votes give, runs deleteVotes, then recomputes those, including the
 * ones left with no vote: a clip the account's votes had invalidated becomes
 * undecided. A clip whose state its votes did not give (markInvalid's) is
 * left as it is. Run it in the transaction that deletes the votes.
 *
 * The read is a locking read: it sees the latest committed votes and states,
 * not the transaction's snapshot, and holds the clips and their votes until
 * the transaction ends, so no vote or markInvalid changes them before the
 * update. It takes exclusive locks: shared ones would have to be upgraded at
 * the update, and two scrubs on the same clips would deadlock there. Its ids
 * go straight to the update, which reads the rows again after the delete; no
 * snapshot read comes between.
 */
export const recomputeAfterVotesDeleted = async (
  query: Query,
  clipIds: readonly number[],
  deleteVotes: () => Promise<unknown>
): Promise<ClipStateCounts> => {
  const voteDriven: StaleClip[] = []
  for (const chunk of chunks(clipIds)) {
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
    counts = add(counts, await write(query, chunk, CHANGED, false))
  return counts
}

/**
 * Recomputes the state of every clip, in id ranges of batchSize. With
 * transactionPerRange, each range runs in its own transaction: its clip
 * states and sentence flags commit together or roll back together, whatever
 * the connection's autocommit, and its locks are held for that range only.
 * A range that fails is rolled back and the error thrown; the ranges before it
 * stay committed, and a second run finds nothing to change in them.
 * Reads a range, writes its stale clips in lists of CHUNK.
 * A dry run writes nothing; its sentence count misses a sentence whose last
 * validated clips fall in different ranges or lists.
 */
export const recomputeAllClipStates = async (
  query: Query,
  {
    // An id range to read, not a list: a range is only read, and only its
    // stale clips are locked, as they are written in lists of CHUNK.
    batchSize = 100_000,
    dryRun = false,
    transactionPerRange = false,
    log,
  }: {
    batchSize?: number
    dryRun?: boolean
    transactionPerRange?: boolean
    log?: (line: string) => void
  } = {}
): Promise<ClipStateCounts> => {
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
    const inTransaction = transactionPerRange && !dryRun
    if (inTransaction) await query('START TRANSACTION')
    try {
      counts = add(
        counts,
        await recompute(query, 'c.id BETWEEN ? AND ?', [from, to], dryRun)
      )
      if (inTransaction) await query('COMMIT')
    } catch (error) {
      if (inTransaction) await query('ROLLBACK')
      throw error
    }
    if (log && (Date.now() - loggedAt > 30_000 || to === last)) {
      loggedAt = Date.now()
      log(
        `clip states${dryRun ? ' (dry run)' : ''}: ids up to ${to} of ${hi}, ` +
          `${counts.clips} clips, ${counts.sentences} sentences, ` +
          `${Math.round((loggedAt - startedAt) / 1000)}s`
      )
    }
  }
  return counts
}
