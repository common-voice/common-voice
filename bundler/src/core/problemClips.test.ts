import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/storage')

import { taskEither as TE } from 'fp-ts'
import { redisClient } from '../infrastructure/redis'
import { downloadFileFromBucket, uploadToBucket } from '../infrastructure/storage'
import {
  getDatasetBundlerBucketName,
  MAX_AUDIO_DURATION_MS,
  MIN_AUDIO_SIZE_BYTES,
} from '../config'

const mockRedis = redisClient as jest.Mocked<typeof redisClient>

import { AppEnv, ProblemClip, ProblemClipReason } from '../types'
import {
  readCarriedProblemClips,
  runFilterProblemClips,
  runPushProblemClips,
  runUploadProblemClips,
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
// runPushProblemClips
// ---------------------------------------------------------------------------

describe('runPushProblemClips', () => {
  beforeEach(() => {
    mockRedis.rpush.mockClear()
    mockRedis.expire.mockClear()
  })

  it('does not RPUSH when problemClips is empty', async () => {
    await runPushProblemClips()(makeEnv())()
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  it('does not RPUSH for delta releases (even with problem clips)', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClips()(makeEnv({ type: 'delta', problemClips: pc }))()
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  it('does not RPUSH for statistics releases (even with problem clips)', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_SHORT, status: 'WARN', timestamp: TS },
    ]
    await runPushProblemClips()(makeEnv({ type: 'statistics', problemClips: pc }))()
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  it('RPUSHes rows when problemClips is non-empty (full release)', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClips()(makeEnv({ problemClips: pc }))()
    expect(mockRedis.rpush).toHaveBeenCalledTimes(1)
  })

  // A variant is cut from the full archive: its clips are already in the full's report
  it('does not RPUSH for variant releases', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'cy-southwes', reason: ProblemClipReason.LONG, status: 'WARN', timestamp: TS },
    ]
    await runPushProblemClips()(makeEnv({ type: 'variants', problemClips: pc }))()
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  it('pushes the rows without uploading a file', async () => {
    ;(uploadToBucket as jest.Mock).mockClear()
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    const result = await runPushProblemClips()(makeEnv({ problemClips: pc }))()
    expect(result._tag).toBe('Right')
    expect(mockRedis.rpush).toHaveBeenCalledTimes(1)
    expect(uploadToBucket).not.toHaveBeenCalled()
  })

  it('RPUSHes to the correct Redis key for the release', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClips()(makeEnv({ problemClips: pc }))()
    const [key] = mockRedis.rpush.mock.calls[0]
    expect(key).toBe('scripted:log:problem-clips:cv-corpus-25.0-2026-03-06')
  })

  it('serialises each row as tab-separated path, locale, reason, status, timestamp, value', async () => {
    const pc: ProblemClip[] = [
      { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_LONG, status: 'EXCLUDED', timestamp: TS, value: 35000 },
      { path: 'b.mp3', locale: 'en', reason: ProblemClipReason.LONG,     status: 'WARN',     timestamp: TS, value: 20000 },
      { path: 'c.mp3', locale: 'en', reason: ProblemClipReason.FAILED_DOWNLOAD, status: 'EXCLUDED', timestamp: TS },
    ]
    await runPushProblemClips()(makeEnv({ problemClips: pc }))()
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
    await runPushProblemClips()(makeEnv({ problemClips: pc }))()
    expect(mockRedis.expire).toHaveBeenCalledTimes(1)
    const [key, ttl] = mockRedis.expire.mock.calls[0]
    expect(key).toBe('scripted:log:problem-clips:cv-corpus-25.0-2026-03-06')
    expect(ttl).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// runUploadProblemClips: the archive's problem-clip file, read by the next full build
// ---------------------------------------------------------------------------

describe('runUploadProblemClips: the problem-clip file', () => {
  let uploads: Record<string, string>
  beforeEach(() => {
    uploads = {}
    mockRedis.rpush.mockClear()
    ;(uploadToBucket as jest.Mock).mockImplementation((bucket: string) => (p: string) => (data: Buffer) => {
      uploads[`${bucket}:${p}`] = data.toString('utf-8')
      return TE.right(undefined)
    })
  })

  const BUCKET = getDatasetBundlerBucketName()

  const HEADER = 'path\tlocale\treason\tstatus\ttimestamp\tvalue'
  const pc: ProblemClip[] = [
    { path: 'a.mp3', locale: 'en', reason: ProblemClipReason.TOO_SMALL, status: 'EXCLUDED', timestamp: TS, value: 142 },
  ]

  it("uploads the rows to the release logs in the bundler's bucket, one file per language, and pushes none", async () => {
    const result = await runUploadProblemClips()(makeEnv({ problemClips: pc }))()

    expect(result._tag).toBe('Right')
    expect(uploads).toEqual({
      [`${BUCKET}:cv-corpus-25.0-2026-03-06/logs/problem-clips/en.tsv`]: `${HEADER}\na.mp3\ten\tTOO_SMALL\tEXCLUDED\t${TS}\t142\n`,
    })
    expect(mockRedis.rpush).not.toHaveBeenCalled()
  })

  // the next build tells "none" from "no file"
  it('uploads the header alone when there are none', async () => {
    await runUploadProblemClips()(makeEnv())()

    expect(uploads).toEqual({
      [`${BUCKET}:cv-corpus-25.0-2026-03-06/logs/problem-clips/en.tsv`]: `${HEADER}\n`,
    })
  })

  it("names a licensed archive's file by its licence", async () => {
    await runUploadProblemClips()(
      makeEnv({ releaseName: 'cv-corpus-25.0-2026-03-06-licensed', license: 'CC-BY 4.0', problemClips: pc }),
    )()

    expect(Object.keys(uploads)).toEqual([
      `${BUCKET}:cv-corpus-25.0-2026-03-06-licensed/logs/problem-clips/en-CC-BY_4.0.tsv`,
    ])
  })

  // No build reads a variant's file: the next full build reads the full archive's
  it('uploads no file for a variant', async () => {
    await runUploadProblemClips()(
      makeEnv({ type: 'variants', releaseName: 'cv-corpus-25.0-2026-03-06-variants', locale: 'cy-southwes', problemClips: pc }),
    )()

    expect(uploads).toEqual({})
  })

  it('uploads no file for a delta', async () => {
    await runUploadProblemClips()(makeEnv({ type: 'delta', problemClips: pc }))()

    expect(uploads).toEqual({})
  })

  it('fails the step when the upload fails', async () => {
    ;(uploadToBucket as jest.Mock).mockReturnValue(() => () => TE.left(new Error('503')))

    const result = await runUploadProblemClips()(makeEnv({ problemClips: pc }))()

    expect(result._tag).toBe('Left')
  })
})

// ---------------------------------------------------------------------------
// readCarriedProblemClips: a carried reason holds only while today's limit gives it
// ---------------------------------------------------------------------------

describe('readCarriedProblemClips', () => {
  const HEADER = 'path\tlocale\treason\tstatus\ttimestamp\tvalue'
  const row = (clip: string, reason: string, value: number | '') =>
    `${clip}\tcy\t${reason}\tEXCLUDED\t${TS}\t${value}`
  let asked: string[]

  const carriedFrom = async (rows: string[]) => {
    asked = []
    ;(downloadFileFromBucket as jest.Mock).mockImplementation((bucket: string) => (p: string) => {
      asked.push(`${bucket}:${p}`)
      return TE.right(Buffer.from([HEADER, ...rows].join('\n') + '\n'))
    })
    return [...(await readCarriedProblemClips('cv-corpus-27.0', 'cy')).keys()]
  }

  it("reads the previous release's file from the bundler's bucket", async () => {
    await carriedFrom([])
    expect(asked).toEqual([`${getDatasetBundlerBucketName()}:cv-corpus-27.0/logs/problem-clips/cy.tsv`])
  })

  // The download excludes a clip at or below the minimum size; the carry keeps the same ones
  it('keeps TOO_SMALL at the size limit and drops it above', async () => {
    const kept = await carriedFrom([
      row('at.mp3', 'TOO_SMALL', MIN_AUDIO_SIZE_BYTES),
      row('above.mp3', 'TOO_SMALL', MIN_AUDIO_SIZE_BYTES + 1),
    ])
    expect(kept).toEqual(['at.mp3'])
  })

  // The filter excludes a clip longer than the maximum; the carry keeps the same ones
  it('keeps TOO_LONG above the duration limit and drops it at the limit', async () => {
    const kept = await carriedFrom([
      row('above.mp3', 'TOO_LONG', MAX_AUDIO_DURATION_MS + 1),
      row('at.mp3', 'TOO_LONG', MAX_AUDIO_DURATION_MS),
    ])
    expect(kept).toEqual(['above.mp3'])
  })

  it('keeps DURATION_ZERO at 0 ms', async () => {
    expect(await carriedFrom([row('zero.mp3', 'DURATION_ZERO', 0)])).toEqual(['zero.mp3'])
  })

  // A row with no measurement cannot be judged again: storage is asked
  it('drops a row that has no value', async () => {
    const kept = await carriedFrom([
      row('long.mp3', 'TOO_LONG', ''),
      row('small.mp3', 'TOO_SMALL', ''),
      row('zero.mp3', 'DURATION_ZERO', 0),
    ])
    expect(kept).toEqual(['zero.mp3'])
  })

  it('drops a row whose reason has no rule, an object key included', async () => {
    const kept = await carriedFrom([
      row('proto.mp3', '__proto__', 0),
      row('ctor.mp3', 'constructor', 0),
      row('zero.mp3', 'DURATION_ZERO', 0),
    ])
    expect(kept).toEqual(['zero.mp3'])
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

  // The carry keeps the same ones (readCarriedProblemClips below): 0 ms, or past the maximum
  it('excludes 0 ms and a clip past the duration limit, and keeps one at the limit', async () => {
    writeDurations([
      ['zero.mp3', 0],
      ['at.mp3', MAX_AUDIO_DURATION_MS],
      ['above.mp3', MAX_AUDIO_DURATION_MS + 1],
    ])
    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(0)(env)()
    expect(
      env.problemClips.filter(pc => pc.status === 'EXCLUDED').map(pc => [pc.path, pc.reason]),
    ).toEqual([
      ['zero.mp3', 'DURATION_ZERO'],
      ['above.mp3', 'TOO_LONG'],
    ])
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

  it('does not rewrite clips.tsv when there are no EXCLUDED clips', async () => {
    writeDurations([['normal.mp3', 5000]])
    writeClipsTsv(['normal.mp3'])
    const originalMtime = fs.statSync(path.join(tmpDir, 'en', 'clips.tsv')).mtimeMs

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(30000)(env)()

    const newMtime = fs.statSync(path.join(tmpDir, 'en', 'clips.tsv')).mtimeMs
    expect(newMtime).toBe(originalMtime)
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
    const originalMtime = fs.statSync(path.join(tmpDir, 'en', 'clip_durations.tsv')).mtimeMs

    const env = makeEnv({ problemClips: [] }, tmpDir)
    await runFilterProblemClips(5000)(env)()

    const newMtime = fs.statSync(path.join(tmpDir, 'en', 'clip_durations.tsv')).mtimeMs
    expect(newMtime).toBe(originalMtime)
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
