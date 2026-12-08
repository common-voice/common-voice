import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

jest.mock('../infrastructure/database')

import { streamingQuery } from '../infrastructure/database'
import { runReportedSentences } from './reportedSentences'
import { AppEnv } from '../types'

const mockStreamingQuery = streamingQuery as jest.Mock

const locale = 'cy'
let tmpDir: string

const makeEnv = (): AppEnv => ({
  type: 'full',
  from: '2026-09-12 00:00:00',
  until: '2026-12-04 23:59:59',
  releaseName: 'cv-corpus-28.0-2026-12-04',
  languages: [locale],
  locale,
  releaseDirPath: tmpDir,
  clipsDirPath: path.join(tmpDir, locale, 'clips'),
  releaseTarballsDirPath: path.join(tmpDir, 'tarballs'),
  uploadPath: '',
  problemClips: [],
  clipCount: 0,
  startTimestamp: new Date().toISOString(),
})

const makeConn = () => ({
  end: jest.fn((done: (err?: Error) => void) => done()),
  destroy: jest.fn(),
})

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reported-test-'))
  fs.mkdirSync(path.join(tmpDir, locale), { recursive: true })
  mockStreamingQuery.mockReset()
})

afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

describe('runReportedSentences', () => {
  it('writes reported.tsv and closes the connection', async () => {
    const conn = makeConn()
    const row = { sentence_id: 's1', sentence: 'a\tb', locale, reason: 'offensive\nlanguage' }
    mockStreamingQuery.mockImplementation(() => ({ conn, stream: Readable.from([row]) }))

    const result = await runReportedSentences()(makeEnv())()

    expect(result._tag).toBe('Right')
    expect(fs.readFileSync(path.join(tmpDir, locale, 'reported.tsv'), 'utf-8')).toBe(
      'sentence_id\tsentence\tlocale\treason\ns1\ta b\tcy\toffensive language\n',
    )
    expect(conn.end).toHaveBeenCalledTimes(1)
    expect(conn.destroy).not.toHaveBeenCalled()
  })

  it('fails and drops the connection when the query stream fails', async () => {
    const conn = makeConn()
    const stream = new Readable({
      objectMode: true,
      read() {
        this.destroy(new Error('Lost connection to MySQL server during query'))
      },
    })
    mockStreamingQuery.mockImplementation(() => ({ conn, stream }))

    let timer: NodeJS.Timeout | undefined
    let result: unknown
    try {
      result = await Promise.race([
        runReportedSentences()(makeEnv())(),
        new Promise(resolve => {
          timer = setTimeout(() => resolve('still pending'), 2000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }

    expect(result).toEqual({
      _tag: 'Left',
      left: Error('Error: Lost connection to MySQL server during query'),
    })
    expect(conn.destroy).toHaveBeenCalledTimes(1)
    expect(conn.end).not.toHaveBeenCalled()
  })
})
