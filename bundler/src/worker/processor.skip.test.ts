import { taskEither as TE } from 'fp-ts'
import { Job } from 'bullmq'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')
jest.mock('../core/clips', () => ({
  ...jest.requireActual('../core/clips'),
  runFetchAllClipsForLocale: jest.fn(),
}))
jest.mock('../core/releaseLogger', () => ({
  ...jest.requireActual('../core/releaseLogger'),
  flushReleaseLogs: jest.fn(async () => undefined),
}))

import { processLocale } from './processor'
import { runFetchAllClipsForLocale } from '../core/clips'
import { flushReleaseLogs } from '../core/releaseLogger'
import { doesFileExistInBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import { logger } from '../infrastructure/logger'
import { ProcessLocaleJob } from '../types'
import { PROCESSING_STALE_MS } from '../config'

const job = {
  data: {
    type: 'full',
    from: '2000-01-01',
    until: '2026-06-12 00:00:00',
    releaseName: 'cv-corpus-test',
    languages: ['en'],
    locale: 'en',
  } satisfies ProcessLocaleJob,
} as unknown as Job<ProcessLocaleJob>

// A fresh entry means a live owner, which writes the row: the skip writes none and must
// leave the owner's entry alone, so it never lets a third pod run the language too.
describe('processLocale: a language another pod holds', () => {
  const entryAge = (ms: number) => (redisClient.hget as jest.Mock).mockResolvedValue(String(Date.now() - ms))

  beforeEach(() => {
    Object.assign(redisClient, {
      hsetnx: jest.fn(async () => 0),
      hget: jest.fn(),
      hset: jest.fn(async () => 0),
      hdel: jest.fn(async () => 1),
    })
    entryAge(917_000)
    ;(doesFileExistInBucket as jest.Mock).mockReturnValue(() => TE.right(false))
    ;(flushReleaseLogs as jest.Mock).mockClear()
    ;(runFetchAllClipsForLocale as jest.Mock).mockClear()
  })
  afterEach(() => jest.restoreAllMocks())

  it('warns with the language, the entry age and the rerun, repeats it on stdout, and writes no row', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined)

    await processLocale(job)

    const line = /^\[en\] Already being processed by another pod \(91[78]s ago\), skipping\. If that pod is gone, en has no row in this run: once no job of this release is running, rerun it with -l en$/
    expect(warn).toHaveBeenCalledWith('PROCESSOR', expect.stringMatching(line))
    expect(info).toHaveBeenCalledWith('PROCESSOR', expect.stringMatching(line))
    expect(flushReleaseLogs).not.toHaveBeenCalled()
    expect(runFetchAllClipsForLocale).not.toHaveBeenCalled()
  })

  it('leaves the owner\'s entry as it is', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined)

    await processLocale(job)

    expect(redisClient.hget).toHaveBeenCalled()
    expect(redisClient.hset).not.toHaveBeenCalled()
    expect(redisClient.hdel).not.toHaveBeenCalled()
  })

  it('skips an entry just under the stale limit and leaves it as it is', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    entryAge(PROCESSING_STALE_MS - 1_000)

    await expect(processLocale(job)).resolves.toBeUndefined()

    expect(runFetchAllClipsForLocale).not.toHaveBeenCalled()
    expect(redisClient.hset).not.toHaveBeenCalled()
    expect(redisClient.hdel).not.toHaveBeenCalled()
  })

  it('takes over an entry just past the stale limit and builds the language', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    entryAge(PROCESSING_STALE_MS + 1_000)
    ;(runFetchAllClipsForLocale as jest.Mock).mockReturnValue(() => async () => {
      throw new Error('stop after the takeover')
    })

    await expect(processLocale(job)).rejects.toThrow('stop after the takeover')

    expect(redisClient.hset).toHaveBeenCalledWith(expect.stringContaining('cv-corpus-test'), 'en', expect.any(String))
    expect(runFetchAllClipsForLocale).toHaveBeenCalled()
  })

  it('writes an error row and removes the entry when taking over a stale entry fails', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    entryAge(PROCESSING_STALE_MS + 1_000)
    ;(redisClient.hset as jest.Mock).mockRejectedValueOnce(new Error('READONLY'))

    await expect(processLocale(job)).rejects.toThrow('READONLY')

    expect(flushReleaseLogs).toHaveBeenCalledWith(expect.objectContaining({ locale: 'en' }), {
      error: 'Error: READONLY',
    })
    expect(redisClient.hdel).toHaveBeenCalledWith(expect.stringContaining('cv-corpus-test'), 'en')
    expect(runFetchAllClipsForLocale).not.toHaveBeenCalled()
  })
})
