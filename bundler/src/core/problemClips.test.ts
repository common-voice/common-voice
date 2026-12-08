import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/storage')

import { redisClient } from '../infrastructure/redis'

const mockRedis = redisClient as jest.Mocked<typeof redisClient>

import { AppEnv, ProblemClip, ProblemClipReason } from '../types'
import { taskEither as TE } from 'fp-ts'
import {
  MAX_AUDIO_DURATION_MS,
  MIN_AUDIO_DURATION_MS,
  MIN_AUDIO_SIZE_BYTES,
  CLIP_DURATION_WARN_MS,
} from '../config'
import { doesFileExistInBucket, downloadFileFromBucket } from '../infrastructure/storage'
import { logger } from '../infrastructure/logger'
import {
  PROBLEM_CLIPS_HEADER,
  problemClipLogPath,
  readCarriedProblemClips,
  runFilterProblemClips,
  runPushProblemClipRows,
} from './problemClips'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TS = '2026-03-06T12:00:00.000Z'

const makeEnv = (
  overrides: Partial<AppEnv> = {},
  releaseDirPath = '/tmp/nonexistent-pctest',
): AppEnv => ({
  type: 'full',
  from: '2020-01-01',
  until: '2026-01-01',
  releaseName: 'cv-corpus-25.0-2026-03-06',
  languages: ['en'],
  locale: 'en',
  releaseDirPath,
  clipsDirPath: path.join(releaseDirPath, 'en', 'clips'),
  releaseTarballsDirPath: path.join(releaseDirPath, 'tarballs'),
  uploadPath: 'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz',
  problemClips: [],
  clipCount: 0,
  startTimestamp: TS,
  ...overrides,
})

// ---------------------------------------------------------------------------
// runPushProblemClipRows
// ---------------------------------------------------------------------------

describe('runPushProblemClipRows', () => {
  beforeEach(() => {
    mockRedis.rpush.mockClear()
    mockRedis.expire.mockClear()
  })

  it('does not RPUSH when problemClips is empty', async () => {
    await runPushProblemClipRows()(makeEnv())()
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  it('does not RPUSH for delta releases (even with problem clips)', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClipRows()(makeEnv({ type: 'delta', problemClips: pc }))()
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  it('does not RPUSH for statistics releases (even with problem clips)', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_SHORT, status: 'WARN', timestamp: TS },
    ]
    await runPushProblemClipRows()(makeEnv({ type: 'statistics', problemClips: pc }))()
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  it('RPUSHes rows when problemClips is non-empty (full release)', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClipRows()(makeEnv({ problemClips: pc }))()
    expect(mockRedis.rpush).toHaveBeenCalledTimes(1)
  })

  it('RPUSHes rows when problemClips is non-empty (variants release)', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'cy-southwes', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClipRows()(makeEnv({ type: 'variants', problemClips: pc }))()
    expect(mockRedis.rpush).toHaveBeenCalledTimes(1)
  })

  it('RPUSHes to the correct Redis key for the release', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClipRows()(makeEnv({ problemClips: pc }))()
    const [key] = mockRedis.rpush.mock.calls[0]
    expect(key).toBe('scripted:log:problem-clips:cv-corpus-25.0-2026-03-06')
  })

  it('serialises each row as tab-separated path, locale, reason, status, timestamp, value', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS, value: 35000 },
      { path: 'b.mp3', locale: 'en', reason: ProblemClipReason.LONG,     status: 'WARN',     timestamp: TS, value: 20000 },
      { path: 'c.mp3', locale: 'en', reason: ProblemClipReason.FAILED_DOWNLOAD, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClipRows()(makeEnv({ problemClips: pc }))()
    const [, ...rows] = mockRedis.rpush.mock.calls[0]
    expect(rows).toEqual([
      `a.mp3\ten\tTOO_LONG\tEXCLUDED\t${TS}\t35000`,
      `b.mp3\ten\tLONG\tWARN\t${TS}\t20000`,
      `c.mp3\ten\tFAILED_DOWNLOAD\tEXCLUDED\t${TS}\t`,
    ])
  })

  it('sets a TTL on the Redis key', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClipRows()(makeEnv({ problemClips: pc }))()
    expect(mockRedis.expire).toHaveBeenCalledTimes(1)
    const [key, ttl] = mockRedis.expire.mock.calls[0]
    expect(key).toBe('scripted:log:problem-clips:cv-corpus-25.0-2026-03-06')
    expect(ttl).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// runFilterProblemClips
// ---------------------------------------------------------------------------

describe('runFilterProblemClips', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filter-test-'))
    fs.mkdirSync(path.join(tmpDir, 'en'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const writeDurations = (rows: Array<[string, number]>) => {
    const header = 'clip\tduration[ms]'
    const data = rows.map(([c, d]) => `${c}\t${d}`).join('\n')
    fs.writeFileSync(path.join(tmpDir, 'en', 'clip_durations.tsv'), `${header}\n${data}\n`, 'utf-8')
  }

  const writeClipsTsv = (clips: string[]) => {
    const header = 'client_id\tpath\tsentence_id\tsentence\tsentence_domain\tup_votes\tdown_votes\tage\tgender\taccents\tvariant\tlocale\tsegment'
    const rows = clips.map(c => `hash\t${c}\tsid\ttext\t\t1\t0\t\t\t\t\ten\t`)
    fs.writeFileSync(
      path.join(tmpDir, 'en', 'clips.tsv'),
      [header, ...rows].join('\n') + '\n',
      'utf-8',
    )
  }

  it('runs filtering for delta releases (NOT a pass-through)', async () => {
    writeDurations([
      ['too-long.mp3', 35000],  // EXCLUDED
      ['normal.mp3', 5000],
    ])
    const env = makeEnv({ type: 'delta', problemClips: [] }, tmpDir)
    const result = await runFilterProblemClips(40000)(env)()
    // TOO_LONG duration is subtracted → 40000 - 35000 = 5000
    expect(result).toEqual({ _tag: 'Right', right: 5000 })
    expect(env.problemClips).toHaveLength(1)
    expect(env.problemClips[0]).toMatchObject({ path: 'too-long.mp3', reason: 'TOO_LONG', status: 'EXCLUDED' })
  })

  it('passes rawDurationInMs through unchanged for statistics releases', async () => {
    const env = makeEnv({ type: 'statistics' }, tmpDir)
    const result = await runFilterProblemClips(99999)(env)()
    expect(result).toEqual({ _tag: 'Right', right: 99999 })
  })

  it('returns rawDurationInMs unchanged for a variants release without clip_durations.tsv', async () => {
    const env = makeEnv({ type: 'variants', problemClips: [] }, tmpDir)
    // Without clip_durations.tsv, returns rawDurationInMs unchanged (but still runs)
    const result = await runFilterProblemClips(50000)(env)()
    expect(result).toEqual({ _tag: 'Right', right: 50000 })
  })

  it('returns rawDurationInMs unchanged when clip_durations.tsv is absent', async () => {
    const env = makeEnv({}, tmpDir)
    const result = await runFilterProblemClips(50000)(env)()
    expect(result).toEqual({ _tag: 'Right', right: 50000 })
  })

  it('classifies DURATION_ZERO clips as EXCLUDED', async () => {
    writeDurations([['a.mp3', 0]])
    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(0)(env)()
    expect(env.problemClips).toEqual([
      expect.objectContaining({
        path: 'a.mp3',
        locale: 'en',
        reason: 'DURATION_ZERO',
        status: 'EXCLUDED',
        timestamp: expect.any(String),
        value: 0,
      }),
    ])
  })

  it('classifies TOO_LONG clips (> 30 s) as EXCLUDED and subtracts their duration', async () => {
    writeDurations([['long.mp3', 35000]])
    const env = makeEnv({ problemClips: [] }, tmpDir)
    const result = await runFilterProblemClips(100000)(env)()
    expect(result).toEqual({ _tag: 'Right', right: 65000 }) // 100000 - 35000
    expect(env.problemClips[0]).toMatchObject({
      path: 'long.mp3',
      reason: 'TOO_LONG',
      status: 'EXCLUDED',
      timestamp: expect.any(String),
      value: 35000,
    })
  })

  it('classifies LONG clips (17 s < duration <= 30 s) as WARN and keeps duration', async () => {
    writeDurations([['long-warn.mp3', 20000]])
    const env = makeEnv({ problemClips: [] }, tmpDir)
    const result = await runFilterProblemClips(100000)(env)()
    expect(result).toEqual({ _tag: 'Right', right: 100000 }) // unchanged
    expect(env.problemClips[0]).toMatchObject({
      path: 'long-warn.mp3',
      reason: 'LONG',
      status: 'WARN',
      timestamp: expect.any(String),
      value: 20000,
    })
  })

  it('classifies TOO_SHORT clips (0 < duration < 500 ms) as WARN and keeps duration', async () => {
    writeDurations([['short.mp3', 200]])
    const env = makeEnv({ problemClips: [] }, tmpDir)
    const result = await runFilterProblemClips(100000)(env)()
    expect(result).toEqual({ _tag: 'Right', right: 100000 }) // unchanged
    expect(env.problemClips[0]).toMatchObject({
      path: 'short.mp3',
      reason: 'TOO_SHORT',
      status: 'WARN',
      timestamp: expect.any(String),
      value: 200,
    })
  })

  it('does not classify clips within normal range', async () => {
    writeDurations([['normal.mp3', 5000]])
    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(100000)(env)()
    expect(env.problemClips).toHaveLength(0)
  })

  it('removes only EXCLUDED clips from clips.tsv; WARN clips are kept', async () => {
    writeDurations([
      ['too-long.mp3', 35000],   // EXCLUDED
      ['long-warn.mp3', 20000],  // WARN -- kept
      ['short-warn.mp3', 200],   // WARN -- kept
      ['normal.mp3', 5000],      // normal -- kept
    ])
    writeClipsTsv(['too-long.mp3', 'long-warn.mp3', 'short-warn.mp3', 'normal.mp3'])

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(200000)(env)()

    const clipsContent = fs.readFileSync(path.join(tmpDir, 'en', 'clips.tsv'), 'utf-8')
    expect(clipsContent).not.toContain('too-long.mp3')
    expect(clipsContent).toContain('long-warn.mp3')
    expect(clipsContent).toContain('short-warn.mp3')
    expect(clipsContent).toContain('normal.mp3')
  })

  // The file's mtime is set to the past first: a rewrite would move it to now.
  it('does not rewrite clips.tsv when there are no EXCLUDED clips', async () => {
    writeDurations([['normal.mp3', 5000]])
    writeClipsTsv(['normal.mp3'])
    const clipsPath = path.join(tmpDir, 'en', 'clips.tsv')
    const past = new Date('2020-01-01T00:00:00.000Z')
    fs.utimesSync(clipsPath, past, past)

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(30000)(env)()

    expect(fs.statSync(clipsPath).mtime.toISOString()).toBe(past.toISOString())
    expect(fs.existsSync(clipsPath + '.tmp')).toBe(false)
  })

  // Each side of each limit: which side is inclusive follows the constants.
  describe('duration boundaries', () => {
    const classify = async (durationMs: number) => {
      writeDurations([['edge.mp3', durationMs]])
      const env = makeEnv({ problemClips: [] }, tmpDir)
      await runFilterProblemClips(durationMs)(env)()
      return env.problemClips.map(pc => pc.reason)
    }

    it('flags a clip under the minimum duration as TOO_SHORT, not one at it', async () => {
      expect(MIN_AUDIO_DURATION_MS).toBe(500)
      expect(await classify(MIN_AUDIO_DURATION_MS - 1)).toEqual(['TOO_SHORT'])
      expect(await classify(MIN_AUDIO_DURATION_MS)).toEqual([])
    })

    it('flags a clip over the warn duration as LONG, not one at it', async () => {
      expect(CLIP_DURATION_WARN_MS).toBe(17_000)
      expect(await classify(CLIP_DURATION_WARN_MS)).toEqual([])
      expect(await classify(CLIP_DURATION_WARN_MS + 1)).toEqual(['LONG'])
    })

    it('excludes a clip over the maximum duration as TOO_LONG, not one at it', async () => {
      expect(MAX_AUDIO_DURATION_MS).toBe(30_000)
      expect(await classify(MAX_AUDIO_DURATION_MS)).toEqual(['LONG'])
      expect(await classify(MAX_AUDIO_DURATION_MS + 1)).toEqual(['TOO_LONG'])
    })
  })

  describe('a malformed duration', () => {
    const writeRawDurations = (rows: string[]) =>
      fs.writeFileSync(
        path.join(tmpDir, 'en', 'clip_durations.tsv'),
        ['clip\tduration[ms]', ...rows].join('\n') + '\n',
        'utf-8',
      )

    it('is neither DURATION_ZERO nor kept silently: it is warned about and not classified', async () => {
      writeRawDurations(['empty.mp3\t', 'text.mp3\tabc', 'ok.mp3\t5000'])
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const env = makeEnv({ problemClips: [] }, tmpDir)
      await runFilterProblemClips(5000)(env)()

      expect(env.problemClips).toEqual([])
      const warned = warn.mock.calls.map(c => String(c[1]))
      expect(warned.some(m => m.includes('empty.mp3'))).toBe(true)
      expect(warned.some(m => m.includes('text.mp3'))).toBe(true)
      warn.mockRestore()
    })

    it('stays in clip_durations.tsv as written when another clip is excluded', async () => {
      writeRawDurations(['text.mp3\tabc', 'ok.mp3\t5000', 'long.mp3\t40000'])
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const env = makeEnv({ problemClips: [] }, tmpDir)
      await runFilterProblemClips(45000)(env)()

      const rows = fs
        .readFileSync(path.join(tmpDir, 'en', 'clip_durations.tsv'), 'utf-8')
        .trim()
        .split('\n')
      expect(rows).toEqual(['clip\tduration[ms]', 'ok.mp3\t5000', 'text.mp3\tabc'])
      jest.restoreAllMocks()
    })
  })

  // ---------------------------------------------------------------------------
  // mp3 deletion + clip_durations.tsv rewrite
  // ---------------------------------------------------------------------------

  const writeClipFile = (clipName: string) => {
    const clipsDir = path.join(tmpDir, 'en', 'clips')
    fs.mkdirSync(clipsDir, { recursive: true })
    fs.writeFileSync(path.join(clipsDir, clipName), 'fake-audio', 'utf-8')
  }

  it('deletes excluded mp3 files from clips/', async () => {
    writeDurations([
      ['excluded.mp3', 35000],  // TOO_LONG -> EXCLUDED
      ['kept.mp3', 5000],
    ])
    writeClipFile('excluded.mp3')
    writeClipFile('kept.mp3')

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(40000)(env)()

    expect(fs.existsSync(path.join(tmpDir, 'en', 'clips', 'excluded.mp3'))).toBe(false)
    expect(fs.existsSync(path.join(tmpDir, 'en', 'clips', 'kept.mp3'))).toBe(true)
  })

  it('does not delete non-excluded mp3 files from clips/', async () => {
    writeDurations([
      ['warn.mp3', 20000],   // LONG -> WARN (not excluded)
      ['short.mp3', 200],    // TOO_SHORT -> WARN (not excluded)
      ['normal.mp3', 5000],
    ])
    writeClipFile('warn.mp3')
    writeClipFile('short.mp3')
    writeClipFile('normal.mp3')

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(100000)(env)()

    expect(fs.existsSync(path.join(tmpDir, 'en', 'clips', 'warn.mp3'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'en', 'clips', 'short.mp3'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'en', 'clips', 'normal.mp3'))).toBe(true)
  })

  it('rewrites clip_durations.tsv without EXCLUDED entries', async () => {
    writeDurations([
      ['excluded.mp3', 35000],  // TOO_LONG -> EXCLUDED
      ['normal.mp3', 5000],
    ])

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(40000)(env)()

    const content = fs.readFileSync(path.join(tmpDir, 'en', 'clip_durations.tsv'), 'utf-8')
    expect(content).not.toContain('excluded.mp3')
    expect(content).toContain('normal.mp3')
    expect(content).toContain('clip\tduration[ms]')  // header preserved
  })

  it('does not rewrite clip_durations.tsv when there are no EXCLUDED clips', async () => {
    writeDurations([['normal.mp3', 5000]])
    const durationsPath = path.join(tmpDir, 'en', 'clip_durations.tsv')
    const past = new Date('2020-01-01T00:00:00.000Z')
    fs.utimesSync(durationsPath, past, past)

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(5000)(env)()

    expect(fs.statSync(durationsPath).mtime.toISOString()).toBe(past.toISOString())
    expect(fs.existsSync(durationsPath + '.tmp')).toBe(false)
  })

  it('ENOENT during mp3 unlink is non-fatal (file already absent)', async () => {
    writeDurations([['missing.mp3', 35000]])  // TOO_LONG -> EXCLUDED, but file not on disk

    const env = makeEnv({ problemClips: [] }, tmpDir)
    // clips/ dir exists but missing.mp3 is not there -- should not throw
    fs.mkdirSync(path.join(tmpDir, 'en', 'clips'), { recursive: true })
    const result = await runFilterProblemClips(35000)(env)()
    expect(result).toEqual({ _tag: 'Right', right: 0 })
  })

  it('non-ENOENT errors during mp3 unlink propagate as Left', async () => {
    writeDurations([['bad.mp3', 35000]])  // TOO_LONG -> EXCLUDED
    writeClipFile('bad.mp3')

    // Make clips/ dir unwritable so unlink fails with EACCES
    const clipsDir = path.join(tmpDir, 'en', 'clips')
    fs.chmodSync(clipsDir, 0o444)

    const env = makeEnv({ problemClips: [] }, tmpDir)
    const result = await runFilterProblemClips(35000)(env)()

    // Restore permissions so afterEach cleanup can remove tmpDir
    fs.chmodSync(clipsDir, 0o755)

    expect(result).toMatchObject({ _tag: 'Left' })
  })
})

// ---------------------------------------------------------------------------
// readCarriedProblemClips
// ---------------------------------------------------------------------------

describe('readCarriedProblemClips', () => {
  const PREV = 'cv-corpus-27.0-2026-09-11'
  const row = (clip: string, reason: string, value: number | '') =>
    `${clip}\ten\t${reason}\tEXCLUDED\t${TS}\t${value}`

  const readLog = async (rows: string[]) => {
    ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => () => TE.right(true))
    ;(downloadFileFromBucket as jest.Mock).mockImplementation(
      () => (p: string) =>
        p === problemClipLogPath(PREV, 'en')
          ? TE.right(Buffer.from([PROBLEM_CLIPS_HEADER, ...rows].join('\n') + '\n', 'utf-8'))
          : TE.left(new Error('No such object')),
    )
    const result = await readCarriedProblemClips(PREV, 'en')()
    if (result._tag === 'Left' || result.right === null) throw new Error('log not read')
    return [...result.right.keys()].sort()
  }

  it('keeps TOO_LONG while the value is over the maximum duration, drops it when not', async () => {
    expect(
      await readLog([
        row('over.mp3', 'TOO_LONG', MAX_AUDIO_DURATION_MS + 1),
        row('at.mp3', 'TOO_LONG', MAX_AUDIO_DURATION_MS),
        row('within.mp3', 'TOO_LONG', 25_000),
      ]),
    ).toEqual(['over.mp3'])
  })

  // The webapp serves a clip of 256 bytes or more: 255 is too small, 256 is not.
  it('keeps TOO_SMALL while the value is under the size limit, drops it at or over', async () => {
    expect(MIN_AUDIO_SIZE_BYTES).toBe(256)
    expect(
      await readLog([
        row('at.mp3', 'TOO_SMALL', MIN_AUDIO_SIZE_BYTES),
        row('under.mp3', 'TOO_SMALL', MIN_AUDIO_SIZE_BYTES - 1),
        row('over.mp3', 'TOO_SMALL', MIN_AUDIO_SIZE_BYTES + 1),
      ]),
    ).toEqual(['under.mp3'])
  })

  it('keeps DURATION_ZERO whatever its value', async () => {
    expect(await readLog([row('zero.mp3', 'DURATION_ZERO', 0), row('none.mp3', 'DURATION_ZERO', '')])).toEqual([
      'none.mp3',
      'zero.mp3',
    ])
  })
})
