jest.mock('./redis')
jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: jest.fn(async () => undefined) })),
}))
jest.mock('../core/locales', () => ({
  fetchLocalesWithClips: jest.fn(),
  fetchLocalesWithLicensedClips: jest.fn(),
  fetchLocalesWithVariantClips: jest.fn(),
  fetchDeltaLocales: jest.fn(),
  fetchDeltaLicensedLocales: jest.fn(),
}))
jest.mock('./datasheetsFetcher', () => ({ fetchDatasheetsPayloads: jest.fn() }))

import { either as E, taskEither as TE } from 'fp-ts'
import { addJobsToReleaseQueue } from './queue'
import { redisClient } from './redis'
import { fetchLocalesWithClips, fetchLocalesWithLicensedClips } from '../core/locales'
import { fetchDatasheetsPayloads } from './datasheetsFetcher'
import { Settings } from '../types'

const RELEASE = 'cv-corpus-25.0-2026-03-06'

const settings: Settings = {
  type: 'full',
  from: '2020-01-01 00:00:00',
  until: '2026-03-06 23:59:59',
  releaseName: RELEASE,
  languages: [],
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(fetchDatasheetsPayloads as jest.Mock).mockReturnValue(TE.right(new Map()))
  ;(fetchLocalesWithClips as jest.Mock).mockReturnValue(TE.right([{ name: 'en', clip_count: 10 }]))
  ;(fetchLocalesWithLicensedClips as jest.Mock).mockReturnValue(
    TE.right([{ name: 'en', license: 'CC0-1.0', clip_count: 2 }]),
  )
})

describe('addJobsToReleaseQueue: the counters of a new run', () => {
  it('resets the logged rows of each release name with its counters', async () => {
    const result = await addJobsToReleaseQueue({ ...settings, licenseMode: 'both' })()

    expect(E.isRight(result)).toBe(true)
    const deleted = (redisClient.del as jest.Mock).mock.calls.flat()
    expect(deleted).toContain(`scripted:logged:${RELEASE}`)
    expect(deleted).toContain(`scripted:logged:${RELEASE}-licensed`)
    // The run's count is the number of outcomes in the logged hash: no counter key.
    const setKeys = (redisClient.set as jest.Mock).mock.calls.map(c => c[0])
    expect(setKeys.some(k => String(k).includes(':jobs:count:'))).toBe(false)
  })

  it('keeps the logged rows on a selective --force run', async () => {
    const result = await addJobsToReleaseQueue({ ...settings, languages: ['en'], force: true })()

    expect(E.isRight(result)).toBe(true)
    const deleted = (redisClient.del as jest.Mock).mock.calls.flat()
    expect(deleted).not.toContain(`scripted:logged:${RELEASE}`)
  })
})
