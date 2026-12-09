import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { Job } from 'bullmq'

let mockTmp = ''
let mockEnvironment = 'local'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => mockTmp,
  getEnvironment: () => mockEnvironment,
}))
// Every pipeline step succeeds unless a test says otherwise.
const mockOk = (value?: unknown) => jest.fn(() => RTE.right(value))
jest.mock('../core/clips', () => ({
  ...jest.requireActual('../core/clips'),
  runFetchAllClipsForLocale: jest.fn(),
}))
jest.mock('../infrastructure/mp3DurationReporter', () => ({ runMp3DurationReporter: mockOk(0) }))
jest.mock('../core/problemClips', () => ({
  ...jest.requireActual('../core/problemClips'),
  runFilterProblemClips: mockOk(0),
  runUploadProblemClips: mockOk(),
  runPushProblemClips: mockOk(),
}))
jest.mock('../core/ruleOfFive', () => ({ runRuleOfFive: mockOk() }))
jest.mock('../infrastructure/corporaCreator', () => ({ runCorporaCreator: mockOk() }))
jest.mock('../core/reportedSentences', () => ({ runReportedSentences: mockOk() }))
jest.mock('../core/sentences', () => ({ runFetchSentencesForLocale: mockOk() }))
jest.mock('../core/locales', () => ({
  fetchLocaleMetadata: jest.fn(() =>
    TE.right({ accentPredefinedNames: [], accentCodeMap: {}, variantCodeMap: {} }),
  ),
}))
jest.mock('../core/localeData', () => ({ runScanLocaleData: mockOk(undefined) }))
jest.mock('../core/datasheets', () => ({ runGenerateDatasheet: RTE.right(undefined) }))
jest.mock('../core/compress', () => ({
  ...jest.requireActual('../core/compress'),
  runCompress: mockOk({ streamed: true, uploadPath: 'cv-corpus-test/cv-corpus-test-rw.tar.gz' }),
}))
jest.mock('../core/metadata', () => ({ runCompressAndUploadMetadata: mockOk() }))
jest.mock('../core/stats', () => ({ runStats: mockOk({ locales: {} }) }))
jest.mock('../core/cleanUp', () => ({
  runCleanUp: mockOk(),
  cleanUp: jest.fn(() => async () => ({ _tag: 'Right', right: undefined })),
}))
jest.mock('../core/releaseLogger', () => ({
  ...jest.requireActual('../core/releaseLogger'),
  flushReleaseLogs: jest.fn(async () => undefined),
}))

import { processLocale } from './processor'
import { runFetchAllClipsForLocale } from '../core/clips'
import { flushReleaseLogs } from '../core/releaseLogger'
import { cleanUp } from '../core/cleanUp'
import { doesFileExistInBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import { ProcessLocaleJob } from '../types'

const job = {
  data: {
    type: 'delta',
    from: '2026-06-12 00:00:00',
    until: '2026-09-11 00:00:00',
    releaseName: 'cv-corpus-test',
    languages: ['rw'],
    locale: 'rw',
  } satisfies ProcessLocaleJob,
} as unknown as Job<ProcessLocaleJob>

describe('processLocale: one row for every build that ends', () => {
  beforeEach(() => {
    mockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'processor-outcome-'))
    mockEnvironment = 'local'
    ;(cleanUp as jest.Mock).mockClear()
    Object.assign(redisClient, {
      hsetnx: jest.fn(async () => 1),
      hdel: jest.fn(async () => 1),
      sadd: jest.fn(async () => 1),
      expire: jest.fn(async () => 1),
    })
    ;(doesFileExistInBucket as jest.Mock).mockReturnValue(() => TE.right(false))
    ;(flushReleaseLogs as jest.Mock).mockClear()
    ;(runFetchAllClipsForLocale as jest.Mock).mockReturnValue(RTE.right(undefined))
  })
  afterEach(() => fs.rmSync(mockTmp, { recursive: true, force: true }))

  it('writes one success row when the build succeeds, with no failure clean-up', async () => {
    mockEnvironment = 'prod'

    await processLocale(job)

    expect(flushReleaseLogs).toHaveBeenCalledTimes(1)
    expect(flushReleaseLogs).toHaveBeenCalledWith(expect.objectContaining({ locale: 'rw' }), 'success')
    expect(cleanUp).not.toHaveBeenCalled()
  })

  it('writes one error row with the message when a step throws, then fails the job', async () => {
    ;(runFetchAllClipsForLocale as jest.Mock).mockReturnValue(() => async () => {
      throw new Error('connection lost')
    })

    await expect(processLocale(job)).rejects.toThrow('connection lost')

    expect(flushReleaseLogs).toHaveBeenCalledTimes(1)
    expect(flushReleaseLogs).toHaveBeenCalledWith(expect.objectContaining({ locale: 'rw' }), {
      error: 'Error: connection lost',
    })
    expect(redisClient.hdel).toHaveBeenCalledWith(expect.stringContaining('cv-corpus-test'), 'rw')
  })

  it('writes one error row when marking the build done fails, then fails the job', async () => {
    ;(redisClient.sadd as jest.Mock).mockRejectedValue(new Error('READONLY'))

    await expect(processLocale(job)).rejects.toThrow('READONLY')

    expect(flushReleaseLogs).toHaveBeenCalledTimes(1)
    expect(flushReleaseLogs).toHaveBeenCalledWith(expect.objectContaining({ locale: 'rw' }), {
      error: 'Error: READONLY',
    })
    expect(redisClient.hdel).toHaveBeenCalledWith(expect.stringContaining('cv-corpus-test'), 'rw')
  })

  it('removes a failed build\'s working files before its row, and its entry last', async () => {
    mockEnvironment = 'prod'
    ;(runFetchAllClipsForLocale as jest.Mock).mockReturnValue(() => async () => {
      throw new Error('connection lost')
    })

    await expect(processLocale(job)).rejects.toThrow('connection lost')

    expect(cleanUp).toHaveBeenCalledWith('rw', expect.any(String), expect.stringContaining('rw'), undefined, undefined, undefined)
    const order = (fn: unknown) => (fn as jest.Mock).mock.invocationCallOrder[0]
    expect(order(cleanUp)).toBeLessThan(order(flushReleaseLogs))
    expect(order(flushReleaseLogs)).toBeLessThan(order(redisClient.hdel))
  })

  it('writes one error row and removes its entry when setting the entry\'s expiry fails after the claim', async () => {
    ;(redisClient.expire as jest.Mock).mockRejectedValueOnce(new Error('READONLY'))

    await expect(processLocale(job)).rejects.toThrow('READONLY')

    expect(flushReleaseLogs).toHaveBeenCalledTimes(1)
    expect(flushReleaseLogs).toHaveBeenCalledWith(expect.objectContaining({ locale: 'rw' }), {
      error: 'Error: READONLY',
    })
    expect(redisClient.hdel).toHaveBeenCalledWith(expect.stringContaining('cv-corpus-test'), 'rw')
  })

  it('removes the processing entry even when writing the row fails', async () => {
    ;(flushReleaseLogs as jest.Mock).mockRejectedValueOnce(new Error('Redis is down'))

    await expect(processLocale(job)).rejects.toThrow('Redis is down')

    expect(redisClient.hdel).toHaveBeenCalledWith(expect.stringContaining('cv-corpus-test'), 'rw')
  })
})
