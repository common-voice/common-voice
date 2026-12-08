require('dotenv').config()
const mysql = require('mysql2')
const { promisify } = require('util')

// Deleting an account deletes its votes and sentence votes by cascade. A clip
// it voted on whose state its votes gave gets the state its remaining votes
// give, undecided when none is left, with the rule the server's migration
// uses; a clip marked invalid for a broken file keeps its state. A sentence it
// voted on that had 2 or more approvals, is validated and in use, has no
// taxonomy entry and no clip goes back to unvalidated when fewer than 2
// approvals are left; a sentence out of use keeps its state. Deleting the
// account's own clips clears the flag of a sentence left with no validated
// clip, and checks those sentences again. Download records with the email go
// whether or not an account has it, after a confirmation. The helpers come
// from the server build (server/js), loaded before an account with votes or
// clips is deleted; an account with neither does not need them.
const HELPERS = '../server/js/lib/model/db/migration-helpers'
const HELPER_NAMES = [
  'approvedSentencesInUse',
  'clearValidClipFlags',
  'recomputeAfterVotesDeleted',
  'runInTransaction',
  'unvalidateSentencesAfterVotesDeleted',
]
let helpers
const loadHelpers = () => {
  if (helpers) return helpers
  try {
    helpers = {
      ...require(`${HELPERS}/clips`),
      ...require(`${HELPERS}/sentences`),
      ...require(`${HELPERS}/common/transaction`),
    }
    const missing = HELPER_NAMES.filter(
      name => typeof helpers[name] !== 'function'
    )
    if (missing.length) {
      console.error(
        `The server build lacks ${missing.join(
          ', '
        )}: build the server first (yarn build).`
      )
      process.exit(1)
    }
  } catch (e) {
    if (
      e.code === 'MODULE_NOT_FOUND' &&
      e.message.split('\n')[0].includes(HELPERS)
    )
      console.error(
        'Build the server first (yarn build): scrub-user.js recomputes clip states with server/js.'
      )
    else console.error(e)
    process.exit(1)
  }
  return helpers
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

const readlineLoop = async (prompt, options) => {
  const answer = await promptAsync(prompt)
  const callback = options[answer.toLowerCase()]

  if (callback) await callback()
  else await readlineLoop(prompt, options)
}

const processIteration = isLast => {
  console.log(`=======================================`)

  if (isLast) {
    printSummary()
    readline.close()
    process.exit(1)
  }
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
First contribution: ${stats.firstClip ? stats.firstClip.toISOString() : 'none'}
  `)
}

// Runs work in one transaction, and returns what it returns. With the helpers
// loaded (an account with votes or clips), a transaction that InnoDB rolls
// back as a deadlock victim, beside live voting or a second scrub, runs again,
// whole (runInTransaction); without them, it runs once.
const inTransaction = async (connectAsync, work) => {
  if (helpers)
    return helpers.runInTransaction(connectAsync, work, {
      log: line => console.log(line),
    })
  await connectAsync('START TRANSACTION')
  try {
    const result = await work()
    await connectAsync('COMMIT')
    return result
  } catch (error) {
    await connectAsync('ROLLBACK')
    throw error
  }
}

// approvedSentenceIds: the sentences approvedSentencesInUse returned before
// the account's votes were deleted.
const deleteClipRecords = async (
  connectAsync,
  userStats,
  approvedSentenceIds,
  isLast
) => {
  // One transaction: the clips go, a sentence one of them was the last
  // validated clip of loses its flag, and a sentence of approvedSentenceIds
  // that is left with no clip is checked again.
  const { results, sentences, unvalidated } = await inTransaction(
    connectAsync,
    async () => {
      // A locking read: the clips as they are now, not as a snapshot, held
      // until the delete, so no vote validates one of them unseen.
      const sentenceIds = (
        await connectAsync(
          'SELECT DISTINCT original_sentence_id FROM clips WHERE client_id IN (?) AND is_valid = 1 FOR UPDATE',
          [userStats.ids]
        )
      ).map(r => r.original_sentence_id)

      // A clip's taxonomy entries block its delete (no cascade): they go first.
      await connectAsync(
        'DELETE te FROM taxonomy_entries te JOIN clips c ON te.clip_id = c.id WHERE c.client_id IN (?)',
        [userStats.ids]
      )
      const results = await connectAsync(
        'DELETE FROM clips WHERE client_id IN (?)',
        [userStats.ids]
      )

      // Writes: clears sentences.has_valid_clip of these sentences where no
      // validated clip is left. Returns how many it cleared.
      const sentences = sentenceIds.length
        ? await loadHelpers().clearValidClipFlags(connectAsync, sentenceIds)
        : 0

      // Writes: sets sentences.is_validated and is_used back to 0 on these
      // sentences that are still validated and in use, have no taxonomy entry,
      // no clip and fewer than 2 approvals left. Returns how many it set back.
      const unvalidated = approvedSentenceIds.length
        ? await loadHelpers().unvalidateSentencesAfterVotesDeleted(
            connectAsync,
            approvedSentenceIds
          )
        : 0
      return { results, sentences, unvalidated }
    }
  )

  if (results.affectedRows) {
    deletionSummary.s3Ids.push(...userStats.ids)

    if (userStats.inPastDataset)
      deletionSummary.datasetIds.push(...userStats.ids)

    console.log(
      `Records for ${results.affectedRows} clips were deleted: ${sentences} sentences lost their validated clip, ${unvalidated} sentences went back to unvalidated.\n`
    )
  }

  processIteration(isLast)
}

// Deletes the dataset download records with the email (escaped), and returns
// how many it deleted.
const deleteDownloads = async (connectAsync, email) =>
  (await connectAsync(`DELETE FROM downloaders WHERE email = ${email}`))
    .affectedRows

const deleteUserRecords = async (connectAsync, userStats, isLast) => {
  // An account with votes or clips needs the helpers: they load before
  // anything is deleted, so a missing server build stops the script here.
  const hasVotes =
    userStats.ids.length > 0 &&
    (
      await connectAsync(
        '(SELECT 1 FROM votes WHERE client_id IN (?) LIMIT 1) UNION ALL (SELECT 1 FROM sentence_votes WHERE client_id IN (?) LIMIT 1)',
        [userStats.ids, userStats.ids]
      )
    ).length > 0
  if (hasVotes || userStats.clipTotal) loadHelpers()

  // One transaction: the account goes with its votes, sentence votes and
  // dataset download records, and the clips and sentences it voted on are
  // recomputed.
  const {
    votedClipIds,
    votedSentenceIds,
    approvedSentenceIds,
    counts,
    unvalidated,
    downloads,
  } = await inTransaction(connectAsync, async () => {
    // Locking reads: the account's votes as they are now, not as a snapshot,
    // held until the account and its votes go, so none is cast unseen. Every
    // read of this transaction is a locking one, as are the helpers'.
    const votedClipIds = userStats.ids.length
      ? (
          await connectAsync(
            'SELECT DISTINCT clip_id FROM votes WHERE client_id IN (?) FOR UPDATE',
            [userStats.ids]
          )
        ).map(r => r.clip_id)
      : []
    const votedSentenceIds = userStats.ids.length
      ? (
          await connectAsync(
            'SELECT DISTINCT sentence_id FROM sentence_votes WHERE client_id IN (?) FOR UPDATE',
            [userStats.ids]
          )
        ).map(r => r.sentence_id)
      : []

    // Reads, before the votes go: the sentences of these that are validated,
    // in use, have no taxonomy entry and have 2 or more approving votes.
    const approvedSentenceIds = votedSentenceIds.length
      ? await loadHelpers().approvedSentencesInUse(
          connectAsync,
          votedSentenceIds
        )
      : []

    let downloads = 0
    const deleteAccount = async () => {
      await connectAsync(
        `DELETE FROM user_clients WHERE email = ${userStats.email}`
      )
      downloads = await deleteDownloads(connectAsync, userStats.email)
    }

    // Writes: reads which of these clips hold the state their votes give,
    // deletes the account, then sets clips.is_valid and validated_at on
    // those whose remaining votes give another state (undecided when none
    // is left), and clears sentences.has_valid_clip where no validated clip
    // is left. Returns how many rows it changed.
    let counts = { clips: 0, sentences: 0 }
    if (votedClipIds.length)
      counts = await loadHelpers().recomputeAfterVotesDeleted(
        connectAsync,
        votedClipIds,
        deleteAccount
      )
    else await deleteAccount()

    // Writes: sets sentences.is_validated and is_used back to 0 on the
    // sentences read above that are still validated and in use, have no
    // taxonomy entry, no clip and fewer than 2 approvals left. Returns how
    // many it set back.
    const unvalidated = approvedSentenceIds.length
      ? await loadHelpers().unvalidateSentencesAfterVotesDeleted(
          connectAsync,
          approvedSentenceIds
        )
      : 0
    return {
      votedClipIds,
      votedSentenceIds,
      approvedSentenceIds,
      counts,
      unvalidated,
      downloads,
    }
  })
  console.log(
    `Votes on ${votedClipIds.length} clips and ${votedSentenceIds.length} sentences were deleted: ${counts.clips} clips changed state, ${counts.sentences} sentences lost their validated clip, ${unvalidated} sentences went back to unvalidated. ${downloads} dataset download records were deleted.\n`
  )

  deletionSummary.emails.push(userStats.email)

  if (userStats.clipTotal) {
    await readlineLoop(
      `\nWould you also like to delete the ${userStats.clipTotal} associated clips? \nThis CANNOT be reversed [Y/N] `,
      {
        y: async () =>
          await deleteClipRecords(
            connectAsync,
            userStats,
            approvedSentenceIds,
            isLast
          ),
        n: () => processIteration(isLast),
      }
    )
  } else {
    processIteration(isLast)
  }
}

const deleteUser = async (connectAsync, email, isLast) => {
  const results = await connectAsync(
    `
      SELECT email, u.client_id, COUNT(c.id) clip_count, MIN(c.created_at) first_clip
      FROM user_clients u
      LEFT JOIN clips c ON u.client_id = c.client_id
      WHERE email = ${email}
      GROUP BY u.client_id
      ORDER BY first_clip ASC;
    `
  )

  const userStats = parseResults(results, email)

  if (userStats.length) {
    printUserStats(userStats)

    await readlineLoop(
      `Are you sure you want to delete all data associated with ${email}? \nThis CANNOT be reversed [Y/N] `,
      {
        y: async () => await deleteUserRecords(connectAsync, userStats, isLast),
        n: () => processIteration(isLast),
      }
    )
  } else {
    const [{ downloads }] = await connectAsync(
      `SELECT COUNT(*) AS downloads FROM downloaders WHERE email = ${email}`
    )
    if (!downloads) {
      console.log(
        `There are no user accounts or dataset download records associated with the email address ${email}.`
      )
      processIteration(isLast)
      return
    }
    await readlineLoop(
      `There are no user accounts associated with the email address ${email}, but ${downloads} dataset download records. Delete them? \nThis CANNOT be reversed [Y/N] `,
      {
        y: async () => {
          const deleted = await deleteDownloads(connectAsync, email)
          deletionSummary.emails.push(email)
          console.log(`${deleted} dataset download records were deleted.`)
          processIteration(isLast)
        },
        n: () => processIteration(isLast),
      }
    )
  }
}

try {
  if (process.argv.length < 3)
    throw new Error('Please enter at least one email address')

  const emails = process.argv.slice(2)
  const pool = mysql.createPool(dbConfig)

  pool.getConnection(async (err, connection) => {
    if (err) throw err
    const connectAsync = promisify(connection.query).bind(connection)

    for (const [index, email] of emails.entries()) {
      const clean_email = connection.escape(email)

      await deleteUser(connectAsync, clean_email, index + 1 === emails.length)
    }
  })
} catch (e) {
  console.error(e.message)
  process.exit(0)
}
