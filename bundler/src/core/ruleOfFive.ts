import * as fs from 'node:fs'
import * as path from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { pipe } from 'fp-ts/lib/function'
import { readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { logger } from '../infrastructure/logger'
import { AppEnv } from '../types'

const MINIMUM_UNIQUE_SPEAKERS = 5

const readLines = (input: fs.ReadStream) =>
  createInterface({ input, crlfDelay: Infinity })

// The columns the rule empties, and every column it reads, found by header name
const BLANKED_COLUMNS = ['age', 'gender']
const RULE_COLUMNS = ['client_id', ...BLANKED_COLUMNS]

const checkColumns = (header: string[]) => {
  const missing = RULE_COLUMNS.filter(column => !header.includes(column))
  if (missing.length > 0) {
    throw Error(`clips.tsv has no ${missing.join(', ')} column`)
  }
}

// The speakers of a clips.tsv, counted up to the minimum only: past it the rule cannot fire
const countSpeakersUpToMinimum = async (clipsPath: string): Promise<number> => {
  const input = fs.createReadStream(clipsPath, { encoding: 'utf-8' })
  const speakers = new Set<string>()
  let clientIdIdx: number | undefined
  try {
    for await (const line of readLines(input)) {
      if (clientIdIdx === undefined) {
        const header = line.split('\t')
        checkColumns(header)
        clientIdIdx = header.indexOf('client_id')
        continue
      }
      if (!line.trim()) continue
      speakers.add(line.split('\t')[clientIdIdx])
      if (speakers.size >= MINIMUM_UNIQUE_SPEAKERS) break
    }
  } finally {
    input.destroy()
  }
  return speakers.size
}

const emptyAgeAndGender = async (clipsPath: string): Promise<void> => {
  const tmpPath = clipsPath + '.tmp'
  await pipeline(
    readLines(fs.createReadStream(clipsPath, { encoding: 'utf-8' })),
    async function* (lines: AsyncIterable<string>) {
      let blankIdx: number[] = []
      let isHeader = true
      for await (const line of lines) {
        const cols = line.split('\t')
        if (isHeader) {
          blankIdx = BLANKED_COLUMNS.map(column => cols.indexOf(column))
          isHeader = false
        } else if (line.trim()) {
          for (const i of blankIdx) cols[i] = ''
        }
        yield cols.join('\t') + '\n'
      }
    },
    fs.createWriteStream(tmpPath, { encoding: 'utf-8' }),
  )
  await fs.promises.rename(tmpPath, clipsPath)
}

/**
 * The rule of five: an archive whose own clips.tsv holds fewer than five speakers ships
 * `age` and `gender` empty. Every archive (full, delta, variant) is counted over its whole
 * final file, after the problem-clip filter; a slice inside an archive, such as a variant
 * in the full, is not counted. Resolves true when it emptied them; rejects when the file
 * lacks a column the rule reads.
 */
export const blankDemographicsBelowMinimum = async (
  clipsPath: string,
): Promise<boolean> => {
  if ((await countSpeakersUpToMinimum(clipsPath)) >= MINIMUM_UNIQUE_SPEAKERS) {
    return false
  }
  await emptyAgeAndGender(clipsPath)
  return true
}

/** Release step: applies the rule of five to the archive's `<locale>/clips.tsv`. */
export const runRuleOfFive = (): RTE.ReaderTaskEither<AppEnv, Error, void> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ locale, releaseDirPath }) =>
      TE.tryCatch(
        async () => {
          const clipsPath = path.join(releaseDirPath, locale, 'clips.tsv')
          if (await blankDemographicsBelowMinimum(clipsPath)) {
            logger.info(
              'RULE-OF-FIVE',
              `[${locale}] Fewer than ${MINIMUM_UNIQUE_SPEAKERS} speakers: age and gender left empty`,
            )
          }
        },
        err => Error(String(err)),
      ),
    ),
  )
