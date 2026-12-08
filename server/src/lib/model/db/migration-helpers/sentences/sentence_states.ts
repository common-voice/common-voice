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
// what the votes gave before the delete does.
//
// Used by scripts/scrub-user.js (from the build, server/js) on the sentences a
// deleted account voted on: approvedSentencesInUse before the votes are
// deleted, unvalidateSentencesAfterVotesDeleted after, in one transaction.

import { chunks, Query } from '../clips'

// A validated sentence in use that the review page would offer once
// unvalidated: it has no taxonomy entry.
const IN_USE = `s.is_validated = 1 AND s.is_used = 1
  AND NOT EXISTS (SELECT 1 FROM taxonomy_entries te WHERE te.sentence_id = s.id)`

const APPROVALS = `(
    SELECT COALESCE(SUM(sv.vote), 0) FROM sentence_votes sv
    WHERE sv.sentence_id = s.id
  )`

/**
 * The given sentences that are validated, in use, have no taxonomy entry and
 * have 2 or more approving votes. Run it before the votes are deleted.
 */
export const approvedSentencesInUse = async (
  query: Query,
  sentenceIds: readonly string[]
): Promise<string[]> => {
  const approved: string[] = []
  for (const chunk of chunks([...new Set(sentenceIds)]))
    approved.push(
      ...(
        await query(
          `SELECT s.id FROM sentences s
           WHERE s.id IN (?) AND ${IN_USE} AND ${APPROVALS} >= 2`,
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
 */
export const unvalidateSentencesAfterVotesDeleted = async (
  query: Query,
  sentenceIds: readonly string[]
): Promise<number> => {
  let unvalidated = 0
  for (const chunk of chunks([...new Set(sentenceIds)]))
    unvalidated += (
      await query(
        `UPDATE sentences s SET s.is_validated = 0, s.is_used = 0
         WHERE s.id IN (?) AND ${IN_USE}
           AND NOT EXISTS (
             SELECT 1 FROM clips c WHERE c.original_sentence_id = s.id
           )
           AND ${APPROVALS} < 2`,
        [chunk]
      )
    ).affectedRows
  return unvalidated
}
