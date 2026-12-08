jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')
jest.mock('../core/ruleOfFive', () => ({ runRuleOfFive: jest.fn() }))
jest.mock('../core/releaseLogger', () => ({
  flushReleaseLogs: jest.fn(async () => undefined),
  hasOutcome: jest.requireActual('../core/releaseLogger').hasOutcome,
}))
// The pipeline steps: each test says what they return.
jest.mock('../core/clips', () => ({ runFetchAllClipsForLocale: jest.fn() }))
jest.mock('../infrastructure/mp3DurationReporter', () => ({ runMp3DurationReporter: jest.fn() }))
jest.mock('../core/problemClips', () => ({
  runFilterProblemClips: jest.fn(),
  runUploadProblemClipLog: jest.fn(),
  runPushProblemClipRows: jest.fn(),
}))
jest.mock('../infrastructure/corporaCreator', () => ({ runCorporaCreator: jest.fn() }))
jest.mock('../core/reportedSentences', () => ({ runReportedSentences: jest.fn() }))
jest.mock('../core/sentences', () => ({ runFetchSentencesForLocale: jest.fn() }))
jest.mock('../core/locales', () => ({ fetchLocaleMetadata: jest.fn() }))
jest.mock('../core/localeData', () => ({ runScanLocaleData: jest.fn() }))
jest.mock('../core/datasheets', () => ({ runGenerateDatasheet: jest.fn() }))
jest.mock('../core/compress', () => ({ ...jest.requireActual('../core/compress'), runCompress: jest.fn() }))
jest.mock('../core/metadata', () => ({ runCompressAndUploadMetadata: jest.fn() }))
jest.mock('../core/stats', () => ({ runStats: jest.fn() }))
jest.mock('../core/upload', () => ({ runUpload: jest.fn() }))
jest.mock('../core/cleanUp', () => ({ cleanUp: jest.fn(), runCleanUp: jest.fn() }))

import { Job } from 'bullmq'
import { either as E, readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { deriveJobEnv, processLocale, recordStallFailure } from './processor'
import { runRuleOfFive } from '../core/ruleOfFive'
import { flushReleaseLogs } from '../core/releaseLogger'
import { runFetchAllClipsForLocale } from '../core/clips'
import { runMp3DurationReporter } from '../infrastructure/mp3DurationReporter'
import { runFilterProblemClips, runPushProblemClipRows, runUploadProblemClipLog } from '../core/problemClips'
import { runCorporaCreator } from '../infrastructure/corporaCreator'
import { runReportedSentences } from '../core/reportedSentences'
import { runFetchSentencesForLocale } from '../core/sentences'
import { fetchLocaleMetadata } from '../core/locales'
import { runScanLocaleData } from '../core/localeData'
import { runGenerateDatasheet } from '../core/datasheets'
import { runCompress } from '../core/compress'
import { runCompressAndUploadMetadata } from '../core/metadata'
import { runStats } from '../core/stats'
import { cleanUp, runCleanUp } from '../core/cleanUp'
import { doesFileExistInBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import { logger } from '../infrastructure/logger'
import { AppEnv, ProcessLocaleJob } from '../types'
import {
  BULLMQ_LOCK_DURATION_MS,
  LOCK_EXTEND_INTERVAL_MS,
  OWNER_POLL_INTERVAL_MS,
  PROCESSING_STALE_MS,
  RELEASE_LOG_KEY_TTL_SEC,
  redisKeys,
} from '../config'

const jobData: ProcessLocaleJob = {
  type: 'delta',
  from: '2025-06-02 00:00:00',
  until: '2025-12-01 23:59:59',
  releaseName: 'cv-corpus-20.0-delta-2025-12-01',
  languages: ['rw'],
  locale: 'rw',
  // Skips the done-set and bucket checks: the job goes straight to the pipeline.
  force: true,
}

const job = { id: 'processLocale|test|rw|unlicensed', data: jobData } as Job<ProcessLocaleJob>
const notForced = { ...job, data: { ...jobData, force: false } } as Job<ProcessLocaleJob>

const PROCESSING = redisKeys.processing(jobData.releaseName)
const LOGGED = redisKeys.logged(jobData.releaseName)
const DONE = redisKeys.done(jobData.releaseName)
const PATH = deriveJobEnv(jobData, '/tmp').uploadPath

const firstStep = runFetchAllClipsForLocale as unknown as jest.Mock
const flush = flushReleaseLogs as jest.Mock
const asMock = (fn: unknown) => fn as jest.Mock

// The Redis hashes the processor reads and writes, kept in memory.
const hashes = new Map<string, Map<string, string>>()
const hash = (key: string): Map<string, string> => {
  const existing = hashes.get(key)
  if (existing) return existing
  const created = new Map<string, string>()
  hashes.set(key, created)
  return created
}

const useHashes = () => {
  hashes.clear()
  asMock(redisClient.hget).mockImplementation(async (key: string, field: string) => hash(key).get(field) ?? null)
  asMock(redisClient.hsetnx).mockImplementation(async (key: string, field: string, value: string) => {
    if (hash(key).has(field)) return 0
    hash(key).set(field, value)
    return 1
  })
  asMock(redisClient.hset).mockImplementation(async (key: string, field: string, value: string) => {
    const created = hash(key).has(field) ? 0 : 1
    hash(key).set(field, value)
    return created
  })
  asMock(redisClient.hdel).mockImplementation(async (key: string, ...fields: string[]) =>
    fields.filter(f => hash(key).delete(f)).length,
  )
  asMock(redisClient.hlen).mockImplementation(async (key: string) => hash(key).size)
  asMock(redisClient.hgetall).mockImplementation(async (key: string) => Object.fromEntries(hash(key)))
}

// Every step of the pipeline succeeds.
const stepsSucceed = () => {
  firstStep.mockReturnValue(RTE.right(undefined))
  asMock(runMp3DurationReporter).mockReturnValue(RTE.right(1_000))
  asMock(runFilterProblemClips).mockReturnValue(RTE.right(3_600_000))
  asMock(runRuleOfFive).mockReturnValue(RTE.right(undefined))
  asMock(runCorporaCreator).mockReturnValue(RTE.right(undefined))
  asMock(runReportedSentences).mockReturnValue(RTE.right(undefined))
  asMock(runFetchSentencesForLocale).mockReturnValue(RTE.right(undefined))
  asMock(fetchLocaleMetadata).mockReturnValue(
    TE.right({ accentPredefinedNames: [], accentCodeMap: {}, variantCodeMap: {} }),
  )
  asMock(runScanLocaleData).mockReturnValue(RTE.right({}))
  asMock(runGenerateDatasheet).mockImplementation(RTE.right(undefined))
  asMock(runCompress).mockReturnValue(
    RTE.right({ tarballFilepath: '', uploadPath: PATH, size: 1, checksum: 'c', streamed: true }),
  )
  asMock(runCompressAndUploadMetadata).mockReturnValue(RTE.right('metadata'))
  asMock(runStats).mockReturnValue(RTE.right({ locales: { rw: { clips: 5 } } }))
  asMock(runCleanUp).mockReturnValue(RTE.right(undefined))
  asMock(runUploadProblemClipLog).mockReturnValue(RTE.right(undefined))
  asMock(runPushProblemClipRows).mockReturnValue(RTE.right(undefined))
}

// Runs the real flushReleaseLogs for one test: it reads and writes the hashes above.
const useRealFlush = () => {
  const actual = jest.requireActual<typeof import('../core/releaseLogger')>('../core/releaseLogger')
  flush.mockImplementation(actual.flushReleaseLogs)
  // A recent flush: no upload of the log snapshot.
  asMock(redisClient.get).mockImplementation(async (key: string) =>
    key.includes('last-flush') ? new Date().toISOString() : null,
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  useHashes()
  flush.mockImplementation(async () => undefined)
  asMock(redisClient.get).mockImplementation(async () => null)
  asMock(redisClient.sismember).mockResolvedValue(0)
  // The run is open: its total exists.
  asMock(redisClient.exists).mockResolvedValue(1)
  asMock(cleanUp).mockReturnValue(TE.right(undefined))
  asMock(doesFileExistInBucket).mockReturnValue(() => TE.right(false))
})

describe('processLocale: a language that fails', () => {
  it('writes an error row and fails the job when a step throws', async () => {
    firstStep.mockReturnValue(() => () => Promise.reject(new Error('connection lost')))

    await expect(processLocale(job)).rejects.toThrow('connection lost')

    expect(flush).toHaveBeenCalledTimes(1)
    const [env, status] = flush.mock.calls[0] as [AppEnv, string]
    expect(status).toBe('error')
    expect(env.errorMessage).toContain('connection lost')
  })

  it('writes an error row and fails the job when a step returns an error', async () => {
    firstStep.mockReturnValue(RTE.left(new Error('query failed')))

    await expect(processLocale(job)).rejects.toThrow('query failed')

    expect(flush).toHaveBeenCalledTimes(1)
    const [env, status] = flush.mock.calls[0] as [AppEnv, string]
    expect(status).toBe('error')
    expect(env.errorMessage).toContain('query failed')
  })

  it('releases the processing entry when a step throws', async () => {
    firstStep.mockReturnValue(() => () => Promise.reject(new Error('connection lost')))

    await expect(processLocale(job)).rejects.toThrow()

    expect(redisClient.hdel).toHaveBeenCalledWith(PROCESSING, 'rw')
    expect(hash(PROCESSING).has('rw')).toBe(false)
  })

  it('never writes the archive when the problem-clip log cannot be uploaded', async () => {
    stepsSucceed()
    asMock(runUploadProblemClipLog).mockReturnValue(RTE.left(new Error('upload failed')))

    await expect(processLocale(job)).rejects.toThrow('upload failed')

    // A rerun skips a language whose archive exists: the log must be out first.
    expect(runCompress).not.toHaveBeenCalled()
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('pushes no problem-clip rows to the release list when the archive fails', async () => {
    stepsSucceed()
    asMock(runCompress).mockReturnValue(RTE.left(new Error('compress failed')))

    await expect(processLocale(job)).rejects.toThrow('compress failed')

    expect(runUploadProblemClipLog).toHaveBeenCalled()
    expect(runPushProblemClipRows).not.toHaveBeenCalled()
  })

  it('uploads the problem-clip log before the archive and pushes its rows after it', async () => {
    stepsSucceed()

    await processLocale(job)

    const order = (fn: unknown) => asMock(fn).mock.invocationCallOrder[0]
    expect(order(runUploadProblemClipLog)).toBeLessThan(order(runCompress))
    expect(order(runPushProblemClipRows)).toBeGreaterThan(order(runCompress))
  })

  it('keeps the success row when only the release-wide rows fail after the archive', async () => {
    stepsSucceed()
    asMock(runPushProblemClipRows).mockReturnValue(RTE.left(new Error('rows failed')))

    await expect(processLocale(notForced).then(() => 'completed')).resolves.toBe('completed')

    expect(flush).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'success')
  })
})

// The rule of five reads the archive's own clips.tsv: after the problem-clip
// filter has removed what does not ship, before CorporaCreator splits it.
describe('processLocale: the rule of five', () => {
  const order = (fn: unknown) => asMock(fn).mock.invocationCallOrder[0]

  it.each(['delta', 'full'] as const)('runs on the %s archive after the problem-clip filter and before CorporaCreator', async type => {
    stepsSucceed()

    await processLocale({ ...job, data: { ...jobData, type } } as Job<ProcessLocaleJob>)

    expect(runRuleOfFive).toHaveBeenCalledTimes(1)
    expect(order(runRuleOfFive)).toBeGreaterThan(order(runFilterProblemClips))
    expect(order(runRuleOfFive)).toBeLessThan(order(runCorporaCreator))
  })

  it('fails the language when the rule cannot rewrite clips.tsv', async () => {
    stepsSucceed()
    asMock(runRuleOfFive).mockReturnValue(RTE.left(new Error('ENOSPC')))

    await expect(processLocale(job)).rejects.toThrow('ENOSPC')

    expect(runCorporaCreator).not.toHaveBeenCalled()
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'error')
  })
})

describe('processLocale: a language that is not forced', () => {
  it('builds a language that is not done yet and writes its success row', async () => {
    stepsSucceed()

    await processLocale(notForced)

    expect(runCompress).toHaveBeenCalled()
    expect(redisClient.sadd).toHaveBeenCalledWith(DONE, 'rw')
    expect(flush).toHaveBeenCalledTimes(1)
    const [env, status] = flush.mock.calls[0] as [AppEnv, string]
    expect(status).toBe('success')
    expect(env.clipCount).toBe(5)
    expect(hash(PROCESSING).has('rw')).toBe(false)
  })

  it('skips a language in the done set with a skipped row and no build', async () => {
    asMock(redisClient.sismember).mockResolvedValue(1)

    await processLocale(notForced)

    expect(firstStep).not.toHaveBeenCalled()
    expect(redisClient.hsetnx).not.toHaveBeenCalled()
    expect(flush).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'skipped')
  })

  it('skips a language whose archive exists, with a skipped row, and records it as done', async () => {
    asMock(doesFileExistInBucket).mockReturnValue(() => TE.right(true))

    await processLocale(notForced)

    expect(firstStep).not.toHaveBeenCalled()
    expect(redisClient.sadd).toHaveBeenCalledWith(DONE, 'rw')
    expect(flush).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'skipped')
  })

  // A duplicate copy must not turn the language's success into skipped.
  it('writes no row when a duplicate job finds the language done and its outcome recorded', async () => {
    asMock(redisClient.sismember).mockResolvedValue(1)
    hash(LOGGED).set(PATH, 'success')

    await processLocale(notForced)

    expect(flush).not.toHaveBeenCalled()
    expect(hash(LOGGED).get(PATH)).toBe('success')
  })

  it('writes no row when a duplicate job finds the archive and the outcome recorded', async () => {
    asMock(doesFileExistInBucket).mockReturnValue(() => TE.right(true))
    hash(LOGGED).set(PATH, 'success')

    await processLocale(notForced)

    expect(flush).not.toHaveBeenCalled()
  })
})

// A Redis or bucket call before the build fails: the job fails, and its row
// keeps the run's count whole.
describe('processLocale: a failure before the build', () => {
  it('writes an error row and fails the job when the done-set check fails', async () => {
    asMock(redisClient.sismember).mockRejectedValueOnce(new Error('Connection is closed.'))

    await expect(processLocale(notForced)).rejects.toThrow('Connection is closed.')

    expect(firstStep).not.toHaveBeenCalled()
    expect(flush).toHaveBeenCalledTimes(1)
    const [env, status] = flush.mock.calls[0] as [AppEnv, string]
    expect(status).toBe('error')
    expect(env.errorMessage).toContain('before the build')
    expect(env.errorMessage).toContain('Connection is closed.')
  })

  it('writes an error row when recording an archive found in the bucket fails', async () => {
    asMock(doesFileExistInBucket).mockReturnValue(() => TE.right(true))
    asMock(redisClient.sadd).mockRejectedValueOnce(new Error('Connection is closed.'))

    await expect(processLocale(notForced)).rejects.toThrow('Connection is closed.')

    expect(flush).toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('releases its own entry and writes the error row when the claim\'s TTL cannot be set', async () => {
    asMock(redisClient.expire).mockRejectedValueOnce(new Error('Connection is closed.'))

    await expect(processLocale(job)).rejects.toThrow('Connection is closed.')

    expect(firstStep).not.toHaveBeenCalled()
    // Its own heartbeat would hide the language from the row and from a copy.
    expect(hash(PROCESSING).has('rw')).toBe(false)
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('fails the job and logs when the error row cannot be written either', async () => {
    asMock(redisClient.sismember).mockRejectedValueOnce(new Error('Connection is closed.'))
    asMock(redisClient.hget).mockRejectedValueOnce(new Error('Connection is closed.'))
    const error = jest.spyOn(logger, 'error')

    await expect(processLocale(notForced)).rejects.toThrow('Connection is closed.')

    expect(flush).not.toHaveBeenCalled()
    expect(error.mock.calls.some(c => c.join(' ').includes('Could not record the failure'))).toBe(true)
    error.mockRestore()
  })
})

describe('processLocale: the processing timer', () => {
  const START = new Date('2025-12-02T10:00:00Z').getTime()

  beforeEach(() => jest.useFakeTimers({ now: START }))
  afterEach(() => jest.useRealTimers())

  it('warns when the lock cannot be renewed and still refreshes the heartbeat', async () => {
    stepsSucceed()
    let release: () => void = () => undefined
    firstStep.mockReturnValue(() => () =>
      new Promise(resolve => {
        release = () => resolve(E.right(false))
      }),
    )
    const extendLock = jest.fn(async () => 0)
    const running = { ...job, extendLock } as unknown as Job<ProcessLocaleJob>
    const warn = jest.spyOn(logger, 'warn')

    const run = processLocale(running, 'token')
    await jest.advanceTimersByTimeAsync(LOCK_EXTEND_INTERVAL_MS)

    expect(extendLock).toHaveBeenCalled()
    expect(warn.mock.calls.some(c => c.join(' ').includes('could not renew lock'))).toBe(true)
    expect(hash(PROCESSING).get('rw')).toBe(String(START + LOCK_EXTEND_INTERVAL_MS))

    release()
    await run
    warn.mockRestore()
  })
})

// BullMQ re-dispatches a job when its lock expires: the pod running it died, or
// Redis evicted the lock while the pod is still running it. The heartbeat in the
// processing entry tells the two apart; the logged entry tells whether the
// language's row exists once the processing entry is gone.
describe('processLocale: a job whose language is already claimed', () => {
  const START = new Date('2025-12-02T10:00:00Z').getTime()
  const extendLock = jest.fn(async () => 1)
  const redispatched = { ...job, extendLock } as unknown as Job<ProcessLocaleJob>

  // The owner keeps a fresh heartbeat.
  const ownerBeats = () => hash(PROCESSING).set('rw', String(Date.now() - 60_000))
  // The owner wrote its row and removed its entry.
  const ownerEnds = (status: 'success' | 'error') => {
    hash(LOGGED).set(PATH, status)
    hash(PROCESSING).delete('rw')
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: START })
    extendLock.mockResolvedValue(1)
    firstStep.mockReturnValue(RTE.left(new Error('query failed')))
  })
  afterEach(() => jest.useRealTimers())

  it('waits while the owner keeps its heartbeat, then ends without a row once the owner wrote its row', async () => {
    ownerBeats()

    let ended = false
    const run = processLocale(redispatched, 'token').then(() => (ended = true))

    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    expect(ended).toBe(false)
    ownerEnds('success')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await run

    expect(ended).toBe(true)
    // The owner wrote the language's row; a second row would count it twice.
    expect(flush).not.toHaveBeenCalled()
    expect(firstStep).not.toHaveBeenCalled()
    // It keeps its own job alive and never refreshes the owner's heartbeat.
    expect(extendLock).toHaveBeenCalled()
    expect(redisClient.hset).not.toHaveBeenCalled()
  })

  it('fails the job without a row when the owner wrote an error row', async () => {
    ownerBeats()

    const run = processLocale(redispatched, 'token')
    const outcome = run.then(
      () => 'resolved',
      (err: Error) => err.message,
    )
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    ownerEnds('error')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)

    expect(await outcome).toMatch(/failed/)
    expect(flush).not.toHaveBeenCalled()
    expect(firstStep).not.toHaveBeenCalled()
  })

  it('claims and builds the language when the entry is gone and no row was written', async () => {
    // A new run's init removed the entry and reset the logged rows.
    ownerBeats()
    stepsSucceed()

    const run = processLocale(redispatched, 'token')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    hash(PROCESSING).delete('rw')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await run

    // It claims the entry with its own heartbeat, and the re-created key gets a TTL.
    const claimedAt = String(START + 2 * OWNER_POLL_INTERVAL_MS)
    expect(redisClient.hsetnx).toHaveBeenLastCalledWith(PROCESSING, 'rw', claimedAt)
    const expires = asMock(redisClient.expire).mock.calls.filter(c => c[0] === PROCESSING)
    expect(expires).toHaveLength(2)
    expect(expires[1][1]).toBe(RELEASE_LOG_KEY_TTL_SEC)
    expect(firstStep).toHaveBeenCalled()
    expect(flush).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'success')
  })

  it('ends without a build or a row when the run has ended while it waited', async () => {
    // The owner wrote the run's last row; the end-of-run cleanup deleted the
    // entry, the logged outcomes and the run's total.
    ownerBeats()
    stepsSucceed()

    let ended = false
    const run = processLocale(redispatched, 'token').then(() => (ended = true))
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    hash(PROCESSING).delete('rw')
    asMock(redisClient.exists).mockResolvedValue(0)
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await run

    expect(ended).toBe(true)
    expect(redisClient.exists).toHaveBeenCalledWith(redisKeys.localeTotal(jobData.releaseName))
    expect(firstStep).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
    expect(hash(PROCESSING).has('rw')).toBe(false)
  })

  it('warns when renewing its own lock throws while it waits', async () => {
    ownerBeats()
    extendLock.mockRejectedValue(new Error('connection reset'))
    const warn = jest.spyOn(logger, 'warn')

    const run = processLocale(redispatched, 'token')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    ownerEnds('success')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await run

    expect(warn.mock.calls.some(c => c.join(' ').includes('could not renew lock'))).toBe(true)
    warn.mockRestore()
  })

  it('takes over after the stall row and replaces the error with its own outcome', async () => {
    // The owner died 11 min ago; this copy waits. BullMQ fails the job after
    // its second stall and the stall row is written, then the takeover builds.
    useRealFlush()
    stepsSucceed()
    hash(PROCESSING).set('rw', String(START - 11 * 60_000))

    const outcome = processLocale(redispatched, 'token').then(
      () => 'resolved',
      (err: Error) => err.message,
    )
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await recordStallFailure(
      { ...redispatched, name: 'processLocale' } as unknown as Job<ProcessLocaleJob>,
      new Error('job stalled more than allowable limit'),
    )
    expect(hash(LOGGED).get(PATH)).toBe('error')
    await jest.advanceTimersByTimeAsync(10 * OWNER_POLL_INTERVAL_MS)

    expect(await outcome).toBe('resolved')
    expect(firstStep).toHaveBeenCalled()
    expect(hash(LOGGED).get(PATH)).toBe('success')
    // Both rows stay in the log.
    expect(redisClient.rpush).toHaveBeenCalledTimes(2)
  })

  it('keeps waiting when another pod claims the language first', async () => {
    ownerBeats()

    let ended = false
    const run = processLocale(redispatched, 'token').then(() => (ended = true))
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    // The entry goes; another pod claims it before this job does.
    hash(PROCESSING).delete('rw')
    asMock(redisClient.hsetnx).mockImplementationOnce(async () => {
      ownerBeats()
      return 0
    })
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)

    expect(ended).toBe(false)
    expect(firstStep).not.toHaveBeenCalled()

    ownerEnds('success')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await run
    expect(ended).toBe(true)
    expect(firstStep).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('writes no row and leaves the owner\'s entry when a call fails while the owner keeps its heartbeat', async () => {
    ownerBeats()

    const outcome = processLocale(redispatched, 'token').then(
      () => 'resolved',
      (err: Error) => err.message,
    )
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS / 2)
    asMock(redisClient.hget).mockRejectedValueOnce(new Error('Connection is closed.'))
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)

    expect(await outcome).toBe('Connection is closed.')
    // The owner writes the row; this job's row would end the run before it.
    expect(flush).not.toHaveBeenCalled()
    expect(hash(PROCESSING).has('rw')).toBe(true)
  })

  it('writes the error row when a call fails while it waits on a heartbeat older than the lock', async () => {
    hash(PROCESSING).set('rw', String(START - (BULLMQ_LOCK_DURATION_MS + 60_000)))

    const outcome = processLocale(redispatched, 'token').then(
      () => 'resolved',
      (err: Error) => err.message,
    )
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS / 2)
    asMock(redisClient.hget).mockRejectedValueOnce(new Error('Connection is closed.'))
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)

    expect(await outcome).toBe('Connection is closed.')
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'error')
    // Not its entry: a copy still waiting on the dead heartbeat takes over.
    expect(hash(PROCESSING).has('rw')).toBe(true)
  })

  it('warns when its own lock cannot be renewed while it waits', async () => {
    ownerBeats()
    extendLock.mockResolvedValue(0)
    const warn = jest.spyOn(logger, 'warn')

    const run = processLocale(redispatched, 'token')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    ownerEnds('success')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS)
    await run

    expect(warn.mock.calls.some(c => c.join(' ').includes('could not renew lock'))).toBe(true)
    warn.mockRestore()
  })

  it('takes over when the owner\'s heartbeat goes stale', async () => {
    // The owner died: its heartbeat stays where it was.
    hash(PROCESSING).set('rw', String(START - (PROCESSING_STALE_MS - OWNER_POLL_INTERVAL_MS / 2)))

    const run = expect(processLocale(redispatched, 'token')).rejects.toThrow('query failed')
    await jest.advanceTimersByTimeAsync(OWNER_POLL_INTERVAL_MS - 1)
    // Nothing runs while the heartbeat is still fresh.
    expect(firstStep).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    await run

    expect(firstStep).toHaveBeenCalled()
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('records its row without counting the tarball again when the stopped owner came back first', async () => {
    useRealFlush()
    stepsSucceed()
    hash(PROCESSING).set('rw', String(START - PROCESSING_STALE_MS))
    // While this job builds, the old owner finishes: it writes its row and
    // removes the entry.
    asMock(runCompress).mockImplementation(() => {
      ownerEnds('success')
      return RTE.right({ tarballFilepath: '', uploadPath: PATH, size: 1, checksum: 'c', streamed: true })
    })

    await processLocale(redispatched, 'token')

    expect(runCompress).toHaveBeenCalled()
    // The log records the event; the tarball keeps one outcome and one count.
    expect(redisClient.rpush).toHaveBeenCalledTimes(1)
    expect(redisClient.incrby).not.toHaveBeenCalled()
    expect(hash(LOGGED).size).toBe(1)
  })
})

// BullMQ fails a job itself once it has stalled twice, without running it again.
describe('recordStallFailure', () => {
  const stalled = { ...job, name: 'processLocale' } as Job<ProcessLocaleJob>
  const stallLimit = new Error('job stalled more than allowable limit')

  it('writes an error row for a language that BullMQ failed after it stalled twice', async () => {
    await recordStallFailure(stalled, stallLimit)

    expect(flush).toHaveBeenCalledTimes(1)
    const [env, status] = flush.mock.calls[0] as [AppEnv, string]
    expect(status).toBe('error')
    expect(env.locale).toBe('rw')
    expect(env.errorMessage).toContain('stalled')
  })

  it('writes the row when the last heartbeat is older than the lock: the pod that took over stopped too', async () => {
    hash(PROCESSING).set('rw', String(Date.now() - (BULLMQ_LOCK_DURATION_MS + 30_000)))

    await recordStallFailure(stalled, stallLimit)

    expect(flush).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledWith(expect.anything(), 'error')
    // The entry stays: a waiting copy takes over from the dead heartbeat.
    expect(hash(PROCESSING).has('rw')).toBe(true)
  })

  it('writes no row while a pod still keeps the language\'s heartbeat: that pod writes it', async () => {
    hash(PROCESSING).set('rw', String(Date.now() - 4 * 60_000))
    await recordStallFailure(stalled, stallLimit)
    expect(flush).not.toHaveBeenCalled()
  })

  it('writes no row when the language\'s row was already written', async () => {
    // The owner finished and removed its entry; this duplicate then hit the limit.
    hash(LOGGED).set(PATH, 'success')

    await recordStallFailure(stalled, stallLimit)

    expect(flush).not.toHaveBeenCalled()
  })

  it('writes no row for a failure the processor already recorded', async () => {
    await recordStallFailure(stalled, new Error('query failed'))
    expect(flush).not.toHaveBeenCalled()
  })

  it('ignores jobs other than processLocale', async () => {
    await recordStallFailure({ ...stalled, name: 'generateStatistics' } as Job<ProcessLocaleJob>, stallLimit)
    expect(flush).not.toHaveBeenCalled()
  })
})
