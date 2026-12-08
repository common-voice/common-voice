jest.mock('../infrastructure/database')

import { taskEither as TE } from 'fp-ts'
import { query } from '../infrastructure/database'
import { fetchDeltaLicensedLocales, fetchDeltaLocales } from './locales'

const FROM = '2025-06-02 00:00:00'
const UNTIL = '2025-12-01 23:59:59'

// The database as the selection queries see it: en and ka had clips before the
// window, ky is new in it; in the window en has new clips, ka only new votes.
const rowsFor = (sql: string, params: unknown[]): unknown[] => {
  const inWindow = params[0] === FROM
  if (/getLocalesWithLicensedClips|license/i.test(sql)) {
    return inWindow
      ? [{ name: 'en', license: 'CC-BY 4.0', clip_count: 4 }]
      : [
          { name: 'en', license: 'CC-BY 4.0', clip_count: 40 },
          { name: 'ka', license: 'CC-BY 4.0', clip_count: 30 },
        ]
  }
  return inWindow
    ? [
        { name: 'en', clip_count: 10 },
        { name: 'ky', clip_count: 3 },
      ]
    : [
        { name: 'en', clip_count: 1000 },
        { name: 'ka', clip_count: 500 },
      ]
}

beforeEach(() => {
  ;(query as jest.Mock).mockImplementation((sql: string, params: unknown[]) =>
    TE.right(rowsFor(sql, params)),
  )
})

// A delta holds the clips created in its window only; with no new clip it is an
// empty archive (no delta for a language with votes alone).
describe('fetchDeltaLocales', () => {
  it('selects a language with earlier clips and new clips, and no other', async () => {
    const result = await fetchDeltaLocales(FROM, UNTIL)()
    expect(result).toEqual({ _tag: 'Right', right: [{ name: 'en', clip_count: 10 }] })
  })
})

describe('fetchDeltaLicensedLocales', () => {
  it('selects a language and licence with earlier clips and new clips, and no other', async () => {
    const result = await fetchDeltaLicensedLocales(FROM, UNTIL)()
    expect(result).toEqual({
      _tag: 'Right',
      right: [{ name: 'en', license: 'CC-BY 4.0', clip_count: 4 }],
    })
  })
})
