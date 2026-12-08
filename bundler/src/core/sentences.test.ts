import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

jest.mock('../infrastructure/database')

import { runFetchSentencesForLocale } from './sentences'
import { streamingQuery } from '../infrastructure/database'
import { AppEnv } from '../types'
import { getQueriesDir } from '../config'
import { placeholderContexts } from '../test-helpers/sql'

const mockStreamingQuery = streamingQuery as jest.Mock

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sentences-binds-'))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

const env = {
  type: 'full',
  from: '2020-01-01 00:00:00',
  until: '2026-12-04 00:00:00',
  locale: 'oc',
  releaseDirPath: tmp,
} as AppEnv

// The text before each placeholder of a query, comments dropped and spaces folded
describe('the sentence queries: domain lists', () => {
  // An unordered list changes with the query plan, so a rebuild would not give the same file
  it.each(['getValidatedSentences.sql', 'getUnvalidatedSentences.sql'])(
    '%s lists each domain once, by name',
    file => {
      const sql = fs.readFileSync(path.join(getQueriesDir(), file), 'utf-8')
      const lists = sql.match(/GROUP_CONCAT\([^()]*\)/gi) ?? []
      expect(lists).toEqual(['GROUP_CONCAT(DISTINCT d.domain ORDER BY d.domain)'])
    },
  )

  // A sentence may have more than one metadata row: the lowest id with a variant decides
  it.each(['getValidatedSentences.sql', 'getUnvalidatedSentences.sql'])(
    "%s takes a sentence's variant from the first of its metadata rows by id",
    file => {
      const sql = fs.readFileSync(path.join(getQueriesDir(), file), 'utf-8').replace(/\s+/g, ' ')
      expect(sql).toContain('WHERE sm.sentence_id = s.id ORDER BY sm.id LIMIT 1')
    },
  )
})

describe('runFetchSentencesForLocale: the sentence query binds', () => {
  beforeAll(() => fs.mkdirSync(path.join(tmp, 'oc'), { recursive: true }))
  beforeEach(() => {
    mockStreamingQuery.mockReset()
    mockStreamingQuery.mockImplementation(() => ({
      conn: { end: (cb: (err?: Error) => void) => cb() },
      stream: Readable.from([]),
    }))
  })

  // Sentences and sentence votes created after the cut-off are left out; states changed in
  // place are read as at build time
  it('binds the cut-off at every created_at bound, and one value per placeholder', async () => {
    const result = await runFetchSentencesForLocale()(env)()
    expect(result._tag).toBe('Right')

    const calls = mockStreamingQuery.mock.calls
    expect(calls).toHaveLength(2)
    const bounds = calls.map(([sql, params]) => {
      const contexts = placeholderContexts(sql)
      expect(params).toHaveLength(contexts.length)
      return contexts.flatMap((before, i) =>
        /created_at <= $/i.test(before) ? [params[i]] : [],
      )
    })
    // validated: the sentences; unvalidated: the sentence votes and the sentences
    expect(bounds).toEqual([
      ['2026-12-04 00:00:00'],
      ['2026-12-04 00:00:00', '2026-12-04 00:00:00'],
    ])
  })

  it('binds the cut-off, the language and the licence, in placeholder order', async () => {
    const UNTIL = env.until
    await runFetchSentencesForLocale()(env)()
    await runFetchSentencesForLocale()({ ...env, license: 'CC-BY 4.0' })()

    expect(mockStreamingQuery.mock.calls.map(([, params]) => params)).toEqual([
      // validated, then unvalidated (sentence votes, then sentences); unlicensed
      [UNTIL, 'oc', null, null, null],
      [UNTIL, UNTIL, 'oc', null, null, null],
      // the same, for one licence
      [UNTIL, 'oc', 'CC-BY 4.0', 'CC-BY 4.0', 'CC-BY 4.0'],
      [UNTIL, UNTIL, 'oc', 'CC-BY 4.0', 'CC-BY 4.0', 'CC-BY 4.0'],
    ])
  })
})
