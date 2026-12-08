import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inputs-cutoff-'))

jest.mock('../../infrastructure/redis')
jest.mock('../../infrastructure/queue')
jest.mock('../../infrastructure/storage')
jest.mock('../../infrastructure/database')
jest.mock('../../config', () => ({
  ...jest.requireActual('../../config'),
  getTmpDir: () => tmpDir,
}))

import { query, streamingQuery } from '../../infrastructure/database'
import { fetchAllClipsPipeline } from '../clips'
import { runFetchSentencesForLocale } from '../sentences'
import { AppEnv } from '../../types'

const mockQuery = query as jest.Mock
const mockStreamingQuery = streamingQuery as jest.Mock

const from = '2026-09-12 00:00:00'
const until = '2026-12-04 23:59:59'
const locale = 'cy'
const license = 'NOODL'

type Binding = { before: string; after: string; value: unknown }

// Pairs each placeholder with the SQL text around it, comments dropped and whitespace collapsed.
const bindings = (sql: string, params: unknown[]): Binding[] => {
  const segments = sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').split('?')
  expect(segments.length - 1).toBe(params.length)
  return params.map((value, i) => ({
    before: segments[i].slice(-60),
    after: segments[i + 1].slice(0, 20),
    value,
  }))
}

// The columns bound by `<column> <= ?`, in query order, each with its value.
const upperBounds = (list: Binding[]): Array<[string, unknown]> =>
  list
    .filter(b => / <= $/.test(b.before))
    .map(b => [b.before.match(/([\w.]+) <= $/)?.[1] ?? '', b.value])

const valuesOf = (list: Binding[], before: RegExp): unknown[] =>
  list.filter(b => before.test(b.before)).map(b => b.value)

const licenceValues = (list: Binding[]): unknown[] =>
  list
    .filter(b => /^ IS (NOT )?NULL/.test(b.after) || /term_name = $/.test(b.before))
    .map(b => b.value)

const makeEnv = (): AppEnv => ({
  type: 'full',
  from,
  until,
  releaseName: 'cv-corpus-28.0-2026-12-04',
  languages: [locale],
  locale,
  license,
  releaseDirPath: tmpDir,
  clipsDirPath: path.join(tmpDir, locale, 'clips'),
  releaseTarballsDirPath: path.join(tmpDir, 'tarballs'),
  uploadPath: '',
  problemClips: [],
  clipCount: 0,
  startTimestamp: new Date().toISOString(),
})

beforeEach(() => {
  mockQuery.mockReset()
  mockStreamingQuery.mockReset()
  mockStreamingQuery.mockImplementation(() => ({
    conn: { end: (done: (err?: Error) => void) => done() },
    stream: Readable.from([]),
  }))
  fs.mkdirSync(path.join(tmpDir, locale), { recursive: true })
})

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

// The cut-off bounds the inputs that carry a time: votes, sentences and sentence votes, each
// by its created_at. Columns without a time
// (is_validated, is_used, clips_count, accents, variants, demographics, sentence domains,
// segments) are read as they are when the query runs.
describe('inputs with a created_at are read only up to the cut-off', () => {
  it('clip query: the clips of the window, their votes up to the cut-off', async () => {
    const env = makeEnv()
    const result = await fetchAllClipsPipeline(locale, from, until, env.clipsDirPath, tmpDir, [], license)()

    expect(result._tag).toBe('Right')
    expect(fs.existsSync(path.join(tmpDir, `${locale}_clips.tsv`))).toBe(true)
    const [sql, params] = mockStreamingQuery.mock.calls[0]
    const list = bindings(sql, params)
    expect(upperBounds(list)).toEqual([['v.created_at', until]])
    const window = list.findIndex(b => /clips\.created_at BETWEEN $/.test(b.before))
    expect(list.slice(window, window + 2).map(b => [b.before.slice(-8), b.value])).toEqual([
      ['BETWEEN ', from],
      [' AND ', until],
    ])
    expect(valuesOf(list, /locales\.name = $/)).toEqual([locale])
    expect(licenceValues(list)).toEqual([license, license, license])
  })

  it('validated sentences: sentences up to the cut-off', async () => {
    const result = await runFetchSentencesForLocale()(makeEnv())()

    expect(result._tag).toBe('Right')

    const [sql, params] = mockStreamingQuery.mock.calls[0]
    expect(sql).toMatch(/s\.is_validated = 1/)
    const list = bindings(sql, params)
    expect(upperBounds(list)).toEqual([['s.created_at', until]])
    expect(valuesOf(list, /l\.name = $/)).toEqual([locale])
    expect(licenceValues(list)).toEqual([license, license, license])
  })

  it('unvalidated sentences: sentences and their votes up to the cut-off', async () => {
    const result = await runFetchSentencesForLocale()(makeEnv())()

    expect(result._tag).toBe('Right')

    const [sql, params] = mockStreamingQuery.mock.calls[1]
    expect(sql).toMatch(/s\.is_validated = 0/)
    const list = bindings(sql, params)
    expect(upperBounds(list)).toEqual([
      ['created_at', until],
      ['s.created_at', until],
    ])
    expect(sql.replace(/\s+/g, ' ')).toMatch(/FROM sentence_votes WHERE created_at <= \?/)
    expect(valuesOf(list, /l\.name = $/)).toEqual([locale])
    expect(licenceValues(list)).toEqual([license, license, license])
  })
})
