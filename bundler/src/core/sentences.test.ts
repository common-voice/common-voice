import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

jest.mock('../infrastructure/database')

import { streamingQuery } from '../infrastructure/database'
import { getQueriesDir } from '../config'
import { runFetchSentencesForLocale } from './sentences'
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentences-test-'))
  fs.mkdirSync(path.join(tmpDir, locale), { recursive: true })
  mockStreamingQuery.mockReset()
})

afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

describe('the sentence queries', () => {
  const readSql = (file: string) =>
    fs
      .readFileSync(path.join(getQueriesDir(), file), 'utf-8')
      .replace(/--[^\n]*/g, '')
      .replace(/\s+/g, ' ')

  // An unordered list changes with the query plan, and the clips.tsv list is ordered by domain.
  it.each(['getValidatedSentences.sql', 'getUnvalidatedSentences.sql'])(
    '%s orders every list it builds',
    file => {
      const lists = readSql(file).match(/GROUP_CONCAT\((?:[^()]|\([^()]*\))*\)/gi) ?? []
      expect(lists.length).toBeGreaterThan(0)
      for (const list of lists) expect(list).toMatch(/\bORDER BY d\.domain\b/i)
    },
  )

  // A sentence with two metadata rows must name the same variant on every run.
  it.each(['getValidatedSentences.sql', 'getUnvalidatedSentences.sql'])(
    '%s names the variant from the newest metadata row',
    file => {
      expect(readSql(file)).toMatch(
        /FROM sentence_metadata sm .*WHERE sm\.sentence_id = s\.id ORDER BY sm\.id DESC LIMIT 1\)/i,
      )
    },
  )

  // 2 approvals validate a sentence, so a sentence with 2 approvals is never rejected.
  it('marks a sentence rejected only with 2 or more down votes and fewer than 2 up votes', () => {
    expect(readSql('getUnvalidatedSentences.sql')).toMatch(
      /WHEN COALESCE\(vs\.down_votes, 0\) >= 2 AND COALESCE\(vs\.up_votes, 0\) < 2 THEN 'rejected'/i,
    )
  })
})

describe('runFetchSentencesForLocale', () => {
  it('writes the header line of a sentence file with no row', async () => {
    mockStreamingQuery.mockImplementation(() => ({ conn: makeConn(), stream: Readable.from([]) }))

    const result = await runFetchSentencesForLocale()(makeEnv())()

    expect(result._tag).toBe('Right')
    expect(fs.readFileSync(path.join(tmpDir, locale, 'validated_sentences.tsv'), 'utf-8')).toBe(
      'sentence_id\tsentence\tvariant\tsentence_domain\tsource\tis_used\tclips_count\n',
    )
    expect(fs.readFileSync(path.join(tmpDir, locale, 'unvalidated_sentences.tsv'), 'utf-8')).toBe(
      'sentence_id\tsentence\tvariant\tsentence_domain\tsource\tup_votes\tdown_votes\tstatus\n',
    )
  })

  it('closes the connection after the query ran', async () => {
    const conn = makeConn()
    mockStreamingQuery.mockImplementation(() => ({ conn, stream: Readable.from([]) }))

    await runFetchSentencesForLocale()(makeEnv())()

    expect(conn.end).toHaveBeenCalledTimes(2)
  })

  it('closes the connection when the stream fails', async () => {
    const conn = makeConn()
    const failing = new Readable({
      objectMode: true,
      read() {
        this.destroy(new Error('connection lost'))
      },
    })
    mockStreamingQuery.mockImplementation(() => ({ conn, stream: failing }))

    const result = await runFetchSentencesForLocale()(makeEnv())()

    expect(result._tag).toBe('Left')
    expect(conn.destroy).toHaveBeenCalledTimes(1)
  })
})
