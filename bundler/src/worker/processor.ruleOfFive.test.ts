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
import { doesFileExistInBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import { AppEnv, ProcessLocaleJob } from '../types'
import { CLIPS_TSV_HEADER, makeClipRow } from '../test-helpers/tsv'

const AGE = TSV_COLUMNS.indexOf('age')
const GENDER = TSV_COLUMNS.indexOf('gender')

const clipsTsv = (speakers: number) =>
  [
    CLIPS_TSV_HEADER,
    ...Array.from({ length: speakers }, (_, i) =>
      makeClipRow({
        client_id: `speaker${i}`,
        path: `common_voice_cy_${i}.mp3`,
        age: 'thirties',
        locale: 'cy',
      }),
    ),
  ].join('\n') + '\n'

// Builds a release of `speakers` speakers and returns the clips.tsv CorporaCreator read.
// With `excludeLast`, the last speaker's only clip has a zero duration, so the problem-clip
// filter drops it.
const clipsSeenByCorporaCreator = async (
  speakers: number,
  { type = 'full', excludeLast = false }: { type?: 'full' | 'delta'; excludeLast?: boolean } = {},
) => {
  ;(runFetchAllClipsForLocale as jest.Mock).mockReturnValue(
    (env: AppEnv) => async () => {
      fs.mkdirSync(path.join(env.releaseDirPath, env.locale), { recursive: true })
      fs.writeFileSync(path.join(env.releaseDirPath, env.locale, 'clips.tsv'), clipsTsv(speakers))
      const durations = Array.from(
        { length: speakers },
        (_, i) => `common_voice_cy_${i}.mp3\t${excludeLast && i === speakers - 1 ? 0 : 3000}`,
      )
      fs.writeFileSync(
        path.join(env.releaseDirPath, env.locale, 'clip_durations.tsv'),
        ['clip\tduration[ms]', ...durations].join('\n') + '\n',
      )
      return E.right(undefined)
    },
  )
  let seen = ''
  ;(runCorporaCreator as jest.Mock).mockReturnValue(
    (env: AppEnv) => async () => {
      seen = fs.readFileSync(path.join(env.releaseDirPath, env.locale, 'clips.tsv'), 'utf-8')
      return E.left(new Error('stop after CorporaCreator'))
    },
  )

  const job = {
    data: {
      type,
      from: '2000-01-01',
      until: '2026-12-04 00:00:00',
      releaseName: 'cv-corpus-test',
      languages: ['cy'],
      locale: 'cy',
    } satisfies ProcessLocaleJob,
  } as unknown as Job<ProcessLocaleJob>
  await processLocale(job)

  return seen
    .trimEnd()
    .split('\n')
    .slice(1)
    .map(line => line.split('\t'))
}

describe('processLocale: the rule of five', () => {
  beforeEach(() => {
    mockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'processor-rule-of-five-'))
    Object.assign(redisClient, {
      hsetnx: jest.fn(async () => 1),
      hdel: jest.fn(async () => 1),
    })
    ;(doesFileExistInBucket as jest.Mock).mockReturnValue(() => TE.right(false))
    ;(runMp3DurationReporter as jest.Mock).mockReturnValue(RTE.right(0))
  })
  afterEach(() => fs.rmSync(mockTmp, { recursive: true, force: true }))

  it('gives CorporaCreator age and gender empty when the archive has under five speakers', async () => {
    const rows = await clipsSeenByCorporaCreator(4)

    expect(rows).toHaveLength(4)
    expect(rows.every(cols => cols[AGE] === '' && cols[GENDER] === '')).toBe(true)
  })

  it('keeps age and gender with five speakers', async () => {
    const rows = await clipsSeenByCorporaCreator(5)

    expect(rows).toHaveLength(5)
    expect(rows.every(cols => cols[AGE] === 'thirties' && cols[GENDER] === 'male_masculine')).toBe(true)
  })

  // The rule counts after the filter: a fifth speaker with only excluded clips does not count
  it('counts the speakers left after the problem-clip filter', async () => {
    const rows = await clipsSeenByCorporaCreator(5, { excludeLast: true })

    expect(rows).toHaveLength(4)
    expect(rows.every(cols => cols[AGE] === '' && cols[GENDER] === '')).toBe(true)
  })

  it('empties age and gender in a delta archive of three speakers, as in a full one', async () => {
    const rows = await clipsSeenByCorporaCreator(3, { type: 'delta' })

    expect(rows).toHaveLength(3)
    expect(rows.every(cols => cols[AGE] === '' && cols[GENDER] === '')).toBe(true)
  })
})
