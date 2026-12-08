import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

import { either as E, taskEither as TE } from 'fp-ts'

let mockTmp = ''

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => mockTmp,
}))
jest.mock('../infrastructure/tar', () => ({
  ...jest.requireActual('../infrastructure/tar'),
  streamExtractTar: jest.fn(),
}))

import { fetchAllClipsPipeline } from './clips'
import { streamingQuery } from '../infrastructure/database'
import { streamExtractTar } from '../infrastructure/tar'
import {
  doesFileExistInBucket,
  downloadFileFromBucket,
  streamDownloadFileFromBucket,
} from '../infrastructure/storage'
import { ClipRow, ProblemClip } from '../types'
import { MIN_AUDIO_SIZE_BYTES } from '../config'

const PREV = 'cv-corpus-27.0-2026-09-11'
const DELTA = 'cv-corpus-28.0-delta-2026-12-04'
const PREV_LOG = `${PREV}/logs/problem-clips/cy.tsv`
const TS = '2026-09-12T20:59:34.953Z'

const file = (id: number) => `common_voice_cy_${id}.mp3`
const bucketPath = (id: number) => `cy/${id}.mp3`

// The clips in the database. 1 is in the previous archive; 2 to 6 are missing on disk.
const IDS = [1, 2, 3, 4, 5, 6]
const dbRow = (id: number): ClipRow => ({
  id: String(id),
  client_id: `speaker${id}`,
  path: bucketPath(id),
  sentence_id: 'sid',
  sentence: 'text',
  sentence_domain: '',
  up_votes: '2',
  down_votes: '0',
  age: '',
  gender: '',
  accents: '',
  variant: '',
  locale: 'cy',
  segment: '',
})

// 27.0's file for cy: two reasons found in the audio, one failed download, one warning
const PREV_FILE = [
  'path\tlocale\treason\tstatus\ttimestamp\tvalue',
  `${file(2)}\tcy\tTOO_SMALL\tEXCLUDED\t${TS}\t142`,
  `${file(3)}\tcy\tTOO_LONG\tEXCLUDED\t${TS}\t45000`,
  `${file(4)}\tcy\tFAILED_DOWNLOAD\tEXCLUDED\t${TS}\t`,
  `${file(1)}\tcy\tLONG\tWARN\t${TS}\t12000`,
].join('\n') + '\n'

// What storage holds for each clip asked: 4 is gone, 5 is empty, 6 is good audio
const STORAGE: Record<string, Buffer | undefined> = {
  [bucketPath(2)]: Buffer.alloc(0),
  [bucketPath(3)]: Buffer.alloc(1000),
  [bucketPath(5)]: Buffer.alloc(0),
  [bucketPath(6)]: Buffer.alloc(1000),
}

const build = async (
  prevFile: string | undefined,
  { license, prev = PREV }: { license?: string; prev?: string } = {},
) => {
  const releaseDirPath = path.join(mockTmp, 'release')
  const asked: string[] = []
  const logsAsked: string[] = []
  ;(downloadFileFromBucket as jest.Mock).mockReturnValue((p: string) => {
    if (p.includes('/logs/')) {
      logsAsked.push(p)
      return p === PREV_LOG && prevFile !== undefined
        ? TE.right(Buffer.from(prevFile))
        : TE.left(new Error('No such object'))
    }
    asked.push(p)
    return STORAGE[p] ? TE.right(STORAGE[p]) : TE.left(new Error('No such object'))
  })
  // Both the previous archive and the delta are found; the previous one holds clip 1
  ;(doesFileExistInBucket as jest.Mock).mockReturnValue(() => TE.right(true))
  ;(streamDownloadFileFromBucket as jest.Mock).mockReturnValue(() => Readable.from([]))
  ;(streamExtractTar as jest.Mock).mockImplementation((_input: Readable, outDir: string) => async () => {
    fs.mkdirSync(path.join(outDir, 'cy', 'clips'), { recursive: true })
    fs.writeFileSync(path.join(outDir, 'cy', 'clips', file(1)), Buffer.alloc(1000))
    return E.right(undefined)
  })
  ;(streamingQuery as jest.Mock).mockReturnValue({
    conn: { end: (cb: (err?: Error) => void) => cb() },
    stream: Readable.from(IDS.map(dbRow)),
  })

  const problemClips: ProblemClip[] = []
  const result = await fetchAllClipsPipeline(
    'cy',
    '2000-01-01 00:00:00',
    '2026-12-04 00:00:00',
    path.join(releaseDirPath, 'cy', 'clips'),
    releaseDirPath,
    problemClips,
    license,
    prev,
    DELTA,
  )()
  expect(E.isRight(result)).toBe(true)

  const shipped = fs
    .readFileSync(path.join(releaseDirPath, 'cy', 'clips.tsv'), 'utf-8')
    .trimEnd()
    .split('\n')
    .slice(1)
    .map(line => line.split('\t')[1])
  const reasons = Object.fromEntries(
    problemClips.map(pc => [pc.path, [pc.reason, pc.value]]),
  )
  return { asked: asked.sort(), logsAsked, shipped, reasons, logged: problemClips.length }
}

describe('fetchAllClipsPipeline: the reason of a clip missing on disk', () => {
  beforeEach(() => {
    mockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'problem-clip-carry-'))
  })
  afterEach(() => fs.rmSync(mockTmp, { recursive: true, force: true }))

  it("keeps the previous release's audio reasons and asks storage for the rest", async () => {
    const { asked, shipped, reasons, logged } = await build(PREV_FILE)

    // 2 and 3 keep their reason with no request; 4 (failed before), 5 and 6 (new) are asked
    expect(asked).toEqual([bucketPath(4), bucketPath(5), bucketPath(6)])
    expect(reasons).toEqual({
      [file(2)]: ['TOO_SMALL', 142],
      [file(3)]: ['TOO_LONG', 45000],
      [file(4)]: ['FAILED_DOWNLOAD', undefined],
      [file(5)]: ['TOO_SMALL', 0],
    })
    // each logged once
    expect(logged).toBe(4)
    // the good clip storage served ships with the one from the previous archive
    expect(shipped).toEqual([file(1), file(6)])
  })

  it('asks storage for every missing clip when the previous release has no file', async () => {
    const { asked, shipped, reasons } = await build(undefined)

    expect(asked).toEqual([2, 3, 4, 5, 6].map(bucketPath))
    expect(reasons).toEqual({
      [file(2)]: ['TOO_SMALL', 0],
      [file(4)]: ['FAILED_DOWNLOAD', undefined],
      [file(5)]: ['TOO_SMALL', 0],
    })
    // 3 is good audio in this storage; its length is the duration filter's later
    expect(shipped).toEqual([file(1), file(3), file(6)])
  })

  it('ships a clip on disk and logs no carried reason for it', async () => {
    const withOnDisk = PREV_FILE + `${file(1)}\tcy\tTOO_SMALL\tEXCLUDED\t${TS}\t142\n`
    const { shipped, reasons } = await build(withOnDisk)

    expect(shipped).toContain(file(1))
    expect(reasons[file(1)]).toBeUndefined()
  })

  // The carry keeps the same ones (problemClips.test.ts): at or below the minimum size
  it('excludes a stored clip at the size limit and ships one just above it', async () => {
    const before = { five: STORAGE[bucketPath(5)], six: STORAGE[bucketPath(6)] }
    STORAGE[bucketPath(5)] = Buffer.alloc(MIN_AUDIO_SIZE_BYTES)
    STORAGE[bucketPath(6)] = Buffer.alloc(MIN_AUDIO_SIZE_BYTES + 1)
    try {
      const { shipped, reasons } = await build(undefined)

      expect(reasons[file(5)]).toEqual(['TOO_SMALL', MIN_AUDIO_SIZE_BYTES])
      expect(reasons[file(6)]).toBeUndefined()
      expect(shipped).toContain(file(6))
    } finally {
      STORAGE[bucketPath(5)] = before.five
      STORAGE[bucketPath(6)] = before.six
    }
  })

  // The writer names it by the licensed release and the licence (problemClips.test.ts)
  it("reads a licensed archive's file by the licensed release and the licence", async () => {
    const { logsAsked } = await build(undefined, { license: 'CC-BY 4.0', prev: `${PREV}-licensed` })

    expect(logsAsked).toEqual([`${PREV}-licensed/logs/problem-clips/cy-CC-BY_4.0.tsv`])
  })
})
