import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

import { either as E, taskEither as TE } from 'fp-ts'
import { Job } from 'bullmq'

let mockTmp = ''

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => mockTmp,
}))
jest.mock('../infrastructure/tar', () => ({
  ...jest.requireActual('../infrastructure/tar'),
  extractTar: jest.fn(),
}))
jest.mock('../infrastructure/corporaCreator', () => ({
  ...jest.requireActual('../infrastructure/corporaCreator'),
  corporaCreatorPipeline: jest.fn(),
}))
jest.mock('../core/releaseLogger', () => ({
  ...jest.requireActual('../core/releaseLogger'),
  flushReleaseLogs: jest.fn(async () => undefined),
}))

import { processVariants } from './processVariants'
import { TSV_COLUMNS } from '../core/clips'
import { extractTar } from '../infrastructure/tar'
import { corporaCreatorPipeline } from '../infrastructure/corporaCreator'
import { doesFileExistInBucket, streamDownloadFileFromBucket } from '../infrastructure/storage'
import { flushReleaseLogs } from '../core/releaseLogger'
import * as ruleOfFive from '../core/ruleOfFive'
import { ProcessLocaleJob } from '../types'
import { CLIPS_TSV_HEADER as HEADER, makeClipRow } from '../test-helpers/tsv'

const RELEASE = 'cv-corpus-test'
const AGE = TSV_COLUMNS.indexOf('age')
const GENDER = TSV_COLUMNS.indexOf('gender')

// Nine speakers in the full archive, as the full build shipped it: four Southern Welsh,
// five Northern Welsh
const SPEAKERS = [
  ['a', 'Southern Welsh'],
  ['b', 'Southern Welsh'],
  ['c', 'Southern Welsh'],
  ['d', 'Southern Welsh'],
  ['f', 'Northern Welsh'],
  ['g', 'Northern Welsh'],
  ['h', 'Northern Welsh'],
  ['i', 'Northern Welsh'],
  ['j', 'Northern Welsh'],
]
const clip = (speaker: string) => `common_voice_cy_${speaker}.mp3`

// The full release tarball as extracted: CorporaCreator's three clip files, durations and the mp3s
const writeFullRelease = (outDir: string) => {
  const localeDir = path.join(outDir, RELEASE, 'cy')
  fs.mkdirSync(path.join(localeDir, 'clips'), { recursive: true })
  const rows = SPEAKERS.map(([speaker, variant]) =>
    makeClipRow({ client_id: speaker, path: clip(speaker), age: 'thirties', variant, locale: 'cy' }),
  )
  fs.writeFileSync(path.join(localeDir, 'validated.tsv'), [HEADER, ...rows].join('\n') + '\n')
  fs.writeFileSync(path.join(localeDir, 'invalidated.tsv'), HEADER + '\n')
  fs.writeFileSync(path.join(localeDir, 'other.tsv'), HEADER + '\n')
  fs.writeFileSync(
    path.join(localeDir, 'clip_durations.tsv'),
    ['clip\tduration[ms]', ...SPEAKERS.map(([s]) => `${clip(s)}\t3000`)].join('\n') + '\n',
  )
  for (const [speaker] of SPEAKERS) {
    fs.writeFileSync(path.join(localeDir, 'clips', clip(speaker)), 'mp3')
  }
}

const SOUTH = { variantToken: 'southwes', variantName: 'Southern Welsh', clipCount: 4 }
const NORTH = { variantToken: 'northwes', variantName: 'Northern Welsh', clipCount: 5 }

const runVariants = async (variants: ProcessLocaleJob['variants']) => {
  const job = {
    data: {
      type: 'variants',
      from: '2000-01-01',
      until: '2026-12-04 00:00:00',
      releaseName: RELEASE,
      languages: [],
      locale: 'cy',
      variants,
    } satisfies ProcessLocaleJob,
  } as unknown as Job<ProcessLocaleJob>
  await processVariants(job)
}

const rowsOf = (content: string) =>
  content
    .trimEnd()
    .split('\n')
    .slice(1)
    .map(line => line.split('\t'))

describe('processVariants: the rule of five', () => {
  beforeEach(() => {
    mockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'variants-rule-of-five-'))
    // The full tarball exists; the variant one does not yet
    ;(doesFileExistInBucket as jest.Mock).mockReturnValue((gcsPath: string) =>
      TE.right(!gcsPath.includes('-variants')),
    )
    ;(streamDownloadFileFromBucket as jest.Mock).mockReturnValue(() => Readable.from([]))
    ;(extractTar as jest.Mock).mockImplementation((_file: string, outDir: string) => async () => {
      writeFullRelease(outDir)
      return E.right(undefined)
    })
  })
  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(mockTmp, { recursive: true, force: true })
  })

  it("counts each variant archive's own speakers", async () => {
    const variantSeen: Record<string, string> = {}
    ;(corporaCreatorPipeline as jest.Mock).mockImplementation(
      (compoundLocale: string, releaseDirPath: string) => async () => {
        variantSeen[compoundLocale] = fs.readFileSync(
          path.join(releaseDirPath, compoundLocale, 'clips.tsv'),
          'utf-8',
        )
        return E.left(new Error('stop after CorporaCreator'))
      },
    )

    await runVariants([SOUTH, NORTH])

    const south = rowsOf(variantSeen['cy-southwes'])
    expect(south.map(cols => cols[0])).toEqual(['a', 'b', 'c', 'd'])
    expect(south.every(cols => cols[AGE] === '' && cols[GENDER] === '')).toBe(true)

    const north = rowsOf(variantSeen['cy-northwes'])
    expect(north.map(cols => cols[0])).toEqual(['f', 'g', 'h', 'i', 'j'])
    expect(north.every(cols => cols[AGE] === 'thirties' && cols[GENDER] === 'male_masculine')).toBe(true)
  })

  it('skips a variant whose rule of five fails, and records the error', async () => {
    ;(corporaCreatorPipeline as jest.Mock).mockReset()
    ;(corporaCreatorPipeline as jest.Mock).mockReturnValue(TE.left(new Error('stop after CorporaCreator')))
    ;(flushReleaseLogs as jest.Mock).mockClear()
    jest.spyOn(ruleOfFive, 'runRuleOfFive').mockReturnValue(() => TE.left(new Error('disk full')))

    await runVariants([SOUTH])

    expect(corporaCreatorPipeline).not.toHaveBeenCalled()
    expect(flushReleaseLogs).toHaveBeenCalledWith(
      expect.objectContaining({ locale: 'cy-southwes' }),
      { error: 'Rule of five failed: Error: disk full' },
    )
  })
})
