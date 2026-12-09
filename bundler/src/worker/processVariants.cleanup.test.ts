import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

import { either as E, taskEither as TE } from 'fp-ts'
import { Job } from 'bullmq'

let mockTmp = ''
let mockEnvironment = 'prod'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => mockTmp,
  getEnvironment: () => mockEnvironment,
}))
jest.mock('../infrastructure/tar', () => ({
  ...jest.requireActual('../infrastructure/tar'),
  extractTar: jest.fn(),
}))
jest.mock('../infrastructure/corporaCreator', () => ({
  ...jest.requireActual('../infrastructure/corporaCreator'),
  corporaCreatorPipeline: jest.fn(),
}))
jest.mock('../core/compress', () => ({
  ...jest.requireActual('../core/compress'),
  compressPipeline: jest.fn(),
}))
jest.mock('../core/metadata', () => ({
  ...jest.requireActual('../core/metadata'),
  metadataPipeline: jest.fn(),
}))
jest.mock('../core/localeData', () => ({
  ...jest.requireActual('../core/localeData'),
  scanLocaleData: jest.fn(),
}))
jest.mock('../core/releaseLogger', () => ({
  ...jest.requireActual('../core/releaseLogger'),
  flushReleaseLogs: jest.fn(async () => undefined),
}))

import { processVariants } from './processVariants'
import { extractTar } from '../infrastructure/tar'
import { corporaCreatorPipeline } from '../infrastructure/corporaCreator'
import { compressPipeline, generateTarFilename } from '../core/compress'
import { metadataPipeline } from '../core/metadata'
import { scanLocaleData } from '../core/localeData'
import { flushReleaseLogs } from '../core/releaseLogger'
import { redisClient } from '../infrastructure/redis'
import {
  doesFileExistInBucket,
  streamDownloadFileFromBucket,
  uploadToBucket,
} from '../infrastructure/storage'
import { ProcessLocaleJob } from '../types'
import { CLIPS_TSV_HEADER as HEADER, makeClipRow } from '../test-helpers/tsv'

const RELEASE = 'cv-corpus-test'
const VARIANT_DIR = () => path.join(mockTmp, `${RELEASE}-variants`, 'cy-southwes')

// The full release tarball as extracted: one Southern Welsh clip of 20 s, which the full
// build's filter flagged LONG and kept
const writeFullRelease = (outDir: string) => {
  const localeDir = path.join(outDir, RELEASE, 'cy')
  fs.mkdirSync(path.join(localeDir, 'clips'), { recursive: true })
  const row = makeClipRow({
    client_id: 'a',
    path: 'common_voice_cy_1.mp3',
    age: '',
    gender: '',
    variant: 'Southern Welsh',
    locale: 'cy',
  })
  fs.writeFileSync(path.join(localeDir, 'validated.tsv'), [HEADER, row].join('\n') + '\n')
  fs.writeFileSync(path.join(localeDir, 'invalidated.tsv'), HEADER + '\n')
  fs.writeFileSync(path.join(localeDir, 'other.tsv'), HEADER + '\n')
  fs.writeFileSync(path.join(localeDir, 'clip_durations.tsv'), 'clip\tduration[ms]\ncommon_voice_cy_1.mp3\t20000\n')
  fs.writeFileSync(path.join(localeDir, 'clips', 'common_voice_cy_1.mp3'), 'mp3')
}

const runVariants = async (variantName = 'Southern Welsh') => {
  const job = {
    data: {
      type: 'variants',
      from: '2000-01-01',
      until: '2026-12-04 00:00:00',
      releaseName: RELEASE,
      languages: [],
      locale: 'cy',
      variants: [{ variantToken: 'southwes', variantName, clipCount: 1 }],
    } satisfies ProcessLocaleJob,
  } as unknown as Job<ProcessLocaleJob>
  await processVariants(job)
}

const outcomesOfVariant = () =>
  (flushReleaseLogs as jest.Mock).mock.calls
    .filter(([env]) => env.locale === 'cy-southwes')
    .map(([, outcome]) => outcome)

describe('processVariants: what a variant leaves behind', () => {
  let uploaded: string[]

  beforeEach(() => {
    mockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'variants-cleanup-'))
    mockEnvironment = 'prod'
    uploaded = []
    ;(flushReleaseLogs as jest.Mock).mockClear()
    ;(redisClient.rpush as jest.Mock).mockClear()
    ;(doesFileExistInBucket as jest.Mock).mockReturnValue((gcsPath: string) =>
      TE.right(!gcsPath.includes('-variants')),
    )
    ;(streamDownloadFileFromBucket as jest.Mock).mockReturnValue(() => Readable.from([]))
    ;(extractTar as jest.Mock).mockImplementation((_file: string, outDir: string) => async () => {
      writeFullRelease(outDir)
      return E.right(undefined)
    })
    ;(uploadToBucket as jest.Mock).mockImplementation(() => (p: string) => () => {
      uploaded.push(p)
      return TE.right(undefined)
    })
    ;(compressPipeline as jest.Mock).mockReturnValue(
      TE.right({ streamed: true, tarballFilepath: '', uploadPath: 'x' }),
    )
    ;(metadataPipeline as jest.Mock).mockReturnValue(TE.right(undefined))
    ;(scanLocaleData as jest.Mock).mockReturnValue(TE.left(new Error('no scan')))
  })
  afterEach(() => fs.rmSync(mockTmp, { recursive: true, force: true }))

  // The full archive's file and report already hold the variant's clips
  it('writes no problem-clip file and pushes no problem-clip rows', async () => {
    ;(corporaCreatorPipeline as jest.Mock).mockReturnValue(TE.right(undefined))

    await runVariants()

    expect(outcomesOfVariant()).toEqual(['success'])
    expect(uploaded.filter(p => p.includes('/logs/problem-clips/'))).toEqual([])
    expect(redisClient.rpush).not.toHaveBeenCalledWith(
      expect.stringContaining('problem-clips'),
      expect.anything(),
    )
    expect(fs.existsSync(VARIANT_DIR())).toBe(false)
  })

  it('removes a skipped variant\'s working directory and records it once as skipped', async () => {
    await runVariants('Northern Welsh')

    expect(outcomesOfVariant()).toEqual(['skipped'])
    expect(fs.existsSync(VARIANT_DIR())).toBe(false)
  })

  it('removes a failed variant\'s working directory and records it once as an error', async () => {
    ;(corporaCreatorPipeline as jest.Mock).mockReturnValue(TE.left(new Error('CorporaCreator exited 1')))

    await runVariants()

    expect(outcomesOfVariant()).toEqual([{ error: 'CorporaCreator failed: Error: CorporaCreator exited 1' }])
    expect(fs.existsSync(VARIANT_DIR())).toBe(false)
  })

  it('keeps a failed variant\'s working directory on a local run', async () => {
    mockEnvironment = 'local'
    ;(corporaCreatorPipeline as jest.Mock).mockReturnValue(TE.left(new Error('CorporaCreator exited 1')))

    await runVariants()

    expect(outcomesOfVariant()).toEqual([{ error: 'CorporaCreator failed: Error: CorporaCreator exited 1' }])
    expect(fs.existsSync(path.join(VARIANT_DIR(), 'clips.tsv'))).toBe(true)
  })

  it('records every variant as an error with the reason when the full tarball cannot be extracted', async () => {
    ;(extractTar as jest.Mock).mockReturnValue(async () => E.left(new Error('bad gzip')))

    await runVariants()

    expect(outcomesOfVariant()).toEqual([{ error: 'Failed to extract tarball: Error: bad gzip' }])
  })

  it('records every variant as an error with the reason when the full tarball is missing', async () => {
    ;(doesFileExistInBucket as jest.Mock).mockReturnValue(() => TE.right(false))

    await runVariants()

    expect(outcomesOfVariant()).toEqual([
      { error: expect.stringMatching(/^Full release tarball not found at .+\. Run -t full first before -t variants\.$/) },
    ])
  })

  it('records every variant as an error with the reason when clips.tsv cannot be rebuilt', async () => {
    ;(extractTar as jest.Mock).mockReturnValue(async () => E.right(undefined))

    await runVariants()

    expect(outcomesOfVariant()).toEqual([{ error: expect.stringMatching(/^Failed to reconstruct clips\.tsv: .+/) }])
  })

  it('records every variant as an error with the reason when the old clips.tsv cannot be removed', async () => {
    ;(extractTar as jest.Mock).mockImplementation((_file: string, outDir: string) => async () => {
      writeFullRelease(outDir)
      fs.mkdirSync(path.join(outDir, RELEASE, 'cy', 'clips.tsv'))
      return E.right(undefined)
    })

    await runVariants()

    expect(outcomesOfVariant()).toEqual([{ error: expect.stringMatching(/^Failed to reconstruct clips\.tsv: .+/) }])
  })

  it('records a variant whose step throws as an error with the reason', async () => {
    ;(corporaCreatorPipeline as jest.Mock).mockImplementation(() => {
      throw new Error('spawn ENOMEM')
    })

    await runVariants()

    expect(outcomesOfVariant()).toEqual([{ error: 'Unexpected error: Error: spawn ENOMEM' }])
    expect(fs.existsSync(VARIANT_DIR())).toBe(false)
  })

  it('removes the partial local tarball of a failed compress', async () => {
    ;(corporaCreatorPipeline as jest.Mock).mockReturnValue(TE.right(undefined))
    const tarball = path.join(mockTmp, `${RELEASE}-variants`, 'tarballs', generateTarFilename('cy-southwes', RELEASE))
    ;(compressPipeline as jest.Mock).mockReturnValue(async () => {
      fs.mkdirSync(path.dirname(tarball), { recursive: true })
      fs.writeFileSync(tarball, 'partial')
      return E.left(new Error('disk full'))
    })

    await runVariants()

    expect(outcomesOfVariant()).toEqual([{ error: 'Compress failed: Error: disk full' }])
    expect(fs.existsSync(path.dirname(tarball))).toBe(true)
    expect(fs.existsSync(tarball)).toBe(false)
  })
})
