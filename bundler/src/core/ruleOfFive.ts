import * as fs from 'node:fs'
import * as path from 'node:path'
import { createInterface } from 'node:readline'
import { pipe } from 'fp-ts/lib/function'
import { readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { AppEnv } from '../types'
import { rewriteLines } from '../infrastructure/filesystem'
import { logger } from '../infrastructure/logger'
import { TSV_COLUMNS } from './clips'

/** The fewest distinct speakers an archive may have and keep its age and gender columns. */
export const MINIMUM_UNIQUE_SPEAKERS = 5

const CLIENT_ID_COL_IDX = TSV_COLUMNS.indexOf('client_id')
const AGE_COL_IDX = TSV_COLUMNS.indexOf('age')
const GENDER_COL_IDX = TSV_COLUMNS.indexOf('gender')

/**
 * Blanks the age and gender columns of a clips.tsv when its clips come from
 * fewer than `minimumSpeakers` distinct speakers. The rule counts one archive
 * whole, never a slice of it: the full or delta archive counts every speaker
 * in its own clips.tsv, and a variant counts only in its own variant archive,
 * so a variant spoken by fewer than five people keeps age and gender in the
 * full archive of a language with five or more speakers. The count stops, and
 * the file is closed, at `minimumSpeakers`: the answer cannot change after it.
 * The file is rewritten to a temporary file and renamed over it. Returns true
 * when the columns were blanked.
 */
export const blankDemographicsBelowMinimum = async (
  clipsTsv: string,
  minimumSpeakers: number,
): Promise<boolean> => {
  const speakers = new Set<string>()
  const input = fs.createReadStream(clipsTsv, { encoding: 'utf-8' })
  let isHeader = true
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (isHeader) {
        isHeader = false
        continue
      }
      if (!line.trim()) continue
      speakers.add(line.split('\t')[CLIENT_ID_COL_IDX])
      if (speakers.size >= minimumSpeakers) return false
    }
  } finally {
    // Leaving the loop closes the line reader, not the file.
    input.destroy()
  }

  await rewriteLines(clipsTsv, (line, index) => {
    if (index === 0 || !line.trim()) return line
    const cols = line.split('\t')
    cols[AGE_COL_IDX] = ''
    cols[GENDER_COL_IDX] = ''
    return cols.join('\t')
  })
  return true
}

/**
 * Pipeline step: applies the rule of five to the locale's clips.tsv once the
 * problem-clip filter has removed the clips that do not ship, before
 * CorporaCreator splits it. Every file built from clips.tsv after this step
 * (the CorporaCreator buckets, the datasheet, the stats) carries the blank.
 */
export const runRuleOfFive = (): RTE.ReaderTaskEither<AppEnv, Error, void> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ locale, releaseDirPath }) =>
      TE.tryCatch(
        async () => {
          const clipsTsv = path.join(releaseDirPath, locale, 'clips.tsv')
          if (
            await blankDemographicsBelowMinimum(
              clipsTsv,
              MINIMUM_UNIQUE_SPEAKERS,
            )
          ) {
            logger.info(
              'RULE-OF-FIVE',
              `[${locale}] Fewer than ${MINIMUM_UNIQUE_SPEAKERS} speakers: age and gender blanked`,
            )
          }
        },
        err => Error(String(err)),
      ),
    ),
  )
