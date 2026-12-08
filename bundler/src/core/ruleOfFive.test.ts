import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')

import { blankDemographicsBelowMinimum, runRuleOfFive } from './ruleOfFive'
import { runFilterProblemClips } from './problemClips'
import { TSV_COLUMNS } from './clips'
import { AppEnv } from '../types'
import { CLIPS_TSV_HEADER as HEADER, makeClipRow } from '../test-helpers/tsv'

// One clips.tsv row: speaker, clip file, age and gender filled
const row = (speaker: string, clip: string) =>
  makeClipRow({
    client_id: speaker,
    path: clip,
    age: 'thirties',
    gender: 'female_feminine',
    accents: 'South',
    locale: 'cy',
  })

// Two clips for each speaker, so the count is of speakers, not rows
const clipsFor = (speakers: number) =>
  Array.from({ length: speakers }, (_, i) => [
    row(`speaker${i}`, `common_voice_cy_${i}a.mp3`),
    row(`speaker${i}`, `common_voice_cy_${i}b.mp3`),
  ]).flat()

const tsv = (rows: string[]) => [HEADER, ...rows].join('\n') + '\n'

const columns = (file: string) =>
  fs
    .readFileSync(file, 'utf-8')
    .trimEnd()
    .split('\n')
    .slice(1)
    .map(line => line.split('\t'))

const AGE = TSV_COLUMNS.indexOf('age')
const GENDER = TSV_COLUMNS.indexOf('gender')

describe('blankDemographicsBelowMinimum', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-of-five-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('empties age and gender, and nothing else, under five speakers', async () => {
    const file = path.join(tmp, 'clips.tsv')
    fs.writeFileSync(file, tsv(clipsFor(4)))

    await expect(blankDemographicsBelowMinimum(file)).resolves.toBe(true)

    const expected = clipsFor(4).map(line => {
      const cols = line.split('\t')
      cols[AGE] = ''
      cols[GENDER] = ''
      return cols.join('\t')
    })
    expect(fs.readFileSync(file, 'utf-8')).toBe(tsv(expected))
    expect(fs.existsSync(file + '.tmp')).toBe(false)
  })

  it('leaves a header-only clips.tsv byte-equal', async () => {
    const file = path.join(tmp, 'clips.tsv')
    fs.writeFileSync(file, tsv([]))

    await expect(blankDemographicsBelowMinimum(file)).resolves.toBe(true)
    expect(fs.readFileSync(file, 'utf-8')).toBe(tsv([]))
  })

  it('overwrites a stale clips.tsv.tmp', async () => {
    const file = path.join(tmp, 'clips.tsv')
    fs.writeFileSync(file, tsv(clipsFor(1)))
    fs.writeFileSync(file + '.tmp', 'stale\tpartial\n'.repeat(10))

    await expect(blankDemographicsBelowMinimum(file)).resolves.toBe(true)

    const left = columns(file)
    expect(left).toHaveLength(2)
    expect(left.every(cols => cols[AGE] === '' && cols[GENDER] === '')).toBe(
      true,
    )
    expect(fs.existsSync(file + '.tmp')).toBe(false)
  })

  it.each([5, 7])(
    'leaves the file byte-equal with %i speakers',
    async speakers => {
      const file = path.join(tmp, 'clips.tsv')
      fs.writeFileSync(file, tsv(clipsFor(speakers)))

      await expect(blankDemographicsBelowMinimum(file)).resolves.toBe(false)
      expect(fs.readFileSync(file, 'utf-8')).toBe(tsv(clipsFor(speakers)))
    },
  )

  // The archive's own speakers decide: one whose clips are all excluded does not count
  it('counts after the problem-clip filter', async () => {
    const localeDir = path.join(tmp, 'cy')
    fs.mkdirSync(path.join(localeDir, 'clips'), { recursive: true })
    const rows = clipsFor(5)
    fs.writeFileSync(path.join(localeDir, 'clips.tsv'), tsv(rows))
    const durations = rows.map(line => {
      const clip = line.split('\t')[1]
      return `${clip}\t${clip.startsWith('common_voice_cy_4') ? 0 : 3000}`
    })
    fs.writeFileSync(
      path.join(localeDir, 'clip_durations.tsv'),
      ['clip\tduration[ms]', ...durations].join('\n') + '\n',
    )
    const env = {
      type: 'full',
      locale: 'cy',
      releaseName: 'cv-corpus-test',
      releaseDirPath: tmp,
      problemClips: [],
    } as unknown as AppEnv

    await runFilterProblemClips(0)(env)()
    const result = await runRuleOfFive()(env)()

    expect(result._tag).toBe('Right')
    const left = columns(path.join(localeDir, 'clips.tsv'))
    expect(left).toHaveLength(8)
    expect(left.every(cols => cols[AGE] === '' && cols[GENDER] === '')).toBe(
      true,
    )
  })
})

describe('runRuleOfFive: the columns it reads', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-of-five-columns-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  // A variant's clips.tsv comes from CorporaCreator's files, not from this codebase's header
  it.each(['client_id', 'age', 'gender'] as const)(
    'fails on a clips.tsv with no %s column, whatever the speaker count',
    async column => {
      const drop = TSV_COLUMNS.indexOf(column)
      const without = (line: string) =>
        line
          .split('\t')
          .filter((_, i) => i !== drop)
          .join('\t')
      fs.mkdirSync(path.join(tmp, 'cy'))
      fs.writeFileSync(
        path.join(tmp, 'cy', 'clips.tsv'),
        tsv(clipsFor(7)).split('\n').map(without).join('\n'),
      )
      const env = { locale: 'cy', releaseDirPath: tmp } as unknown as AppEnv

      const result = await runRuleOfFive()(env)()

      expect(result).toEqual({
        _tag: 'Left',
        left: expect.objectContaining({
          message: expect.stringContaining(column),
        }),
      })
    },
  )
})
