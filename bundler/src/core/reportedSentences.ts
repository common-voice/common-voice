import * as fs from 'node:fs'
import * as path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { streamingQuery } from '../infrastructure/database'
import { getQueriesDir } from '../config'
import { Transform } from 'node:stream'
import {
  AppEnv,
  REPORTED_SENTENCES_COLUMNS,
  ReportedSentencesRow,
} from '../types'
import { pipe } from 'fp-ts/lib/function'
import { logger } from '../infrastructure/logger'

const printLn = (text: string) => text + '\n'

const reportedSentencesRowToTsvEntry = (row: ReportedSentencesRow): string =>
  printLn(REPORTED_SENTENCES_COLUMNS.map(key => row[key]).join('\t'))

const transformSentences = () =>
  new Transform({
    transform(chunk: ReportedSentencesRow, _encoding, callback) {
      chunk.sentence = chunk.sentence.replace(/\s/gi, ' ')
      chunk.reason = chunk.reason.replace(/\s/gi, ' ')
      this.push(reportedSentencesRowToTsvEntry(chunk), 'utf-8')

      callback()
    },
    objectMode: true,
  })

const writeFileStreamToTsv = (locale: string, releaseDirPath: string) => {
  const writeStream = fs.createWriteStream(
    path.join(releaseDirPath, locale, 'reported.tsv'),
    {
      encoding: 'utf-8',
    },
  )
  writeStream.write(printLn(REPORTED_SENTENCES_COLUMNS.join('\t')))
  return writeStream
}

const fetchReportedSentencesForLocale =
  (locale: string) =>
  (includeClipsFrom: string) =>
  (includeClipsUntil: string) =>
  (releaseDirPath: string) =>
  (license?: string): TE.TaskEither<Error, void> => {
    logger.info('REPORTED', `[${locale}] Fetching reported sentences`)

    return TE.tryCatch(
      async () => {
        const { conn, stream } = streamingQuery(
          fs.readFileSync(
            path.join(getQueriesDir(), 'getReportedSentencesLocale.sql'),
            { encoding: 'utf-8' },
          ),
          [
            includeClipsFrom,
            includeClipsUntil,
            locale,
            license || null,
            license || null,
            license || null,
          ],
        )

        // pipeline passes on an error from any stream, the query's included
        try {
          await pipeline(
            stream,
            transformSentences(),
            writeFileStreamToTsv(locale, releaseDirPath),
          )
        } catch (err) {
          // After a stream error the connection is not reusable: drop it
          conn.destroy()
          throw err
        }

        await new Promise<void>((resolve, reject) =>
          conn.end(err => (err ? reject(err) : resolve())),
        )
      },
      (reason: unknown) => Error(String(reason)),
    )
  }

export const runReportedSentences = (): RTE.ReaderTaskEither<
  AppEnv,
  Error,
  void
> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ locale, from, until, releaseDirPath, license }) =>
      fetchReportedSentencesForLocale(locale)(from)(until)(releaseDirPath)(
        license,
      ),
    ),
  )
