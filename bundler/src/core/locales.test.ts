jest.mock('../infrastructure/database')

import { taskEither as TE } from 'fp-ts'
import { fetchDeltaLicensedLocales, fetchDeltaLocales } from './locales'
import { query } from '../infrastructure/database'

const EPOCH = '1970-01-01 00:00:00'
const FROM = '2026-09-01 00:00:00'
const UNTIL = '2026-12-04 00:00:00'

// The database as each selection query answers it, for the window the query is given:
// before the delta (EPOCH..FROM) or the delta itself (FROM..UNTIL)
const answer = (sql: string, params: unknown[]) => {
  const before = params[0] === EPOCH
  if (/license/i.test(sql)) {
    return before
      ? [
          { name: 'cy', license: 'CC-BY 4.0', clip_count: 40 },
          { name: 'cy', license: 'CC0', clip_count: 10 },
          { name: 'ti', license: 'CC0', clip_count: 5 },
        ]
      : [{ name: 'cy', license: 'CC0', clip_count: 2 }]
  }
  return before
    ? [
        { name: 'cy', clip_count: 50 },
        { name: 'ti', clip_count: 7 },
        { name: 'oc', clip_count: 3 },
      ]
    : [
        { name: 'cy', clip_count: 2 },
        // first clips in the window: belongs to the next full release
        { name: 'kbd', clip_count: 4 },
      ]
}

describe('the delta selection', () => {
  beforeEach(() => {
    ;(query as jest.Mock).mockReset()
    ;(query as jest.Mock).mockImplementation((sql: string, params: unknown[]) =>
      TE.right(answer(sql, params)),
    )
  })

  // The windows each selection query is given, in call order
  const windows = () =>
    (query as jest.Mock).mock.calls.map(([, params]) => params)

  it('builds a delta only for a language with a new clip and issues no vote query', async () => {
    const result = await fetchDeltaLocales(FROM, UNTIL)()

    expect(result).toEqual({
      _tag: 'Right',
      right: [{ name: 'cy', clip_count: 2 }],
    })
    // the clips before the window and in it; no vote query
    expect(windows()).toEqual([
      [EPOCH, FROM],
      [FROM, UNTIL],
    ])
  })

  it('passes the chosen languages to both queries', async () => {
    await fetchDeltaLocales(FROM, UNTIL, ['cy', 'ti'])()

    expect(windows()).toEqual([
      [EPOCH, FROM, 'cy', 'ti'],
      [FROM, UNTIL, 'cy', 'ti'],
    ])
  })

  it('builds a licensed delta only for a licence with a new clip', async () => {
    const result = await fetchDeltaLicensedLocales(FROM, UNTIL)()

    expect(result).toEqual({
      _tag: 'Right',
      right: [{ name: 'cy', license: 'CC0', clip_count: 2 }],
    })
    expect(windows()).toEqual([
      [EPOCH, FROM],
      [FROM, UNTIL],
    ])
  })
})
