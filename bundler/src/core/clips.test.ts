import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')

import { TSV_COLUMNS, fetchAllClipsPipeline, logError } from './clips'
import { hashClientId } from './clients'
import { getQueriesDir } from '../config'
import { streamingQuery } from '../infrastructure/database'
import { placeholderContexts } from '../test-helpers/sql'

// The text before each placeholder of a query, comments dropped and spaces folded
describe('fetchAllClipsPipeline: the clip query binds', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clips-binds-'))
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

  // Votes cast after the cut-off are left out of the counts and the bucket
  it('binds the cut-off at every created_at bound, and one value per placeholder', async () => {
    const mockStreamingQuery = streamingQuery as jest.Mock
    mockStreamingQuery.mockReset()
    mockStreamingQuery.mockImplementation(() => {
      throw new Error('stop after the binds')
    })

    await fetchAllClipsPipeline(
      'oc',
      '2026-01-01 00:00:00',
      '2026-12-04 00:00:00',
      path.join(tmp, 'clips'),
      tmp,
      [],
    )()

    const [sql, params] = mockStreamingQuery.mock.calls[0]
    const contexts = placeholderContexts(sql)
    expect(params).toHaveLength(contexts.length)
    contexts.forEach((before, i) => {
      if (/created_at <= $/i.test(before)) {
        expect(params[i]).toBe('2026-12-04 00:00:00')
      }
    })
    expect(contexts.filter(c => /v\.created_at <= $/i.test(c))).toHaveLength(1)
    // the vote cut-off, the clip window, the language, the licence three times
    expect(params).toEqual([
      '2026-12-04 00:00:00',
      '2026-01-01 00:00:00',
      '2026-12-04 00:00:00',
      'oc',
      null,
      null,
      null,
    ])
  })
})

// ---------------------------------------------------------------------------
// bundleLocale.sql -- the clip query
// ---------------------------------------------------------------------------

describe('bundleLocale.sql', () => {
  const sql = fs
    .readFileSync(path.join(getQueriesDir(), 'bundleLocale.sql'), 'utf-8')
    .replace(/--.*$/gm, '')
    .replace(/\s+/g, ' ')

  // Each clip's votes are counted on their own, so a join that returns several rows per
  // clip (a speaker's accents, a sentence's terms) does not repeat them
  it('counts the votes of each clip apart from the other joins', () => {
    expect(sql).not.toMatch(/\bJOIN votes\b/i)
    expect(sql).toMatch(
      /JOIN LATERAL \( SELECT COALESCE\(SUM\(v\.is_valid\), 0\) AS up_votes, COALESCE\(SUM\(NOT v\.is_valid\), 0\) AS down_votes FROM votes v WHERE v\.clip_id = clips\.id AND v\.created_at <= \? \) clip_votes ON TRUE/i,
    )
  })

  it('joins no accent rows outside the accent list', () => {
    expect(sql).not.toMatch(/\bJOIN user_client_accents accents\b/i)
  })

  // A derived table that groups is built over the whole table, for every language: 37 s of a
  // 38 s query for a 453-clip language
  it('joins no grouped derived table', () => {
    const derived = sql.split(/\bJOIN (?:LATERAL )?\(/i).slice(1).map(body => {
      let depth = 1
      let end = 0
      while (depth > 0 && end < body.length) {
        if (body[end] === '(') depth++
        if (body[end] === ')') depth--
        end++
      }
      return body.slice(0, end - 1)
    })
    expect(derived.length).toBeGreaterThan(0)
    for (const body of derived) {
      expect(body).not.toMatch(/\b(GROUP BY|GROUP_CONCAT)\b/i)
    }
  })

  // An unordered list changes with the query plan, so a rebuild would not give the same file
  it('orders every list it builds', () => {
    const lists = sql.match(/GROUP_CONCAT\([^()]*\)/gi) ?? []
    expect(lists).toHaveLength(2)
    for (const list of lists) {
      expect(list).toMatch(/\bORDER BY\b/i)
    }
  })

  // sentence_domains holds copies of a row, so a clip listed general,general,general and the
  // stats counted each copy
  it('lists each domain of the sentence once', () => {
    expect(sql).toMatch(/GROUP_CONCAT\(DISTINCT d\.domain ORDER BY d\.domain\)/i)
  })

  // The segment comes from the Target Segments taxonomy, never another term such as a licence
  it('takes the segment from the Target Segments taxonomy only', () => {
    expect(sql).toMatch(
      /SELECT MIN\(tt\.term_name\)[^()]*WHERE te\.sentence_id = clips\.original_sentence_id AND tx\.tax_name = 'Target Segments' \), ''\) AS segment/i,
    )
  })
})

describe('the clip queries', () => {
  // Only bundleLocale.sql is read; the others carried the same vote count
  it.each(['deltaBundleLocale.sql', 'fyNl2021-02.sql', 'singleWord.sql'])(
    '%s is gone',
    file => {
      expect(fs.existsSync(path.join(getQueriesDir(), file))).toBe(false)
    },
  )
})

// ---------------------------------------------------------------------------
// TSV_COLUMNS
// ---------------------------------------------------------------------------

describe('TSV_COLUMNS', () => {
  it('is an array of 13 column names', () => {
    expect(TSV_COLUMNS).toHaveLength(13)
  })

  it('starts with client_id', () => {
    expect(TSV_COLUMNS[0]).toBe('client_id')
  })

  it('includes path', () => {
    expect(TSV_COLUMNS).toContain('path')
  })

  it('includes all expected columns', () => {
    const expected = [
      'client_id', 'path', 'sentence_id', 'sentence', 'sentence_domain',
      'up_votes', 'down_votes', 'age', 'gender', 'accents', 'variant',
      'locale', 'segment',
    ]
    expect([...TSV_COLUMNS]).toEqual(expected)
  })

  it('has no duplicates', () => {
    expect(new Set(TSV_COLUMNS).size).toBe(TSV_COLUMNS.length)
  })
})

// ---------------------------------------------------------------------------
// hashClientId
// ---------------------------------------------------------------------------

describe('hashClientId', () => {
  it('returns a hex string', () => {
    expect(hashClientId('user123')).toMatch(/^[0-9a-f]+$/)
  })

  it('returns a sha512 hash (128 hex chars)', () => {
    expect(hashClientId('user123')).toHaveLength(128)
  })

  it('is deterministic', () => {
    expect(hashClientId('user123')).toBe(hashClientId('user123'))
  })

  it('different inputs produce different hashes', () => {
    expect(hashClientId('user1')).not.toBe(hashClientId('user2'))
  })

  it('matches Node crypto directly', () => {
    const expected = crypto.createHash('sha512').update('test').digest('hex')
    expect(hashClientId('test')).toBe(expected)
  })
})

// ---------------------------------------------------------------------------
// logError
// ---------------------------------------------------------------------------

describe('logError', () => {
  it('returns an Error instance', () => {
    expect(logError('something broke')).toBeInstanceOf(Error)
  })

  it('preserves the message from a string', () => {
    expect(logError('fail').message).toBe('fail')
  })

  it('stringifies non-Error objects', () => {
    expect(logError(42).message).toBe('42')
  })

  it('stringifies Error objects', () => {
    const err = new Error('original')
    expect(logError(err).message).toBe('Error: original')
  })
})
