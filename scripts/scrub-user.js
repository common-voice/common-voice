require('dotenv').config()
const mysql = require('mysql2')
const { promisify } = require('util')

// Deletes the account of each email given, and its clips when asked. Both
// questions are answered before anything is deleted; then one transaction
// deletes the account, its votes and sentence votes (by cascade), its dataset
// download records and, when asked, its clips, and recomputes what they
// leave, so a failure deletes nothing of that account.
//
// A clip the account voted on whose state its votes gave gets the state its
// remaining votes give, undecided when none is left, with the rule the
// server's migration uses. A clip marked invalid for a broken file keeps its
// state, unless its votes also give that state: then it is recomputed like any
// clip, and the size check bucket.ts makes before serving a clip marks it
// again. A sentence it voted on that had 2 or more approvals, is validated and
// in use, has no taxonomy entry and no clip goes back to unvalidated when
// fewer than 2 approvals are left; a sentence out of use keeps its state.
// Deleting the account's own clips clears the flag of a sentence left with no
// validated clip. Download records with the email go whether or not an
// account has it, after a confirmation. The helpers come from the server
// build (server/js), loaded before the first email.
const HELPERS = '../server/js/lib/model/db/migration-helpers'
const HELPER_NAMES = [
  'approvedSentencesInUse',
  'clearValidClipFlags',
  'recomputeAfterVotesDeleted',
  'runInTransaction',
  'unvalidateSentencesAfterVotesDeleted',
]

// The helpers, or an error that says to build the server.
const loadHelpers = () => {
  let loaded
  try {
    loaded = {
      ...require(`${HELPERS}/clips`),
      ...require(`${HELPERS}/sentences`),
      ...require(`${HELPERS}/common/transaction`),
    }
  } catch (e) {
    if (
      e.code === 'MODULE_NOT_FOUND' &&
      e.message.split('\n')[0].includes(HELPERS)
    )
      throw new Error(
        'Build the server first (yarn build): scrub-user.js recomputes clip states with server/js.'
      )
    throw e
  }
  const missing = HELPER_NAMES.filter(
    name => typeof loaded[name] !== 'function'
  )
  if (missing.length)
    throw new Error(
      `The server build lacks ${missing.join(
        ', '
      )}: build the server first (yarn build).`
    )
  return loaded
}

const dbConfig = {
  host: process.env.CV_MYSQLHOST || 'localhost',
  user: process.env.CV_MYSQLUSER || 'voicecommons',
  password: process.env.CV_MYSQLPASS || 'voicecommons',
  database: process.env.CV_MYSQLDBNAME || 'voiceweb',
  // DATETIME values are UTC.
  timezone: 'Z',
}

const deletionSummary = {
  emails: [],
  s3Ids: [],
  datasetIds: [],
}

const readline = require('readline').createInterface({
  input: process.stdin,
  output: process.stdout,
})

const promptAsync = question => {
  return new Promise(resolve => {
    readline.question(question, resolve)
  })
}

// Asks until the answer is Y or N; true for Y.
const confirm = async question => {
  for (;;) {
    const answer = (await promptAsync(question)).toLowerCase()
    if (answer === 'y' || answer === 'n') return answer === 'y'
  }
}

// A date, or a date and time, read as UTC when it names no zone. Invalid Date
// when it is not one.
const parseUtcDate = dateStr =>
  new Date(
    /(Z|[+-]\d\d:?\d\d)$/i.test(dateStr) || !/\d[T ]\d/.test(dateStr)
      ? dateStr
      : `${dateStr}Z`
  )

const parseResults = (results, email) => {
  const datasetDate = parseUtcDate(process.env.LAST_DATASET_DATE)
  const lastDatasetDate = isNaN(datasetDate.getTime())
    ? new Date()
    : datasetDate

  // The earliest clip of any of the account's client ids; a client id with no
  // clip has none.
  const firstClip = results
    .map(each => each.first_clip)
    .filter(Boolean)
    .reduce((min, date) => (min === null || date < min ? date : min), null)

  return {
    email,
    length: results.length,
    ids: results.map(each => each.client_id),
    clipTotal: results.reduce((acc, curr) => acc + curr.clip_count, 0),
    firstClip,
    inPastDataset: firstClip !== null && lastDatasetDate >= firstClip,
  }
}

const processIteration = isLast => {
  console.log(`=======================================`)

  if (isLast) {
    printSummary()
    readline.close()
    process.exit(0)
  }
}

// Stops the script after an error: what was deleted before it, then exit 1.
const stopOnError = error => {
  console.error(error)
  printSummary()
  readline.close()
  process.exit(1)
}

const printSummary = () => {
  console.log('Deletion summary: \n')
  if (deletionSummary.emails.length)
    console.log(
      `Removed user information related to ${deletionSummary.emails.join(', ')}`
    )

  if (deletionSummary.s3Ids.length)
    console.log(
      `Please manually remove the following folders from S3: ${deletionSummary.s3Ids.join(
        ', '
      )}.`
    )

  if (deletionSummary.datasetIds.length)
    console.log(
      `The following client_ids were included in a past dataset: ${deletionSummary.datasetIds.join(
        ', '
      )}.`
    )
}

const printUserStats = stats => {
  console.log(`
Email: ${stats.email}
Associated client_ids: ${stats.length}
Total clips contributed: ${stats.clipTotal}
Votes on clips: ${stats.clipVotes}
Votes on sentences: ${stats.sentenceVotes}
First contribution: ${stats.firstClip ? stats.firstClip.toISOString() : 'none'}
  `)
}

// Deletes the dataset download records with the email, and returns how many
// it deleted.
const deleteDownloads = async (connectAsync, email) =>
  (await connectAsync('DELETE FROM downloaders WHERE email = ?', [email]))
    .affectedRows

const sameIds = (a, b) => [...a].sort().join() === [...b].sort().join()

// One transaction: the account goes with its votes, sentence votes and
// dataset download records, its clips when deleteClips, and the clips and
// sentences they leave are recomputed. A deadlock beside live voting, a
// second scrub or the hourly sentence-validation job runs it again, whole
// (runInTransaction); when InnoDB rolls back the job instead, the job logs it
// and validates those sentences on its next run.
const deleteUserRecords = async (
  helpers,
  connectAsync,
  userStats,
  deleteClips,
  isLast
) => {
  const result = await helpers.runInTransaction(
    connectAsync,
    async () => {
      // Locking reads: the account and its votes as they are now, not as a
      // snapshot, held until the transaction ends, so none changes unseen; the
      // helpers' reads are locking ones too. The account must be the one
      // shown: its client ids, and its clip count, a plain read that sees the
      // clips as they are once the account is locked.
      const ids = (
        await connectAsync(
          'SELECT client_id FROM user_clients WHERE email = ? FOR UPDATE',
          [userStats.email]
        )
      ).map(r => r.client_id)
      const [{ clipCount }] = await connectAsync(
        'SELECT COUNT(*) AS clipCount FROM clips WHERE client_id IN (?)',
        [ids.length ? ids : ['']]
      )
      if (
        !sameIds(ids, userStats.ids) ||
        Number(clipCount) !== userStats.clipTotal
      )
        throw new Error(
          `The account of ${userStats.email} changed after it was shown (its client_ids or its clips): nothing was deleted for it or the emails after it. Run the script again from this email.`
        )

      const votedClipIds = (
        await connectAsync(
          'SELECT DISTINCT clip_id FROM votes WHERE client_id IN (?) FOR UPDATE',
          [ids]
        )
      ).map(r => r.clip_id)
      const votedSentenceIds = (
        await connectAsync(
          'SELECT DISTINCT sentence_id FROM sentence_votes WHERE client_id IN (?) FOR UPDATE',
          [ids]
        )
      ).map(r => r.sentence_id)
      // Reads, before the votes go: the sentences of these that are
      // validated, in use, have no taxonomy entry and have 2 or more
      // approving votes.
      const approvedSentenceIds = votedSentenceIds.length
        ? await helpers.approvedSentencesInUse(connectAsync, votedSentenceIds)
        : []

      let downloads = 0
      const deleteAccount = async () => {
        await connectAsync('DELETE FROM user_clients WHERE client_id IN (?)', [
          ids,
        ])
        downloads = await deleteDownloads(connectAsync, userStats.email)
      }

      // Writes: reads which of these clips hold the state their votes give,
      // deletes the account, then sets clips.is_valid and validated_at on
      // those whose remaining votes give another state (undecided when none
      // is left), and clears sentences.has_valid_clip where no validated clip
      // is left. Returns how many rows it changed.
      let counts = { clips: 0, sentences: 0 }
      if (votedClipIds.length)
        counts = await helpers.recomputeAfterVotesDeleted(
          connectAsync,
          votedClipIds,
          deleteAccount
        )
      else await deleteAccount()

      let deletedClips = 0
      let clearedByClips = 0
      if (deleteClips) {
        // A locking read, just before the delete: the account's validated
        // clips as they are now, so no vote validates one of them unseen.
        const clipSentenceIds = (
          await connectAsync(
            'SELECT DISTINCT original_sentence_id FROM clips WHERE client_id IN (?) AND is_valid = 1 FOR UPDATE',
            [ids]
          )
        ).map(r => r.original_sentence_id)
        // A clip's taxonomy entries block its delete (no cascade): they go
        // first.
        await connectAsync(
          'DELETE te FROM taxonomy_entries te JOIN clips c ON te.clip_id = c.id WHERE c.client_id IN (?)',
          [ids]
        )
        deletedClips = (
          await connectAsync('DELETE FROM clips WHERE client_id IN (?)', [ids])
        ).affectedRows
        // Writes: clears sentences.has_valid_clip of these sentences where no
        // validated clip is left. Returns how many it cleared.
        clearedByClips = clipSentenceIds.length
          ? await helpers.clearValidClipFlags(connectAsync, clipSentenceIds)
          : 0
      }

      // Writes: sets sentences.is_validated and is_used back to 0 on the
      // sentences read above that are still validated and in use, have no
      // taxonomy entry, no clip and fewer than 2 approvals left. Returns how
      // many it set back.
      const unvalidated = approvedSentenceIds.length
        ? await helpers.unvalidateSentencesAfterVotesDeleted(
            connectAsync,
            approvedSentenceIds
          )
        : 0

      return {
        votedClips: votedClipIds.length,
        votedSentences: votedSentenceIds.length,
        counts,
        deletedClips,
        clearedByClips,
        unvalidated,
        downloads,
      }
    },
    { log: line => console.log(line) }
  )

  console.log(
    `Votes on ${result.votedClips} clips and ${result.votedSentences} sentences were deleted: ${result.counts.clips} clips changed state, ${result.counts.sentences} sentences lost their validated clip, ${result.unvalidated} sentences went back to unvalidated. ${result.downloads} dataset download records were deleted.\n`
  )
  deletionSummary.emails.push(userStats.email)

  if (result.deletedClips) {
    console.log(
      `Records for ${result.deletedClips} clips were deleted: ${result.clearedByClips} sentences lost their validated clip.\n`
    )
    deletionSummary.s3Ids.push(...userStats.ids)
    if (userStats.inPastDataset)
      deletionSummary.datasetIds.push(...userStats.ids)
  }

  processIteration(isLast)
}

const deleteUser = async (helpers, connectAsync, email, isLast) => {
  const results = await connectAsync(
    `
      SELECT email, u.client_id, COUNT(c.id) clip_count, MIN(c.created_at) first_clip
      FROM user_clients u
      LEFT JOIN clips c ON u.client_id = c.client_id
      WHERE email = ?
      GROUP BY u.client_id
      ORDER BY first_clip ASC;
    `,
    [email]
  )

  const userStats = parseResults(results, email)

  if (userStats.length) {
    const [{ clipVotes, sentenceVotes }] = await connectAsync(
      `SELECT
        (SELECT COUNT(*) FROM votes WHERE client_id IN (?)) AS clipVotes,
        (SELECT COUNT(*) FROM sentence_votes WHERE client_id IN (?)) AS sentenceVotes`,
      [userStats.ids, userStats.ids]
    )
    printUserStats({ ...userStats, clipVotes, sentenceVotes })

    if (
      !(await confirm(
        `Are you sure you want to delete all data associated with ${email}? \nThis CANNOT be reversed [Y/N] `
      ))
    )
      return processIteration(isLast)
    const deleteClips =
      userStats.clipTotal > 0 &&
      (await confirm(
        `\nWould you also like to delete the ${userStats.clipTotal} associated clips? \nThis CANNOT be reversed [Y/N] `
      ))
    await deleteUserRecords(
      helpers,
      connectAsync,
      userStats,
      deleteClips,
      isLast
    )
  } else {
    const [{ downloads }] = await connectAsync(
      'SELECT COUNT(*) AS downloads FROM downloaders WHERE email = ?',
      [email]
    )
    if (!downloads) {
      console.log(
        `There are no user accounts or dataset download records associated with the email address ${email}.`
      )
      processIteration(isLast)
      return
    }
    if (
      await confirm(
        `There are no user accounts associated with the email address ${email}, but ${downloads} dataset download records. Delete them? \nThis CANNOT be reversed [Y/N] `
      )
    ) {
      const deleted = await deleteDownloads(connectAsync, email)
      deletionSummary.emails.push(email)
      console.log(`${deleted} dataset download records were deleted.`)
    }
    processIteration(isLast)
  }
}

try {
  if (process.argv.length < 3)
    throw new Error('Please enter at least one email address')

  const helpers = loadHelpers()
  const emails = process.argv.slice(2)
  const pool = mysql.createPool(dbConfig)

  pool.getConnection(async (err, connection) => {
    if (err) return stopOnError(err)
    const connectAsync = promisify(connection.query).bind(connection)

    try {
      for (const [index, email] of emails.entries()) {
        await deleteUser(
          helpers,
          connectAsync,
          email,
          index + 1 === emails.length
        )
      }
    } catch (error) {
      stopOnError(error)
    }
  })
} catch (e) {
  console.error(e.message)
  process.exit(1)
}
