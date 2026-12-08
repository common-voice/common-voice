import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-baseline-'))

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')
jest.mock('../infrastructure/tar', () => ({ streamExtractTar: jest.fn() }))
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => tmpDir,
}))

import { either as E, taskEither as TE } from 'fp-ts'
import { streamingQuery } from '../infrastructure/database'
import {
  doesFileExistInBucket,
  downloadFileFromBucket,
  streamDownloadFileFromBucket,
  uploadToBucket,
} from '../infrastructure/storage'
import { streamExtractTar } from '../infrastructure/tar'
import { fetchAllClipsPipeline } from './clips'
import { PROBLEM_CLIPS_HEADER, problemClipLogPath, runUploadProblemClipLog } from './problemClips'
import { AppEnv, ProblemClip, ProblemClipReason } from '../types'

const LOCALE = 'rw'
const PREV = 'cv-corpus-27.0-2026-09-11'
const DELTA = 'cv-corpus-28.0-delta-2026-12-04'
const file = (id: string) => `common_voice_${LOCALE}_${id}.mp3`
const key = (id: string) => `speaker/${id}.mp3`
const AUDIO = Buffer.alloc(4096, 1)

// The clip query returns six clips:
//   1 is in the previous release, 2 in the delta;
//   3 and 4 were excluded by an earlier build (empty file, too long);
//   5 an earlier build could not find in storage;
//   6 has no row in the earlier log.
const IDS = ['1', '2', '3', '4', '5', '6']
const ROWS = IDS.map(id => ({
  id,
  client_id: 'c',
  path: key(id),
  sentence_id: 's',
  sentence: 'hello',
  sentence_domain: '',
  up_votes: 2,
  down_votes: 0,
  age: '',
  gender: '',
  accents: '',
  variant: '',
  locale: LOCALE,
  segment: '',
}))

const BASELINE = [
  PROBLEM_CLIPS_HEADER,
  `${file('3')}\t${LOCALE}\tTOO_SMALL\tEXCLUDED\t2026-09-12T10:00:00.000Z\t0`,
  `${file('4')}\t${LOCALE}\tTOO_LONG\tEXCLUDED\t2026-09-12T10:00:00.000Z\t45000`,
  `${file('5')}\t${LOCALE}\tFAILED_DOWNLOAD\tEXCLUDED\t2026-09-12T10:00:00.000Z\t`,
].join('\n') + '\n'

// Storage: clip 6 is readable audio; clip 5 is not in storage; 3 and 4 would
// still be there, but carrying their reason must not fetch them.
const storageClips: Record<string, Buffer> = {
  [key('3')]: Buffer.alloc(0),
  [key('4')]: AUDIO,
  [key('6')]: AUDIO,
}

const releaseDirPath = path.join(tmpDir, 'release')
const clipsDirPath = path.join(releaseDirPath, LOCALE, 'clips')

// The clips asked for in storage.
let requested: string[] = []

const setUp = (baseline: string | null) => {
  requested = []
  ;(streamingQuery as jest.Mock).mockImplementation(() => ({
    conn: { end: (cb: (err?: Error) => void) => cb() },
    stream: Readable.from(ROWS.map(r => ({ ...r }))),
  }))
  ;(streamDownloadFileFromBucket as jest.Mock).mockImplementation(() => (p: string) => p)
  // Extracting an archive puts its clips on disk.
  ;(streamExtractTar as jest.Mock).mockImplementation((archive: string) => async () => {
    fs.mkdirSync(clipsDirPath, { recursive: true })
    fs.writeFileSync(path.join(clipsDirPath, file(archive.includes('delta') ? '2' : '1')), AUDIO)
    return E.right(undefined)
  })
  ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => (p: string) =>
    TE.right(p.endsWith('.tar.gz') || (baseline !== null && p === problemClipLogPath(PREV, LOCALE))),
  )
  ;(downloadFileFromBucket as jest.Mock).mockImplementation(() => (p: string) => {
    if (p === problemClipLogPath(PREV, LOCALE) && baseline !== null) {
      return TE.right(Buffer.from(baseline, 'utf-8'))
    }
    requested.push(p)
    // A missing object: @google-cloud/storage rejects with the HTTP status as the code.
    return p in storageClips
      ? TE.right(storageClips[p])
      : TE.left(Object.assign(new Error('No such object'), { code: 404 }))
  })
}

const fetched = () => [...requested].sort()

const run = async () => {
  const problemClips: ProblemClip[] = []
  const result = await fetchAllClipsPipeline(
    LOCALE, '1970-01-01 00:00:00', '2026-12-04 23:59:59',
    clipsDirPath, releaseDirPath, problemClips, undefined, PREV, DELTA,
  )()
  expect(result._tag).toBe('Right')
  const reasons = Object.fromEntries(problemClips.map(pc => [pc.path, [pc.reason, pc.value]]))
  // A clip logged twice would hide in the object: the list is exact.
  expect(problemClips.map(pc => pc.path).sort()).toEqual(
    [...new Set(problemClips.map(pc => pc.path))].sort(),
  )
  const tsv = fs.readFileSync(path.join(releaseDirPath, LOCALE, 'clips.tsv'), 'utf-8')
  const shipped = tsv.trim().split('\n').slice(1).map(line => line.split('\t')[1]).sort()
  return { reasons, shipped }
}

afterEach(() => {
  jest.clearAllMocks()
  fs.rmSync(releaseDirPath, { recursive: true, force: true })
})
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

// A build with the previous release and the delta finds clips missing from
// both archives: the clips an earlier build excluded.
describe('fetchAllClipsPipeline: clips missing from the previous release and the delta', () => {
  it('keeps the reason the previous release logged, without asking storage again', async () => {
    setUp(BASELINE)
    const { reasons } = await run()
    expect(reasons[file('3')]).toEqual([ProblemClipReason.TOO_SMALL, 0])
    expect(reasons[file('4')]).toEqual([ProblemClipReason.TOO_LONG, 45000])
    expect(fetched()).not.toContain(key('3'))
    expect(fetched()).not.toContain(key('4'))
  })

  it('checks storage for a clip logged as not found, and for a clip with no row', async () => {
    setUp(BASELINE)
    const { reasons, shipped } = await run()
    expect(fetched()).toEqual([key('5'), key('6')])
    expect(reasons[file('5')]).toEqual([ProblemClipReason.FAILED_DOWNLOAD, undefined])
    // Clip 6 is good audio: it ships.
    expect(reasons[file('6')]).toBeUndefined()
    expect(shipped).toEqual([file('1'), file('2'), file('6')])
  })

  it('asks storage again for a clip whose logged reason the current limits no longer give', async () => {
    // 25 s is within the maximum duration: the exclusion no longer holds.
    setUp(BASELINE.replace('45000', '25000'))
    const { reasons, shipped } = await run()
    expect(fetched()).toEqual([key('4'), key('5'), key('6')])
    expect(reasons[file('4')]).toBeUndefined()
    expect(shipped).toContain(file('4'))
  })

  it('checks storage for every missing clip when the previous release has no log', async () => {
    setUp(null)
    const { reasons, shipped } = await run()
    expect(fetched()).toEqual([key('3'), key('4'), key('5'), key('6')])
    expect(reasons[file('3')]?.[0]).toBe(ProblemClipReason.TOO_SMALL)
    expect(reasons[file('5')]?.[0]).toBe(ProblemClipReason.FAILED_DOWNLOAD)
    // Clip 4 is readable: it is on disk, and the duration filter decides on it.
    expect(shipped).toEqual([file('1'), file('2'), file('4'), file('6')])
  })
})

// Each language's log is the next release's source of reasons.
describe('runUploadProblemClipLog: the language\'s log for the next release', () => {
  const uploads = () =>
    (uploadToBucket as jest.Mock).mock.results.flatMap(r =>
      (r.value as jest.Mock).mock.calls.map((c, i) => {
        const data = (r.value as jest.Mock).mock.results[i].value as jest.Mock
        return { path: c[0] as string, data: data.mock.calls.map(d => String(d[0])) }
      }),
    )

  const env = (overrides: Partial<AppEnv>): AppEnv => ({
    type: 'full',
    from: '1970-01-01 00:00:00',
    until: '2026-12-04 23:59:59',
    releaseName: 'cv-corpus-28.0-2026-12-04',
    languages: [LOCALE],
    locale: LOCALE,
    releaseDirPath,
    clipsDirPath,
    releaseTarballsDirPath: path.join(releaseDirPath, 'tarballs'),
    uploadPath: '',
    problemClips: [],
    clipCount: 0,
    startTimestamp: '2026-12-05T00:00:00.000Z',
    ...overrides,
  })

  const tooLong: ProblemClip = {
    path: file('4'), locale: LOCALE, reason: ProblemClipReason.TOO_LONG,
    status: 'EXCLUDED', timestamp: '2026-12-05T01:00:00.000Z', value: 45000,
  }

  it('uploads the language\'s problem clips to <release>/logs/problem-clips/<locale>.tsv', async () => {
    await runUploadProblemClipLog()(env({ problemClips: [tooLong] }))()
    expect(uploads()).toEqual([{
      path: 'cv-corpus-28.0-2026-12-04/logs/problem-clips/rw.tsv',
      data: [`${PROBLEM_CLIPS_HEADER}\n${file('4')}\trw\tTOO_LONG\tEXCLUDED\t2026-12-05T01:00:00.000Z\t45000\n`],
    }])
  })

  it('uploads the header alone when the language has no problem clip', async () => {
    await runUploadProblemClipLog()(env({}))()
    expect(uploads()).toEqual([{
      path: 'cv-corpus-28.0-2026-12-04/logs/problem-clips/rw.tsv',
      data: [`${PROBLEM_CLIPS_HEADER}\n`],
    }])
  })

  it('names a licensed build\'s log by its licence, as its archive', () => {
    expect(problemClipLogPath('cv-corpus-28.0-2026-12-04-licensed', LOCALE, 'CC-BY 4.0')).toBe(
      'cv-corpus-28.0-2026-12-04-licensed/logs/problem-clips/rw-CC-BY_4.0.tsv',
    )
  })

  it('uploads a licensed build\'s log to <locale>-<licence>.tsv', async () => {
    await runUploadProblemClipLog()(
      env({
        releaseName: 'cv-corpus-28.0-2026-12-04-licensed',
        license: 'CC-BY 4.0',
        problemClips: [tooLong],
      }),
    )()
    expect(uploads().map(u => u.path)).toEqual([
      'cv-corpus-28.0-2026-12-04-licensed/logs/problem-clips/rw-CC-BY_4.0.tsv',
    ])
  })

  it('uploads a variant build\'s log, named by the variant\'s locale', async () => {
    await runUploadProblemClipLog()(
      env({
        type: 'variants',
        releaseName: 'cv-corpus-28.0-2026-12-04-variants',
        locale: 'rw-abc',
        problemClips: [tooLong],
      }),
    )()
    expect(uploads().map(u => u.path)).toEqual([
      'cv-corpus-28.0-2026-12-04-variants/logs/problem-clips/rw-abc.tsv',
    ])
  })

  it('uploads nothing for a delta: a full release carries the reasons', async () => {
    await runUploadProblemClipLog()(env({ type: 'delta', problemClips: [tooLong] }))()
    expect(uploads()).toEqual([])
  })

  it('uploads nothing for a statistics build', async () => {
    await runUploadProblemClipLog()(env({ type: 'statistics', problemClips: [tooLong] }))()
    expect(uploads()).toEqual([])
  })
})
