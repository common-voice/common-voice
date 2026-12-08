import * as path from 'node:path'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/queue')
// The final upload's retries do not wait in a test.
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  RELEASE_LOG_FINAL_UPLOAD_RETRY_MS: 0,
  RELEASE_LOG_ROW_RETRY_MS: 0,
}))

import { redisClient } from '../infrastructure/redis'
import { logger } from '../infrastructure/logger'
import { uploadToBucket } from '../infrastructure/storage'

const mockRedis = redisClient as jest.Mocked<typeof redisClient>
const mockMulti = (redisClient as unknown as { multi: jest.Mock }).multi

// Upload chain: uploadToBucket(bucket)(path)(buffer) -- mockPathFn captures GCS path
const mockUploadTE = jest.fn(async () => ({ _tag: 'Right' as const, right: undefined }))
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const mockUploadFn = jest.fn((_buf: Buffer) => mockUploadTE)
const mockPathFn = jest.fn(() => mockUploadFn)
;(uploadToBucket as jest.Mock).mockReturnValue(mockPathFn)

import { AppEnv, ProblemClip, ProblemClipReason } from '../types'
import { generateTarFilename } from './compress'
import {
  buildProcessLogRow,
  flushReleaseLogs,
  formatRunTimestamp,
} from './releaseLogger'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const START  = '2026-03-06T10:00:00.000Z'
const FINISH = '2026-03-06T10:01:05.500Z'  // 65.5 s after START

const makeEnv = (overrides: Partial<AppEnv> = {}): AppEnv => ({
  type: 'full',
  from: '2020-01-01',
  until: '2026-01-01',
  releaseName: 'cv-corpus-25.0-2026-03-06',
  languages: ['en'],
  locale: 'en',
  releaseDirPath: '/tmp/test',
  clipsDirPath: path.join('/tmp/test', 'en', 'clips'),
  releaseTarballsDirPath: path.join('/tmp/test', 'tarballs'),
  uploadPath: 'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz',
  problemClips: [],
  clipCount: 0,
  startTimestamp: START,
  ...overrides,
})

// ---------------------------------------------------------------------------
// formatRunTimestamp
// ---------------------------------------------------------------------------

describe('formatRunTimestamp', () => {
  it('formats an ISO timestamp into YYYYMMDDTHHmmss', () => {
    expect(formatRunTimestamp('2026-03-22T14:30:05.123Z')).toBe('20260322T143005')
  })

  it('handles midnight correctly', () => {
    expect(formatRunTimestamp('2026-01-01T00:00:00.000Z')).toBe('20260101T000000')
  })

  it('falls back to current time when input is null', () => {
    const result = formatRunTimestamp(null)
    expect(result).toMatch(/^\d{8}T\d{6}$/)
  })

  it('falls back to current time when input is undefined', () => {
    const result = formatRunTimestamp(undefined)
    expect(result).toMatch(/^\d{8}T\d{6}$/)
  })

  it('falls back to current time when input is an invalid date string', () => {
    const result = formatRunTimestamp('not-a-date')
    expect(result).toMatch(/^\d{8}T\d{6}$/)
  })
})

// ---------------------------------------------------------------------------
// buildProcessLogRow
// ---------------------------------------------------------------------------

describe('buildProcessLogRow', () => {
  it('produces a tab-separated row with all 12 columns', () => {
    const row = buildProcessLogRow(makeEnv({ clipCount: 1000 }), FINISH, 'success')
    expect(row.split('\t')).toHaveLength(12)
  })

  it('first column is locale', () => {
    expect(buildProcessLogRow(makeEnv(), FINISH, 'success').split('\t')[0]).toBe('en')
  })

  it('second column is release_type', () => {
    expect(buildProcessLogRow(makeEnv(), FINISH, 'success').split('\t')[1]).toBe('full')
    expect(buildProcessLogRow(makeEnv({ type: 'delta' }), FINISH, 'success').split('\t')[1]).toBe('delta')
  })

  it('third column is final_path (precomputed uploadPath)', () => {
    expect(buildProcessLogRow(makeEnv(), FINISH, 'success').split('\t')[2]).toBe(
      'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz',
    )
  })

  it('contains start and finish timestamps', () => {
    const cols = buildProcessLogRow(makeEnv(), FINISH, 'success').split('\t')
    expect(cols[3]).toBe(START)
    expect(cols[4]).toBe(FINISH)
  })

  it('computes duration_sec correctly (65.50 s)', () => {
    expect(buildProcessLogRow(makeEnv(), FINISH, 'success').split('\t')[5]).toBe('65.50')
  })

  it('computes duration as dd:hh:mm:ss (00:00:01:05)', () => {
    expect(buildProcessLogRow(makeEnv(), FINISH, 'success').split('\t')[6]).toBe('00:00:01:05')
  })

  it('includes num_clips from env.clipCount', () => {
    expect(buildProcessLogRow(makeEnv({ clipCount: 1234 }), FINISH, 'success').split('\t')[7]).toBe('1234')
  })

  it('computes speed as clips per second', () => {
    // 1000 clips / 65.5 s ≈ 15.27
    const speed = parseFloat(
      buildProcessLogRow(makeEnv({ clipCount: 1000 }), FINISH, 'success').split('\t')[8],
    )
    expect(speed).toBeCloseTo(15.27, 1)
  })

  it('includes status column', () => {
    expect(buildProcessLogRow(makeEnv(), FINISH, 'error').split('\t')[9]).toBe('error')
  })

  it('includes problem_clips count', () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: START },
      { path: 'b.mp3', locale: 'en', reason: ProblemClipReason.LONG,     status: 'WARN',     timestamp: START },
    ]
    expect(buildProcessLogRow(makeEnv({ problemClips: pc }), FINISH, 'success').split('\t')[10]).toBe('2')
  })

  it('returns 0.00 speed when start equals finish', () => {
    expect(buildProcessLogRow(makeEnv({ clipCount: 100 }), START, 'success').split('\t')[8]).toBe('0.00')
  })
})

// ---------------------------------------------------------------------------
// flushReleaseLogs
// ---------------------------------------------------------------------------

describe('flushReleaseLogs', () => {
  const TIME_START = '2026-03-06T10:00:00.000Z'
  const RUN_TS = '20260306T100000' // expected formatRunTimestamp(TIME_START)

  beforeEach(() => {
    mockRedis.rpush.mockClear()
    mockRedis.expire.mockClear()
    mockRedis.incr.mockClear()
    mockRedis.incrby.mockClear()
    mockRedis.get.mockClear()
    mockRedis.set.mockClear()
    mockRedis.lrange.mockClear()
    mockRedis.hset.mockClear()
    mockRedis.hlen.mockClear()
    mockRedis.hgetall.mockClear()
    mockRedis.hvals.mockClear()
    mockRedis.hget.mockClear()
    mockRedis.del.mockClear()
    mockRedis.decr.mockClear()
    mockMulti.mockClear()
    // Default: the tarball's first outcome in this run.
    mockRedis.hset.mockResolvedValue(1)
    mockRedis.hgetall.mockResolvedValue({})
    mockRedis.hvals.mockResolvedValue([])
    mockRedis.hget.mockResolvedValue(null)
    mockRedis.decr.mockResolvedValue(1)
    mockUploadTE.mockClear()
    mockUploadTE.mockResolvedValue({ _tag: 'Right' as const, right: undefined })
    mockUploadFn.mockClear()
    mockPathFn.mockClear()
    // Default: count = 1, total = 100 -> no flush
    mockRedis.hlen.mockResolvedValue(1)
    // Return '100' for totals, TIME_START for timeStart, null for lastFlush
    mockRedis.get.mockImplementation(async (key) => {
      if (key.includes('last-flush')) return null
      if (key.includes('time:start')) return TIME_START
      return '100'
    })
    mockRedis.lrange.mockResolvedValue([])
  })

  it('always pushes a process-log row to the correct Redis key', async () => {
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockRedis.rpush).toHaveBeenCalledTimes(1)
    expect(mockRedis.rpush.mock.calls[0][0]).toBe(
      'scripted:log:process:cv-corpus-25.0-2026-03-06',
    )
  })

  it('records the tarball\'s outcome in the logged hash and reads the count from it', async () => {
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockRedis.hset).toHaveBeenCalledWith(
      'scripted:logged:cv-corpus-25.0-2026-03-06',
      'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz',
      'success',
    )
    expect(mockRedis.hlen).toHaveBeenCalledWith('scripted:logged:cv-corpus-25.0-2026-03-06')
    expect(mockRedis.incr).not.toHaveBeenCalled()
  })

  // A row without its outcome, or an outcome without its row, would leave the
  // count short of the total or the log short of a row.
  it('pushes the row and records the outcome in one MULTI', async () => {
    await flushReleaseLogs(makeEnv(), 'success')
    const held = mockMulti.mock.results.map(r => (r.value as { queued: [string, unknown[]][] }).queued.map(([c]) => c))
    expect(held.some(commands => ['rpush', 'hset', 'hlen'].every(c => commands.includes(c)))).toBe(true)
  })

  const credits = () => mockRedis.hset.mock.calls.filter(c => c[0] === 'scripted:clips:credited:cv-corpus-25.0-2026-03-06')

  // Without the row the run never counts the tarball, and never ends.
  it('retries a MULTI that fails, and records the row and the outcome once Redis answers', async () => {
    mockMulti.mockImplementationOnce(() => {
      throw new Error('Connection is closed.')
    })
    const warn = jest.spyOn(logger, 'warn')

    await flushReleaseLogs(makeEnv({ clipCount: 7 }), 'success')

    expect(mockMulti).toHaveBeenCalledTimes(2)
    expect(mockRedis.rpush).toHaveBeenCalledTimes(1)
    expect(mockRedis.hset).toHaveBeenCalledWith(
      'scripted:logged:cv-corpus-25.0-2026-03-06',
      'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz',
      'success',
    )
    expect(credits()).toHaveLength(1)
    expect(warn.mock.calls.some(c => c.join(' ').includes('attempt 1 of 3'))).toBe(true)
    warn.mockRestore()
  })

  // A MULTI that answers with this.
  const multiAnswering = (replies: unknown) => () => {
    const chain: Record<string, unknown> = { exec: async () => replies }
    for (const command of ['rpush', 'hget', 'hset', 'hlen', 'expire']) chain[command] = () => chain
    return chain
  }

  // Without its replies the outcome is unknown: counting it could end the run
  // early, so the flush stops, after its retries, and logs why.
  it.each([
    ['aborted', null, 'aborted'],
    [
      'answered with an error by one command',
      [[null, 1], [null, null], [new Error('WRONGTYPE'), null], [null, 1], [null, 1], [null, 1], [null, 1]],
      'WRONGTYPE',
    ],
  ])('counts nothing and logs the failure when the MULTI is %s three times', async (_, replies, reason) => {
    for (let i = 0; i < 3; i++) mockMulti.mockImplementationOnce(multiAnswering(replies))
    const error = jest.spyOn(logger, 'error')

    await flushReleaseLogs(makeEnv({ clipCount: 7 }), 'success')

    expect(mockMulti).toHaveBeenCalledTimes(3)
    expect(credits()).toHaveLength(0)
    const lines = error.mock.calls.map(c => c.join(' '))
    expect(lines.some(l => l.includes('Failed to flush release logs') && l.includes(reason))).toBe(true)
    error.mockRestore()
  })

  // A skipped or failed job may already have counted the clips: the success
  // sets its count in their place, so a 7-clip tarball counts 7, not 14.
  it('sets the clips of a success that replaces an error or a skip, and leaves a success\'s as they are', async () => {
    for (const previous of ['error', 'skipped']) {
      mockRedis.hset.mockClear()
      mockRedis.hset.mockResolvedValueOnce(0)
      mockRedis.hget.mockResolvedValueOnce(previous)
      await flushReleaseLogs(makeEnv({ clipCount: 7 }), 'success')
      expect(credits()).toEqual([['scripted:clips:credited:cv-corpus-25.0-2026-03-06', 'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz', 7]])
    }

    mockRedis.hset.mockClear()
    mockRedis.hset.mockResolvedValueOnce(0)
    mockRedis.hget.mockResolvedValueOnce('success')
    await flushReleaseLogs(makeEnv({ clipCount: 7 }), 'success')
    expect(credits()).toEqual([])
  })

  it('keeps the credit of a success that an error replaces', async () => {
    mockRedis.hset.mockResolvedValueOnce(0)
    mockRedis.hget.mockResolvedValueOnce('success')
    await flushReleaseLogs(makeEnv({ clipCount: 7 }), 'error')
    expect(credits()).toEqual([])
  })

  it('shows as progress the sum of the tarballs\' credited clips', async () => {
    mockRedis.hvals.mockResolvedValue(['7', '3', '40'])
    const info = jest.spyOn(logger, 'info')
    await flushReleaseLogs(makeEnv(), 'success')
    const lines = info.mock.calls.map(c => c.join(' '))
    info.mockRestore()
    expect(mockRedis.hvals).toHaveBeenCalledWith('scripted:clips:credited:cv-corpus-25.0-2026-03-06')
    expect(lines.some(l => l.includes('| 50/100 clips |'))).toBe(true)
  })

  // A run longer than the key TTL would otherwise lose its total and never end.
  it('keeps the run total alive with every row', async () => {
    await flushReleaseLogs(makeEnv(), 'success')
    const held = mockMulti.mock.results.flatMap(r => (r.value as { queued: [string, unknown[]][] }).queued)
    expect(held).toContainEqual(['expire', ['scripted:jobs:total:cv-corpus-25.0-2026-03-06', expect.any(Number)]])
  })

  it('credits the clips of a tarball\'s first outcome', async () => {
    await flushReleaseLogs(makeEnv({ clipCount: 4200 }), 'skipped')
    expect(credits()).toEqual([['scripted:clips:credited:cv-corpus-25.0-2026-03-06', 'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz', 4200]])
    expect(mockRedis.incrby).not.toHaveBeenCalled()
  })

  it('does not upload to GCS when count is below flush interval and not at total', async () => {
    mockRedis.hlen.mockResolvedValue(3)   // 3 < 10, 3 != 100
    // Recent flush -- prevents time-based trigger from firing
    mockRedis.get.mockImplementation(async (key) => {
      if (key.includes('last-flush')) return new Date().toISOString()
      if (key.includes('time:start')) return TIME_START
      return '100'
    })
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockUploadFn).not.toHaveBeenCalled()
  })

  it('uploads to GCS when count reaches FLUSH_INTERVAL (10)', async () => {
    mockRedis.hlen.mockResolvedValue(10)
    mockRedis.lrange.mockResolvedValue(['row1', 'row2'])
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockUploadFn).toHaveBeenCalledTimes(2) // problem-clips + process-log
  })

  it('uploads to GCS when count equals total (final locale of a run)', async () => {
    mockRedis.hlen.mockResolvedValue(5)
    mockRedis.get.mockImplementation(async (key) => {
      if (key.includes('last-flush')) return new Date().toISOString()
      if (key.includes('time:start')) return TIME_START
      return '5'
    })
    mockRedis.lrange.mockResolvedValue(['row1'])
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockUploadFn).toHaveBeenCalled()
  })

  it('skips problem-clips GCS upload when the list is empty', async () => {
    mockRedis.hlen.mockResolvedValue(10)
    mockRedis.lrange
      .mockResolvedValueOnce([])        // problem-clips list: empty
      .mockResolvedValueOnce(['logrow']) // process-log list
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockUploadFn).toHaveBeenCalledTimes(1)
  })

  it('process-log TSV starts with the correct header', async () => {
    mockRedis.hlen.mockResolvedValue(10)
    mockRedis.lrange
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['logrow'])
    await flushReleaseLogs(makeEnv(), 'success')
    const header = (mockUploadFn.mock.calls[0][0] as Buffer).toString('utf-8').split('\n')[0]
    expect(header).toBe(
      'locale\trelease_type\tfinal_path\tstart_timestamp\tfinish_timestamp\tduration_sec\tduration\tnum_clips\tspeed\tstatus\tproblem_clips\terror_message',
    )
  })

  it('problem-clips TSV starts with the correct header when non-empty', async () => {
    mockRedis.hlen.mockResolvedValue(10)
    mockRedis.lrange
      .mockResolvedValueOnce(['pc-row'])
      .mockResolvedValueOnce(['log-row'])
    await flushReleaseLogs(makeEnv(), 'success')
    const header = (mockUploadFn.mock.calls[0][0] as Buffer).toString('utf-8').split('\n')[0]
    expect(header).toBe('path\tlocale\treason\tstatus\ttimestamp\tvalue')
  })

  it('uploads process-log to a timestamped GCS path', async () => {
    mockRedis.hlen.mockResolvedValue(10)
    mockRedis.lrange
      .mockResolvedValueOnce([])          // problem-clips: empty
      .mockResolvedValueOnce(['logrow'])   // process-log
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockPathFn).toHaveBeenCalledWith(
      `cv-corpus-25.0-2026-03-06/logs/process-log-${RUN_TS}.tsv`,
    )
  })

  it('uploads problem-clips to a timestamped GCS path', async () => {
    mockRedis.hlen.mockResolvedValue(10)
    mockRedis.lrange.mockResolvedValue(['row1'])
    await flushReleaseLogs(makeEnv(), 'success')
    expect(mockPathFn).toHaveBeenCalledWith(
      `cv-corpus-25.0-2026-03-06/logs/problem-clips-${RUN_TS}.tsv`,
    )
    expect(mockPathFn).toHaveBeenCalledWith(
      `cv-corpus-25.0-2026-03-06/logs/process-log-${RUN_TS}.tsv`,
    )
  })

  // The run's summary names every language that failed, so none goes unnoticed.
  it('names the failed languages in the summary of the last locale', async () => {
    mockRedis.hlen.mockResolvedValue(4)
    mockRedis.get.mockImplementation(async (key) => {
      if (key.includes('last-flush')) return new Date().toISOString()
      if (key.includes('time:start')) return TIME_START
      return '4'
    })
    const row = (locale: string, status: 'success' | 'error' | 'skipped') =>
      buildProcessLogRow(
        makeEnv({ locale, uploadPath: `cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-${locale}.tar.gz` }),
        FINISH,
        status,
      )
    mockRedis.lrange.mockImplementation(async key =>
      String(key).includes(':log:process:')
        ? [
            row('en', 'success'),
            row('rw', 'error'),
            row('de', 'error'),
            // fy failed in an earlier run of this release and succeeded in this one.
            row('fy', 'error'),
            row('fy', 'success'),
          ]
        : [],
    )
    const info = jest.spyOn(logger, 'info')
    const error = jest.spyOn(logger, 'error')

    await flushReleaseLogs(makeEnv(), 'success')

    const lines = [...info.mock.calls, ...error.mock.calls].map(c => c.join(' '))
    expect(lines.some(l => /\bfailed: de, rw$/.test(l))).toBe(true)
    info.mockRestore()
    error.mockRestore()
  })

  // The log records every event; the count is of tarballs, so a later outcome
  // for the same tarball replaces the earlier one without counting it again.
  it('pushes a second outcome for the same tarball without counting it again', async () => {
    mockRedis.hset.mockResolvedValue(0)
    mockRedis.hget.mockResolvedValueOnce('success')

    await flushReleaseLogs(makeEnv({ clipCount: 50 }), 'success')

    expect(mockRedis.rpush).toHaveBeenCalledTimes(1)
    expect(credits()).toEqual([])
  })

  // The group may have ended already (a selective --force rerun in
  // --license-mode both): no later job of it would upload the row.
  it('uploads a replaced outcome at once, and does not end the group with it', async () => {
    mockRedis.hset.mockResolvedValue(0)
    mockRedis.hget.mockResolvedValue('error')
    mockRedis.hlen.mockResolvedValue(5)
    mockRedis.get.mockImplementation(async (key) => {
      if (key.includes('last-flush')) return new Date().toISOString()
      if (key.includes('time:start')) return TIME_START
      return '5'
    })
    mockRedis.lrange.mockResolvedValue(['row1'])

    await flushReleaseLogs(makeEnv(), 'success')

    expect(mockPathFn).toHaveBeenCalledWith(`cv-corpus-25.0-2026-03-06/logs/process-log-${RUN_TS}.tsv`)
    expect(mockRedis.decr).not.toHaveBeenCalled()
    expect(mockRedis.del).not.toHaveBeenCalled()
  })

  describe('an upload that fails leaves the flush time unset, so the next job retries', () => {
    const failed = { _tag: 'Left', left: new Error('storage down') } as never
    const flushWith = async () => {
      mockRedis.hlen.mockResolvedValue(10)
      mockRedis.lrange.mockResolvedValue(['row1'])
      const warn = jest.spyOn(logger, 'warn')
      await flushReleaseLogs(makeEnv(), 'success')
      const warned = warn.mock.calls.some(c => c.join(' ').includes('storage down'))
      warn.mockRestore()
      return warned
    }
    const flushTimeSet = () =>
      mockRedis.set.mock.calls.some(c => c[0] === 'scripted:log:last-flush:cv-corpus-25.0-2026-03-06')

    it('the problem-clips snapshot', async () => {
      mockUploadTE.mockResolvedValueOnce(failed)
      expect(await flushWith()).toBe(true)
      expect(flushTimeSet()).toBe(false)
    })

    it('the process-log snapshot', async () => {
      mockUploadTE
        .mockResolvedValueOnce({ _tag: 'Right' as const, right: undefined })
        .mockResolvedValueOnce(failed)
      expect(await flushWith()).toBe(true)
      expect(flushTimeSet()).toBe(false)
    })
  })

  describe('the summary of the last locale', () => {
    const REL = 'cv-corpus-25.0-2026-03-06'
    const row = (locale: string, status: 'success' | 'error' | 'skipped', license?: string) => {
      const name = license ? `${REL}-licensed` : REL
      return buildProcessLogRow(
        makeEnv({ locale, uploadPath: `${name}/${generateTarFilename(locale, name, license)}` }),
        FINISH,
        status,
      )
    }
    // rows: the whole process log (every run); outcomes: this run's logged hash.
    const finish = async (rows: string[], outcomes: Record<string, string>): Promise<string[]> => {
      const total = Object.keys(outcomes).length
      mockRedis.hlen.mockResolvedValue(total)
      mockRedis.hgetall.mockResolvedValue(outcomes)
      mockRedis.get.mockImplementation(async (key) => {
        if (key.includes('last-flush')) return new Date().toISOString()
        if (key.includes('time:start')) return TIME_START
        return String(total)
      })
      mockRedis.lrange.mockImplementation(async key =>
        String(key).includes(':log:process:') ? rows : [],
      )
      const info = jest.spyOn(logger, 'info')
      const error = jest.spyOn(logger, 'error')
      await flushReleaseLogs(makeEnv(), 'success')
      const lines = [...info.mock.calls, ...error.mock.calls].map(c => c.join(' '))
      info.mockRestore()
      error.mockRestore()
      return lines
    }

    it('counts this run\'s outcomes, not the rows of earlier runs', async () => {
      // de and fy were built by an earlier run; this run re-did rw only.
      const lines = await finish(
        [row('de', 'success'), row('fy', 'success'), row('rw', 'error'), row('rw', 'success')],
        { [`${REL}/${REL}-rw.tar.gz`]: 'success' },
      )
      expect(lines.some(l => l.includes('this run: processed: 1 | skipped: 0 | errors: 0 |'))).toBe(true)
    })

    it('lists the release\'s failed tarballs by the last row of each, over every run', async () => {
      const lines = await finish(
        // fy failed in an earlier run of this release and succeeded in this one.
        [row('fy', 'error'), row('fy', 'success'), row('de', 'success'), row('rw', 'error')],
        { a: 'success', b: 'success', c: 'error' },
      )
      expect(lines.some(l => l.includes('this run: processed: 2 | skipped: 0 | errors: 1 |'))).toBe(true)
      expect(lines.some(l => /release state, last row per tarball: 1 failed: rw$/.test(l))).toBe(true)
    })

    it('names the licence of each failed licensed tarball', async () => {
      const lines = await finish(
        [row('en', 'error', 'CC-BY 4.0'), row('en', 'error', 'CC0-1.0'), row('en', 'success')],
        { a: 'error', b: 'error', c: 'success' },
      )
      expect(lines.some(l => /\b2 failed: en \(CC-BY_4\.0\), en \(CC0-1\.0\)$/.test(l))).toBe(true)
    })

    it('keeps a language failed when a later row only skipped it', async () => {
      const lines = await finish(
        [row('rw', 'error'), row('rw', 'skipped'), row('de', 'skipped')],
        { a: 'skipped', b: 'skipped' },
      )
      expect(lines.some(l => /\b1 failed: rw$/.test(l))).toBe(true)
    })

    it('deletes the logged hash with the other run keys when the last group ends', async () => {
      mockRedis.decr.mockResolvedValueOnce(0)
      await finish([row('de', 'success')], { a: 'success' })
      const deleted = mockRedis.del.mock.calls.flat()
      expect(deleted).toContain(`scripted:logged:${REL}`)
      expect(deleted).toContain(`scripted:logged:${REL}-licensed`)
    })
  })

  // No later job retries the final upload: the last group deletes the keys
  // after it, so a failed one must not take the logs with it.
  describe('the end of a group', () => {
    const REL = 'cv-corpus-25.0-2026-03-06'
    const failed = { _tag: 'Left', left: new Error('storage down') } as never
    const logLists = (name: string) => [`scripted:log:problem-clips:${name}`, `scripted:log:process:${name}`]
    const endGroup = async (remaining: number) => {
      mockRedis.hlen.mockResolvedValue(5)
      mockRedis.decr.mockResolvedValue(remaining)
      mockRedis.get.mockImplementation(async (key) => {
        if (key.includes('last-flush')) return new Date().toISOString()
        if (key.includes('time:start')) return TIME_START
        return '5'
      })
      mockRedis.lrange.mockResolvedValue(['row1'])
      const error = jest.spyOn(logger, 'error')
      await flushReleaseLogs(makeEnv(), 'success')
      const lines = error.mock.calls.map(c => c.join(' '))
      error.mockRestore()
      return lines
    }
    const deleted = () => mockRedis.del.mock.calls.flat()
    const uploadedPaths = () => mockPathFn.mock.calls.map(c => (c as unknown[])[0])

    beforeEach(() => mockRedis.expire.mockClear())

    it('the last group uploads every group\'s logs, then deletes them with the run keys', async () => {
      await endGroup(0)
      expect(uploadedPaths()).toEqual(expect.arrayContaining([
        `${REL}/logs/process-log-${RUN_TS}.tsv`,
        `${REL}-licensed/logs/process-log-${RUN_TS}.tsv`,
        `${REL}-licensed/logs/problem-clips-${RUN_TS}.tsv`,
      ]))
      for (const name of [REL, `${REL}-licensed`]) {
        expect(deleted()).toEqual(expect.arrayContaining([...logLists(name), `scripted:logged:${name}`]))
      }
    })

    it('retries a failed final upload, and deletes the logs once it succeeds', async () => {
      mockUploadTE.mockResolvedValueOnce(failed)
      const errors = await endGroup(0)
      expect(uploadedPaths().filter(p => p === `${REL}/logs/problem-clips-${RUN_TS}.tsv`)).toHaveLength(2)
      expect(deleted()).toEqual(expect.arrayContaining(logLists(REL)))
      expect(errors).toEqual([])
    })

    it('keeps every log list, for a week, when a final upload fails three times', async () => {
      mockUploadTE.mockResolvedValue(failed)
      const errors = await endGroup(0)

      expect(uploadedPaths().filter(p => p === `${REL}/logs/process-log-${RUN_TS}.tsv`)).toHaveLength(3)
      for (const name of [REL, `${REL}-licensed`, `${REL}-variants`]) {
        for (const key of logLists(name)) {
          expect(deleted()).not.toContain(key)
          expect(mockRedis.expire).toHaveBeenCalledWith(key, 7 * 24 * 3600)
        }
        expect(deleted()).toContain(`scripted:logged:${name}`)
      }
      expect(errors.some(l => l.includes('Final log upload failed 3 times'))).toBe(true)
      expect(errors.some(l => l.includes('Kept the release\'s log lists'))).toBe(true)
    })

    it('a group that is not the last uploads its own logs and deletes nothing', async () => {
      await endGroup(1)
      expect(uploadedPaths()).toEqual([
        `${REL}/logs/problem-clips-${RUN_TS}.tsv`,
        `${REL}/logs/process-log-${RUN_TS}.tsv`,
      ])
      expect(mockRedis.del).not.toHaveBeenCalled()
    })
  })

  it('swallows errors without throwing (protects the locale job)', async () => {
    mockRedis.rpush.mockRejectedValue(new Error('Redis down'))
    await expect(flushReleaseLogs(makeEnv(), 'success')).resolves.toBeUndefined()
  })
})
