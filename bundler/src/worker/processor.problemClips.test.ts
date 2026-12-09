import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { either as E, readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { Job } from 'bullmq'

let mockTmp = ''

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../infrastructure/database')
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => mockTmp,
  getEnvironment: () => 'local',
}))
jest.mock('../core/clips', () => ({
  ...jest.requireActual('../core/clips'),
  runFetchAllClipsForLocale: jest.fn(),
}))
jest.mock('../infrastructure/mp3DurationReporter', () => ({
  ...jest.requireActual('../infrastructure/mp3DurationReporter'),
  runMp3DurationReporter: jest.fn(),
}))
jest.mock('../infrastructure/corporaCreator', () => ({
  ...jest.requireActual('../infrastructure/corporaCreator'),
  runCorporaCreator: jest.fn(),
}))
jest.mock('../core/releaseLogger', () => ({
  ...jest.requireActual('../core/releaseLogger'),
  flushReleaseLogs: jest.fn(async () => undefined),
}))

import { processLocale } from './processor'
import { runFetchAllClipsForLocale, TSV_COLUMNS } from '../core/clips'
import { runMp3DurationReporter } from '../infrastructure/mp3DurationReporter'
import { runCorporaCreator } from '../infrastructure/corporaCreator'
import { doesFileExistInBucket, uploadToBucket } from '../infrastructure/storage'
import { flushReleaseLogs } from '../core/releaseLogger'
import { redisClient } from '../infrastructure/redis'
import { AppEnv, ProcessLocaleJob } from '../types'

const RELEASE = 'cv-corpus-test'
const LOG = `${RELEASE}/logs/problem-clips/cy.tsv`

// Five speakers; the last one's clip has a zero duration, so the filter excludes it
const writeArchive = (env: AppEnv) => {
  const dir = path.join(env.releaseDirPath, env.locale)
  fs.mkdirSync(dir, { recursive: true })
  const rows = Array.from(
    { length: 5 },
    (_, i) => `speaker${i}\tcommon_voice_cy_${i}.mp3\tsid\ttext\t\t2\t0\t\t\t\t\tcy\t`,
  )
  fs.writeFileSync(path.join(dir, 'clips.tsv'), [TSV_COLUMNS.join('\t'), ...rows].join('\n') + '\n')
  const durations = Array.from({ length: 5 }, (_, i) => `common_voice_cy_${i}.mp3\t${i === 4 ? 0 : 3000}`)
  fs.writeFileSync(path.join(dir, 'clip_durations.tsv'), ['clip\tduration[ms]', ...durations].join('\n') + '\n')
}

const runFullBuild = async () => {
  const job = {
    data: {
      type: 'full',
      from: '2000-01-01',
      until: '2026-12-04 00:00:00',
      releaseName: RELEASE,
      languages: ['cy'],
      locale: 'cy',
    } satisfies ProcessLocaleJob,
  } as unknown as Job<ProcessLocaleJob>
  await processLocale(job)
}

describe('processLocale: the problem-clip file', () => {
  let uploads: Record<string, string>
  let fileUploadedBeforeCorporaCreator: boolean | undefined

  beforeEach(() => {
    mockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'processor-problem-clips-'))
    uploads = {}
    fileUploadedBeforeCorporaCreator = undefined
    Object.assign(redisClient, {
      hsetnx: jest.fn(async () => 1),
      hdel: jest.fn(async () => 1),
    })
    ;(flushReleaseLogs as jest.Mock).mockClear()
    ;(runCorporaCreator as jest.Mock).mockReset()
    ;(doesFileExistInBucket as jest.Mock).mockReturnValue(() => TE.right(false))
    ;(runMp3DurationReporter as jest.Mock).mockReturnValue(RTE.right(0))
    ;(runFetchAllClipsForLocale as jest.Mock).mockReturnValue((env: AppEnv) => async () => {
      writeArchive(env)
      return E.right(undefined)
    })
    ;(runCorporaCreator as jest.Mock).mockReturnValue(() => async () => {
      fileUploadedBeforeCorporaCreator = LOG in uploads
      return E.left(new Error('stop after CorporaCreator'))
    })
  })
  afterEach(() => fs.rmSync(mockTmp, { recursive: true, force: true }))

  // The next build reads this file, so it exists before anything of the archive is published
  it("uploads the filter's rows before CorporaCreator reads the archive", async () => {
    ;(uploadToBucket as jest.Mock).mockImplementation(() => (p: string) => (data: Buffer) => {
      uploads[p] = data.toString('utf-8')
      return TE.right(undefined)
    })

    await runFullBuild()

    expect(fileUploadedBeforeCorporaCreator).toBe(true)
    expect(uploads[LOG].split('\n')[1]).toMatch(/^common_voice_cy_4\.mp3\tcy\tDURATION_ZERO\tEXCLUDED\t/)
  })

  // A rerun then finds no tarball and builds the language whole, file included
  it('fails the language before CorporaCreator when the upload fails', async () => {
    ;(uploadToBucket as jest.Mock).mockImplementation(() => (p: string) => () =>
      p === LOG ? TE.left(new Error('503')) : TE.right(undefined),
    )

    await runFullBuild()

    expect(runCorporaCreator).not.toHaveBeenCalled()
    expect(flushReleaseLogs).toHaveBeenCalledWith(expect.objectContaining({ locale: 'cy' }), {
      error: 'Error: Error: 503',
    })
  })
})
