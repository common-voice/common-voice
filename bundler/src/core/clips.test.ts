import { execSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clips-test-'))

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => tmpDir,
}))

import { either as E, taskEither as TE } from 'fp-ts'
import { streamingQuery } from '../infrastructure/database'
import { downloadFileFromBucket } from '../infrastructure/storage'
import { TSV_COLUMNS, fetchAllClipsPipeline, logError, pruneOrphanClips } from './clips'
import { hashClientId } from './clients'
import { getQueriesDir, MIN_AUDIO_SIZE_BYTES } from '../config'
import { ProblemClip, ProblemClipReason } from '../types'

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// bundleLocale.sql -- the clip query
// ---------------------------------------------------------------------------

// The query with comments dropped and whitespace collapsed.
const flatten = (sql: string): string =>
  sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()

// The query's own level: every parenthesised subquery is replaced by `(...)`.
const outerLevel = (sql: string): string => {
  // One entry per open parenthesis: true when it opens a subquery.
  const open: boolean[] = []
  let out = ''
  for (let i = 0; i < sql.length; i++) {
    const inSubquery = open.includes(true)
    if (sql[i] === '(') {
      const isSubquery = /^\(\s*SELECT\b/i.test(sql.slice(i, i + 16))
      if (!inSubquery) out += isSubquery ? '(...)' : '('
      open.push(isSubquery)
    } else if (sql[i] === ')') {
      open.pop()
      if (!open.includes(true) && !inSubquery) out += ')'
    } else if (!inSubquery) {
      out += sql[i]
    }
  }
  return out
}

// The body of the parenthesised subquery whose closing parenthesis is right before `marker`.
const subqueryBefore = (sql: string, marker: string): string => {
  const end = sql.indexOf(marker)
  let depth = 0
  let start = end - 1
  for (; start >= 0; start--) {
    if (sql[start] === ')') depth++
    if (sql[start] === '(' && --depth === 0) break
  }
  return sql.slice(start + 1, end - 1).trim()
}

describe('bundleLocale.sql', () => {
  const sql = flatten(
    fs.readFileSync(path.join(getQueriesDir(), 'bundleLocale.sql'), 'utf-8'),
  )

  // A join that returns several rows per clip (a speaker's accents) must not repeat a vote.
  it('aggregates nothing at its own level, so no join can repeat a vote', () => {
    const outer = outerLevel(sql)
    expect(outer).not.toMatch(/\b(SUM|COUNT|AVG)\s*\(/i)
    expect(outer).not.toMatch(/\bJOIN votes\b/i)
  })

  it('counts the votes of each clip in a subquery keyed by the clip', () => {
    expect(sql).toMatch(/FROM votes (\w+ )?WHERE \w+\.clip_id = clips\.id\b/i)
  })

  it('does not join the accent rows outside the accent list', () => {
    expect(outerLevel(sql)).not.toMatch(/\bJOIN user_client_accents\b/i)
  })

  // A derived table that groups is built over the whole table, for every language: per-clip lookups instead.
  it('joins no grouped derived table', () => {
    const derived = sql.split(/\bJOIN \(/i).slice(1).map(body => {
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

  // An unordered list changes with the query plan, so a rebuild would not give the same files.
  it('orders every list it builds', () => {
    const lists = sql.match(/GROUP_CONCAT\((?:[^()]|\([^()]*\))*\)/gi) ?? []
    expect(lists.length).toBeGreaterThan(0)
    for (const list of lists) expect(list).toMatch(/\bORDER BY\b/i)
  })

  // `sentence_domains` holds copies of the same (sentence, domain) row; the list names each domain once.
  it('lists each domain once', () => {
    const domains = sql.match(/SELECT (GROUP_CONCAT\([^()]*\)) FROM sentence_domains\b/i)?.[1]
    expect(domains).toMatch(/^GROUP_CONCAT\(DISTINCT d\.domain\b/i)
  })

  // A sentence also carries its licence as a taxonomy entry; the licence is not a segment.
  it('takes the segment from the segment taxonomy only', () => {
    expect(subqueryBefore(sql, ", '') AS segment")).toMatch(/\btax_name = 'Target Segments'$/)
  })

  // A sentence can carry two segment terms; the outer GROUP BY would keep either one.
  it('gives one fixed segment per sentence', () => {
    const segment = subqueryBefore(sql, ", '') AS segment")
    expect(segment).toMatch(/^SELECT MIN\(\w+\.term_name\) FROM taxonomy_entries\b/)
    expect(segment).toMatch(/\.sentence_id = clips\.original_sentence_id\b/)
    expect(sql).not.toMatch(/\) terms ON\b/)
  })

  it('selects every column of clips.tsv', () => {
    // The name each select item gives its column: the alias, or the column's own name.
    const list = outerLevel(sql).replace(/^SELECT /, '').split(/ FROM clips /)[0]
    const names = list.split(',').map(item => item.trim().split(/\.|\s+AS\s+/i).pop())
    expect(names).toEqual(expect.arrayContaining([...TSV_COLUMNS]))
    // The clip's id names its file; it is not a column of clips.tsv.
    expect(list.split(',').map(item => item.trim())).toContain('clips.id')
  })
})

// ---------------------------------------------------------------------------
// TSV_COLUMNS
// ---------------------------------------------------------------------------

describe('TSV_COLUMNS', () => {
  // The exact list also fixes the count, the first column and the absence of duplicates.
  it('is the clips.tsv header, in order', () => {
    const expected = [
      'client_id', 'path', 'sentence_id', 'sentence', 'sentence_domain',
      'up_votes', 'down_votes', 'age', 'gender', 'accents', 'variant',
      'locale', 'segment',
    ]
    expect([...TSV_COLUMNS]).toEqual(expected)
  })
})

// ---------------------------------------------------------------------------
// hashClientId
// ---------------------------------------------------------------------------

describe('hashClientId', () => {
  // A sha512 hex digest of the client id.
  it('matches Node crypto directly', () => {
    const expected = crypto.createHash('sha512').update('test').digest('hex')
    expect(hashClientId('test')).toBe(expected)
  })
})

// ---------------------------------------------------------------------------
// the clip query's connection
// ---------------------------------------------------------------------------

describe('fetchAllClipsPipeline: the streaming connection', () => {
  const run = () =>
    fetchAllClipsPipeline('cy', '2026-01-01', '2026-02-01', path.join(tmpDir, 'cy', 'clips'), tmpDir, [])()

  it('is closed after the query ran', async () => {
    const conn = { end: jest.fn((done: (err?: Error) => void) => done()), destroy: jest.fn() }
    ;(streamingQuery as jest.Mock).mockReturnValue({ conn, stream: Readable.from([]) })

    const result = await run()

    expect(result._tag).toBe('Right')
    expect(conn.end).toHaveBeenCalledTimes(1)
  })

  it('is closed when the stream fails', async () => {
    const conn = { end: jest.fn((done: (err?: Error) => void) => done()), destroy: jest.fn() }
    const failing = new Readable({
      objectMode: true,
      read() {
        this.destroy(new Error('connection lost'))
      },
    })
    ;(streamingQuery as jest.Mock).mockReturnValue({ conn, stream: failing })

    const result = await run()

    expect(result._tag).toBe('Left')
    expect(conn.destroy).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// the clip download
// ---------------------------------------------------------------------------

describe('fetchAllClipsPipeline: clips downloaded from storage', () => {
  const locale = 'cy'
  const releaseDirPath = path.join(tmpDir, 'download')
  const clipsDirPath = path.join(releaseDirPath, locale, 'clips')
  const file = (id: string) => `common_voice_${locale}_${id}.mp3`
  const row = (id: string) => ({
    id, client_id: 'c', path: `speaker/${id}.mp3`, sentence_id: 's', sentence: 'hello',
    sentence_domain: '', up_votes: 2, down_votes: 0, age: '', gender: '', accents: '',
    variant: '', locale, segment: '',
  })

  // What storage answers for each clip, attempt by attempt; the last answer repeats.
  type Answer = Buffer | Error
  const run = async (objects: Record<string, Answer | Answer[]>) => {
    const conn = { end: (done: (err?: Error) => void) => done(), destroy: jest.fn() }
    ;(streamingQuery as jest.Mock).mockReturnValue({
      conn,
      stream: Readable.from(Object.keys(objects).map(id => row(id))),
    })
    const attempts: Record<string, number> = {}
    ;(downloadFileFromBucket as jest.Mock).mockImplementation(() => (p: string) => {
      const id = path.basename(p, '.mp3')
      const answers = ([] as Answer[]).concat(objects[id])
      const answer = answers[Math.min(attempts[id] ?? 0, answers.length - 1)]
      attempts[id] = (attempts[id] ?? 0) + 1
      return answer instanceof Error ? TE.left(answer) : TE.right(answer)
    })
    const problemClips: ProblemClip[] = []
    const result = await fetchAllClipsPipeline(locale, '2026-01-01', '2026-02-01', clipsDirPath, releaseDirPath, problemClips)()
    const tsvPath = path.join(releaseDirPath, locale, 'clips.tsv')
    const shipped = fs.existsSync(tsvPath)
      ? fs.readFileSync(tsvPath, 'utf-8').trim().split('\n').slice(1).map(line => line.split('\t')[1])
      : []
    return { result, problemClips, shipped, attempts }
  }

  // The shapes @google-cloud/storage gives: an ApiError with the HTTP status as its code.
  const httpError = (code: number) => Object.assign(new Error(`HTTP ${code}`), { code })
  const AUDIO = Buffer.alloc(4096, 1)

  afterEach(() => fs.rmSync(releaseDirPath, { recursive: true, force: true }))

  // The webapp serves a clip of 256 bytes or more.
  it('excludes a clip under the minimum size as TOO_SMALL and ships one at it', async () => {
    expect(MIN_AUDIO_SIZE_BYTES).toBe(256)
    const { result, problemClips, shipped } = await run({
      under: Buffer.alloc(MIN_AUDIO_SIZE_BYTES - 1, 1),
      at: Buffer.alloc(MIN_AUDIO_SIZE_BYTES, 1),
    })

    expect(result._tag).toBe('Right')
    expect(problemClips.map(pc => [pc.path, pc.reason, pc.value])).toEqual([
      [file('under'), ProblemClipReason.TOO_SMALL, MIN_AUDIO_SIZE_BYTES - 1],
    ])
    expect(shipped).toEqual([file('at')])
  })

  it('logs a clip that is not in storage (404) as FAILED_DOWNLOAD and ships the rest', async () => {
    const { result, problemClips, shipped } = await run({ gone: httpError(404), ok: AUDIO })

    expect(result._tag).toBe('Right')
    expect(problemClips.map(pc => [pc.path, pc.reason])).toEqual([[file('gone'), ProblemClipReason.FAILED_DOWNLOAD]])
    expect(shipped).toEqual([file('ok')])
  })

  it('ships a clip whose download fails once (500) and works on the second pass', async () => {
    const { result, problemClips, shipped, attempts } = await run({ flaky: [httpError(500), AUDIO], ok: AUDIO })

    expect(result._tag).toBe('Right')
    expect(problemClips).toEqual([])
    expect(shipped).toEqual([file('flaky'), file('ok')])
    expect(attempts.flaky).toBe(2)
  })

  it('fails the language when a download fails on both passes (500)', async () => {
    const { result, problemClips, attempts } = await run({ broken: httpError(500), ok: AUDIO })

    expect(result).toEqual(E.left(expect.objectContaining({ message: expect.stringContaining('HTTP 500') })))
    expect(problemClips).toEqual([])
    expect(attempts.broken).toBe(2)
  })

  it('fails the language when a clip cannot be written to disk (ENOSPC)', async () => {
    const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    const write = jest.spyOn(fs.promises, 'writeFile').mockRejectedValue(full)
    try {
      const { result, problemClips } = await run({ ok: AUDIO })

      expect(result).toEqual(E.left(expect.objectContaining({ message: expect.stringContaining('ENOSPC') })))
      expect(problemClips).toEqual([])
    } finally {
      write.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// the prune script
// ---------------------------------------------------------------------------

describe('pruneOrphanClips under a UTF-8 locale', () => {
  const dir = path.join(tmpDir, 'prune')
  const clipsDir = path.join(dir, 'clips')
  const tsv = path.join(dir, 'clips.tsv')
  const saved = process.env.LC_ALL

  beforeEach(() => {
    fs.mkdirSync(clipsDir, { recursive: true })
    // A developer's shell: the script's sort and comm must still agree on the order.
    process.env.LC_ALL = 'en_US.UTF-8'
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = saved
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // In C order '-' sorts before '_'; a UTF-8 collation ignores both at first.
  it('deletes the orphans whose names sort differently in C and in UTF-8', async () => {
    // The host must have the locale: without it sort falls back to C order.
    expect(
      execSync('sort', { input: 'a-c\na_b\n', env: process.env }).toString(),
    ).toBe('a_b\na-c\n')
    for (const id of ['a-c', 'a_b', 'kept']) fs.writeFileSync(path.join(clipsDir, `common_voice_cy_${id}.mp3`), 'audio')
    fs.writeFileSync(tsv, 'id\tclient_id\nkept\tc\n')

    const result = await pruneOrphanClips(tsv, 'cy', clipsDir)()

    expect(result).toEqual(E.right(2))
    expect(fs.readdirSync(clipsDir)).toEqual(['common_voice_cy_kept.mp3'])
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
