import * as fs from 'node:fs'
import * as path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'

import { readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { streamingQuery } from '../infrastructure/database'
import { getQueriesDir } from '../config'
import { stringify } from 'csv-stringify'
import {
  AppEnv,
  ValidatedSentence,
  UnvalidatedSentence,
  VALIDATED_SENTENCE_COLUMNS,
  UNVALIDATED_SENTENCE_COLUMNS,
} from '../types'
import { pipe } from 'fp-ts/lib/function'
import { logger } from '../infrastructure/logger'

const logError = (err: unknown) => {
  logger.error('SENTENCES', String(err))
  return Error(String(err))
}

type SentenceRow = ValidatedSentence | UnvalidatedSentence

const replaceWhitespaces = () =>
  new Transform({
    transform(chunk: SentenceRow, _encoding, callback) {
      const updatedRow = {
        ...chunk,
        sentence: chunk.sentence.replace(/\s/gi, ' '),
        source: chunk.source.replace(/\s/gi, ' '),
      }

      callback(null, updatedRow)
    },
    objectMode: true,
  })

const fetchSentences =
  (validated: boolean) =>
  (releaseDirPath: string) =>
  (locale: string, until: string, license?: string) =>
    TE.tryCatch(async () => {
      const queryFile = validated
        ? 'getValidatedSentences.sql'
        : 'getUnvalidatedSentences.sql'

      const filename = validated
        ? 'validated_sentences.tsv'
        : 'unvalidated_sentences.tsv'

      // Sentences up to the cut-off; the unvalidated query also bounds the sentence votes
      const cutoff = validated ? [until] : [until, until]
      const { conn, stream } = streamingQuery(
        fs.readFileSync(path.join(getQueriesDir(), queryFile), {
          encoding: 'utf-8',
        }),
        [...cutoff, locale, license || null, license || null, license || null],
      )

      const writeStream = fs.createWriteStream(
        path.join(releaseDirPath, locale, filename),
      )

      const label = validated ? 'validated' : 'unvalidated'
      logger.info('SENTENCES', `[${locale}] START streaming ${label} sentences`)

      // The columns are named so that a file with no row still has its header line
      try {
        await pipeline(
          stream,
          replaceWhitespaces(),
          stringify({
            header: true,
            delimiter: '\t',
            columns: [
              ...(validated
                ? VALIDATED_SENTENCE_COLUMNS
                : UNVALIDATED_SENTENCE_COLUMNS),
            ],
          }),
          writeStream,
        )
      } catch (err) {
        // After a stream error the connection is not reusable: drop it
        conn.destroy()
        throw err
      }

      logger.info('SENTENCES', `[${locale}] FINISH streaming ${label} sentences. Closing DB connection.`)
      const endConnection = () =>
        new Promise<void>((resolve, reject) => {
          conn.end(err => {
            if (err) reject(err)
            resolve()
          })
        })

      await endConnection()
    }, logError)

export const runFetchSentencesForLocale = (): RTE.ReaderTaskEither<
  AppEnv,
  Error,
  void
> => {
  return pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ locale, until, releaseDirPath, license }) =>
      pipe(
        TE.Do,
        TE.chain(() =>
          fetchSentences(true)(releaseDirPath)(locale, until, license),
        ),
        TE.chain(() =>
          fetchSentences(false)(releaseDirPath)(locale, until, license),
        ),
      ),
    ),
  )
}
