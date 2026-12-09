// A sentence's stored validation (sentences.is_validated, is_used) after
// sentence votes are deleted.
//
// The sentence-validation job (updateValidatedSentencesProcessor.ts) sets both
// once a sentence has 2 approving votes, and never sets them back; rejection
// is not stored (the review query counts the votes). Other writers set them
// too: bulk imports and migrations validate sentences without votes, and
// migrations take sentences out of use (is_used = 0). A vote is stored
// whatever the sentence's state: only the review page offers unvalidated
// sentences. So the votes left do not tell which sentences votes validated;
// what the votes gave before the delete does. A sentence validated by an
// import that also had 2 approvals, and lost them with the account, cannot
// be told apart, and is set back too.
//
// Used by scripts/scrub-user.js (from the build, server/js) on the sentences a
// deleted account voted on: approvedSentencesInUse before the votes are
// deleted, unvalidateSentencesAfterVotesDeleted after, in one transaction.

import { idLists, Query } from '../common'

// A validated sentence in use, with no taxonomy entry (the review page never
// offers a sentence with one). lock is the subquery's locking
// clause: a locking SELECT does not lock, nor read current, the rows of its
// subqueries without one of their own.
const inUse = (lock = '') => `s.is_validated = 1 AND s.is_used = 1
  AND NOT EXISTS (
    SELECT 1 FROM taxonomy_entries te WHERE te.sentence_id = s.id ${lock}
  )`

const approvals = (lock = '') => `(
    SELECT COALESCE(SUM(sv.vote), 0) FROM sentence_votes sv
    WHERE sv.sentence_id = s.id ${lock}
  )`

/**
 * The given sentences that are validated, in use, have no taxonomy entry and
 * have 2 or more approving votes. Run it before the votes are deleted, in the
 * transaction that deletes them.
 *
 * The read is a locking read: it sees the latest committed sentences and
 * votes, not the transaction's snapshot, so a sentence the validation job
 * validated since the transaction's first read is not missed. It holds the
 * sentences and their votes until the transaction ends, exclusively, as the
 * delete and the update need them so: a second scrub of the same sentences
 * waits instead of deadlocking. The taxonomy entries, only read, are shared.
 * A subquery that finds no row locks the gap: a new vote or taxonomy entry
 * on these sentences waits for the transaction too. A new clip of one waits
 * as well: its foreign key needs a shared lock on the sentence.
 */
export const approvedSentencesInUse = async (
  query: Query,
  sentenceIds: readonly string[]
): Promise<string[]> => {
  const approved: string[] = []
  for (const chunk of idLists(sentenceIds))
    approved.push(
      ...(
        await query(
          `SELECT s.id FROM sentences s
           WHERE s.id IN (?) AND ${inUse('FOR SHARE')}
             AND ${approvals('FOR UPDATE')} >= 2
           FOR UPDATE`,
          [chunk]
        )
      ).map((r: { id: string }) => r.id)
    )
  return approved
}

/**
 * Sets is_validated and is_used back to 0 on the given sentences, as
 * approvedSentencesInUse returned them before the votes were deleted, that
 * are still validated and in use with no taxonomy entry, have no clip, in
 * any state, and fewer than 2 approving votes left. A sentence with a clip
 * has been recorded and keeps its validation. Returns how many it set back.
 *
 * It leaves a sentence as the validation job would have, had the account
 * never voted: the review page offers it again when its votes left are fewer
 * than 2 or a tie at one each; with more rejections than approvals left, it
 * stays out of use and out of review, as a rejected sentence does. The clip
 * check is not a locking read: it holds because approvedSentencesInUse locked
 * each of these sentences, so no clip of one can be added meanwhile.
 */
export const unvalidateSentencesAfterVotesDeleted = async (
  query: Query,
  sentenceIds: readonly string[]
): Promise<number> => {
  let unvalidated = 0
  for (const chunk of idLists(sentenceIds))
    unvalidated += (
      await query(
        `UPDATE sentences s SET s.is_validated = 0, s.is_used = 0
         WHERE s.id IN (?) AND ${inUse()}
           AND NOT EXISTS (
             SELECT 1 FROM clips c WHERE c.original_sentence_id = s.id
           )
           AND ${approvals()} < 2`,
        [chunk]
      )
    ).affectedRows
  return unvalidated
}
