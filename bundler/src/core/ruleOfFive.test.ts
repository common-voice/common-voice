import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')

import {
  blankDemographicsBelowMinimum,
  MINIMUM_UNIQUE_SPEAKERS,
  runRuleOfFive,
} from './ruleOfFive'
import { runFilterProblemClips } from './problemClips'
import { TSV_COLUMNS } from './clips'
import { AppEnv } from '../types'

const makeEnv = (overrides: Partial<AppEnv> = {}): AppEnv => ({
  type: 'full',
  from: '2020-01-01',
  until: '2026-01-01',
  releaseName: 'cv-corpus-25.0-2026-03-06',
  languages: ['en'],
  locale: 'en',
  releaseDirPath: '/tmp/test',
  clipsDirPath: '/tmp/test/en/clips',
  releaseTarballsDirPath: '/tmp/test/tarballs',
  uploadPath: 'cv-corpus-25.0-2026-03-06/cv-corpus-25.0-2026-03-06-en.tar.gz',
  problemClips: [],
  clipCount: 0,
  startTimestamp: new Date().toISOString(),
  ...overrides,
})

// ---------------------------------------------------------------------------
// The rule on an archive's clips.tsv
// ---------------------------------------------------------------------------

const CLIPS_HEADER = TSV_COLUMNS.join('\t')
const AGE_IDX = TSV_COLUMNS.indexOf('age')
const GENDER_IDX = TSV_COLUMNS.indexOf('gender')

const clipRow = (speaker: string, clip: string) => {
  const cols: Record<(typeof TSV_COLUMNS)[number], string> = {
    client_id: speaker,
    path: clip,
    sentence_id: 'sid',
    sentence: 'text',
    sentence_domain: '',
    up_votes: '1',
    down_votes: '0',
    age: 'twenties',
    gender: 'female',
    accents: '',
    variant: '',
    locale: 'cy',
    segment: '',
  }
  return TSV_COLUMNS.map(c => cols[c]).join('\t')
}

const demographics = (file: string) =>
  fs
    .readFileSync(file, 'utf-8')
    .trim()
    .split('\n')
    .slice(1)
    .map(line => line.split('\t'))
    .map(cols => [cols[AGE_IDX], cols[GENDER_IDX]])

describe('blankDemographicsBelowMinimum', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-of-five-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // One clip per speaker, plus a second clip of the first speaker.
  const writeSpeakers = (speakers: number): string => {
    const rows = Array.from({ length: speakers }, (_, i) =>
      clipRow(`spk${i}`, `c${i}.mp3`),
    )
    rows.push(clipRow('spk0', 'extra.mp3'))
    const file = path.join(tmpDir, 'clips.tsv')
    fs.writeFileSync(file, [CLIPS_HEADER, ...rows].join('\n') + '\n', 'utf-8')
    return file
  }

  it('blanks age and gender with fewer speakers than the minimum', async () => {
    const file = writeSpeakers(3)
    expect(await blankDemographicsBelowMinimum(file, 5)).toBe(true)
    expect(demographics(file)).toEqual(Array(4).fill(['', '']))
  })

  it('keeps age and gender with the minimum number of speakers', async () => {
    const file = writeSpeakers(5)
    expect(await blankDemographicsBelowMinimum(file, 5)).toBe(false)
    expect(demographics(file)).toEqual(Array(6).fill(['twenties', 'female']))
  })

  it('counts speakers, not clips', async () => {
    // 4 speakers with 5 clips
    const file = writeSpeakers(4)
    expect(await blankDemographicsBelowMinimum(file, 5)).toBe(true)
    expect(demographics(file)).toEqual(Array(5).fill(['', '']))
  })

  // A language with a million clips is read only up to its fifth speaker.
  it('stops reading at the minimum number of speakers and closes the file', async () => {
    const file = writeSpeakers(5)
    // Well past the first read of the file (64 KiB).
    const rest = Array.from({ length: 20_000 }, (_, i) => clipRow(`late${i}`, `l${i}.mp3`))
    fs.appendFileSync(file, rest.join('\n') + '\n', 'utf-8')
    const opened: fs.ReadStream[] = []
    // The module itself: its namespace import cannot be spied on.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fsModule: typeof fs = require('node:fs')
    const createReadStream = fsModule.createReadStream
    const spy = jest
      .spyOn(fsModule, 'createReadStream')
      .mockImplementation(((...args: Parameters<typeof createReadStream>) => {
        const stream = createReadStream(...args)
        opened.push(stream)
        return stream
      }) as typeof createReadStream)

    expect(await blankDemographicsBelowMinimum(file, 5)).toBe(false)
    spy.mockRestore()

    expect(opened).toHaveLength(1)
    expect(opened[0].bytesRead).toBeLessThan(fs.statSync(file).size)
    expect(opened[0].destroyed).toBe(true)
  })

  it('leaves a header-only file as it is', async () => {
    const file = path.join(tmpDir, 'clips.tsv')
    fs.writeFileSync(file, CLIPS_HEADER + '\n', 'utf-8')
    await blankDemographicsBelowMinimum(file, 5)
    expect(fs.readFileSync(file, 'utf-8')).toBe(CLIPS_HEADER + '\n')
    expect(fs.existsSync(file + '.tmp')).toBe(false)
  })

  it('gives the same bytes when run again on a blanked file', async () => {
    const file = writeSpeakers(2)
    await blankDemographicsBelowMinimum(file, 5)
    const once = fs.readFileSync(file, 'utf-8')
    await blankDemographicsBelowMinimum(file, 5)
    expect(fs.readFileSync(file, 'utf-8')).toBe(once)
  })
})

describe('runRuleOfFive', () => {
  let releaseDirPath: string
  const locale = 'cy'
  const clipsTsv = () => path.join(releaseDirPath, locale, 'clips.tsv')

  beforeEach(() => {
    releaseDirPath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rule-of-five-step-'),
    )
    fs.mkdirSync(path.join(releaseDirPath, locale))
  })

  afterEach(() => {
    fs.rmSync(releaseDirPath, { recursive: true, force: true })
  })

  const writeClips = (rows: string[]) =>
    fs.writeFileSync(
      clipsTsv(),
      [CLIPS_HEADER, ...rows].join('\n') + '\n',
      'utf-8',
    )

  const env = (overrides: Partial<AppEnv>) =>
    makeEnv({
      locale,
      releaseDirPath,
      clipsDirPath: path.join(releaseDirPath, locale, 'clips'),
      ...overrides,
    })

  it('blanks a full archive whose fifth speaker has only clips the problem filter excludes', async () => {
    expect(MINIMUM_UNIQUE_SPEAKERS).toBe(5)
    writeClips([0, 1, 2, 3, 4].map(i => clipRow(`spk${i}`, `c${i}.mp3`)))
    // spk4's only clip is too long: it does not ship, and spk4 is not in the archive.
    fs.writeFileSync(
      path.join(releaseDirPath, locale, 'clip_durations.tsv'),
      [
        'clip\tduration[ms]',
        'c0.mp3\t4000',
        'c1.mp3\t4000',
        'c2.mp3\t4000',
        'c3.mp3\t4000',
        'c4.mp3\t45000',
      ].join('\n') + '\n',
    )
    const full = env({ type: 'full' })

    expect((await runFilterProblemClips(61_000)(full)())._tag).toBe('Right')
    expect((await runRuleOfFive()(full)())._tag).toBe('Right')

    expect(demographics(clipsTsv())).toEqual(Array(4).fill(['', '']))
  })

  it('blanks a delta with 3 speakers in its window', async () => {
    writeClips([0, 1, 2].map(i => clipRow(`spk${i}`, `c${i}.mp3`)))

    expect(
      (await runRuleOfFive()(env({ type: 'delta', license: 'CC-BY 4.0' }))())
        ._tag,
    ).toBe('Right')

    expect(demographics(clipsTsv())).toEqual(Array(3).fill(['', '']))
  })

  it('keeps age and gender of an archive with 5 speakers', async () => {
    writeClips([0, 1, 2, 3, 4].map(i => clipRow(`spk${i}`, `c${i}.mp3`)))

    expect((await runRuleOfFive()(env({ type: 'full' }))())._tag).toBe('Right')

    expect(demographics(clipsTsv())).toEqual(
      Array(5).fill(['twenties', 'female']),
    )
  })

  it('is a Left when the locale has no clips.tsv', async () => {
    expect((await runRuleOfFive()(env({}))())._tag).toBe('Left')
  })
})
