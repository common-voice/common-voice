jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('bullmq', () => ({
  ...jest.requireActual('bullmq'),
  Worker: jest.fn(() => ({ on: jest.fn() })),
}))

import { Job, Worker } from 'bullmq'
import { createWorker, logFailedJob } from './worker'
import { logger } from '../infrastructure/logger'

const job = (name: string, data: Record<string, unknown> = { locale: 'ps' }) =>
  ({ name, data }) as unknown as Job

// A job BullMQ fails may have no row (a second stall fails it without running it again),
// so every failed job is logged, and a language's job names the rerun.
describe('logFailedJob', () => {
  let error: jest.SpyInstance
  beforeEach(() => {
    error = jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it('names a failed language job, its reason and the rerun', () => {
    logFailedJob(job('processLocale'), new Error('job stalled more than allowable limit'))

    expect(error).toHaveBeenCalledWith(
      'WORKER',
      '[ps] processLocale failed: job stalled more than allowable limit. Once no job of this release is running, rerun it with -l ps',
    )
  })

  it('names a failed variants job with the variants rerun', () => {
    logFailedJob(job('processVariants', { locale: 'cy' }), new Error('connection lost'))

    expect(error).toHaveBeenCalledWith(
      'WORKER',
      '[cy] processVariants failed: connection lost. Once no job of this release is running, rerun it with -t variants -l cy',
    )
  })

  it('names a failed statistics job with the statistics rerun', () => {
    logFailedJob(job('generateStatistics', { locale: 'ca' }), new Error('job stalled more than allowable limit'))

    expect(error).toHaveBeenCalledWith(
      'WORKER',
      '[ca] generateStatistics failed: job stalled more than allowable limit. Once no job of this release is running, rerun it with -t statistics -l ca',
    )
  })

  it('logs a failed job of any other kind with its reason', () => {
    logFailedJob(job('init', { languages: [] }), new Error('Redis is down'))
    logFailedJob(undefined, new Error('job stalled more than allowable limit'))

    expect(error).toHaveBeenCalledWith('WORKER', 'init failed: Redis is down')
    expect(error).toHaveBeenCalledWith('WORKER', 'A job failed: job stalled more than allowable limit')
  })
})

describe('createWorker', () => {
  it('registers logFailedJob on the failed event', () => {
    createWorker()

    const worker = (Worker as unknown as jest.Mock).mock.results[0].value as { on: jest.Mock }
    expect(worker.on).toHaveBeenCalledWith('failed', logFailedJob)
  })
})
