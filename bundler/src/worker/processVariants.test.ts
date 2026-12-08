import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

jest.mock('../infrastructure/redis')
jest.mock('../infrastructure/queue')
jest.mock('../infrastructure/storage')
jest.mock('../core/releaseLogger', () => ({
  flushReleaseLogs: jest.fn(async () => undefined),
  hasOutcome: jest.fn(async () => false),
}))

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'variants-work-'))
jest.mock('../config', () => ({
  ...jest.requireActual('../config'),
  getTmpDir: () => workDir,
}))
jest.mock('../infrastructure/tar', () => ({ extractTar: jest.fn() }))
jest.mock('../core/compress', () => ({ ...jest.requireActual('../core/compress'), compressPipeline: jest.fn() }))
jest.mock('../core/upload', () => ({ uploadDataset: jest.fn() }))
jest.mock('../core/metadata', () => ({ metadataPipeline: jest.fn() }))
jest.mock('../core/localeData', () => ({ scanLocaleData: jest.fn() }))
jest.mock('../core/stats', () => ({ statsPipeline: jest.fn() }))
jest.mock('../core/cleanUp', () => ({ cleanUp: jest.fn() }))
jest.mock('../core/problemClips', () => ({
  ...jest.requireActual('../core/problemClips'),
  runUploadProblemClipLog: jest.fn(() => () => async () => ({ _tag: 'Right', right: undefined })),
  runPushProblemClipRows: jest.fn(() => () => async () => ({ _tag: 'Right', right: undefined })),
}))
jest.mock('../infrastructure/corporaCreator', () => ({
  ...jest.requireActual('../infrastructure/corporaCreator'),
  corporaCreatorPipeline: jest.fn(),
}))

import { Job } from 'bullmq'
import { either as E, taskEither as TE } from 'fp-ts'
import { extractTar } from '../infrastructure/tar'
import { corporaCreatorPipeline } from '../infrastructure/corporaCreator'
import { compressPipeline } from '../core/compress'
import { metadataPipeline } from '../core/metadata'
import { scanLocaleData } from '../core/localeData'
import { cleanUp } from '../core/cleanUp'
import { runPushProblemClipRows, runUploadProblemClipLog } from '../core/problemClips'
import { Readable } from 'node:stream'
import { AppEnv, ProcessLocaleJob, VariantInfo } from '../types'
import {
  filterClipsTsvForVariant,
  filterClipDurationsForVariant,
  deriveVariantEnv,
  rewriteLocaleColumn,
  processVariants,
  recordVariantStallFailure,
} from './processVariants'
import { TSV_COLUMNS } from '../core/clips'
import { flushReleaseLogs, hasOutcome } from '../core/releaseLogger'
import { doesFileExistInBucket, streamDownloadFileFromBucket } from '../infrastructure/storage'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CLIPS_HEADER = TSV_COLUMNS.join('\t')

const makeClipsRow = (
  clipPath: string,
  variantName: string,
  locale = 'cy',
) =>
  `hash\t${clipPath}\tsid\ttext\t\t1\t0\t\t\t\t${variantName}\t${locale}\t`

const DURATIONS_HEADER = 'clip\tduration[ms]'

const makeJob = (overrides: Partial<ProcessLocaleJob> = {}): ProcessLocaleJob => ({
  type: 'variants',
  from: '2000-01-01',
  until: '2026-03-06',
  releaseName: 'cv-corpus-25.0-2026-03-06',
  languages: [],
  locale: 'cy',
  variants: [
    { variantToken: 'southwes', variantName: 'Southern Welsh', clipCount: 100 },
    { variantToken: 'northwes', variantName: 'Northern Welsh', clipCount: 50 },
  ],
  ...overrides,
})

// ---------------------------------------------------------------------------
// filterClipsTsvForVariant
// ---------------------------------------------------------------------------

describe('filterClipsTsvForVariant', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'variant-filter-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('filters clips matching the variant name', async () => {
    const srcPath = path.join(tmpDir, 'clips.tsv')
    const dstPath = path.join(tmpDir, 'out', 'clips.tsv')

    const content = [
      CLIPS_HEADER,
      makeClipsRow('a.mp3', 'Southern Welsh'),
      makeClipsRow('b.mp3', 'Northern Welsh'),
      makeClipsRow('c.mp3', 'Southern Welsh'),
    ].join('\n') + '\n'
    fs.writeFileSync(srcPath, content, 'utf-8')

    const count = await filterClipsTsvForVariant(srcPath, dstPath, 'Southern Welsh', 'cy-southwes')
    expect(count).toBe(2)

    const result = fs.readFileSync(dstPath, 'utf-8')
    expect(result).toContain('a.mp3')
    expect(result).toContain('c.mp3')
    expect(result).not.toContain('b.mp3')
  })

  it('rewrites locale column to compound locale', async () => {
    const srcPath = path.join(tmpDir, 'clips.tsv')
    const dstPath = path.join(tmpDir, 'out', 'clips.tsv')

    const content = [
      CLIPS_HEADER,
      makeClipsRow('a.mp3', 'Southern Welsh', 'cy'),
    ].join('\n') + '\n'
    fs.writeFileSync(srcPath, content, 'utf-8')

    await filterClipsTsvForVariant(srcPath, dstPath, 'Southern Welsh', 'cy-southwes')

    const result = fs.readFileSync(dstPath, 'utf-8')
    const dataLine = result.split('\n')[1]
    const cols = dataLine.split('\t')
    expect(cols[11]).toBe('cy-southwes') // locale column rewritten
  })

  it('returns 0 when no clips match', async () => {
    const srcPath = path.join(tmpDir, 'clips.tsv')
    const dstPath = path.join(tmpDir, 'out', 'clips.tsv')

    const content = [
      CLIPS_HEADER,
      makeClipsRow('a.mp3', 'Northern Welsh'),
    ].join('\n') + '\n'
    fs.writeFileSync(srcPath, content, 'utf-8')

    const count = await filterClipsTsvForVariant(srcPath, dstPath, 'Southern Welsh', 'cy-southwes')
    expect(count).toBe(0)
  })

  it('preserves the header in the output', async () => {
    const srcPath = path.join(tmpDir, 'clips.tsv')
    const dstPath = path.join(tmpDir, 'out', 'clips.tsv')

    const content = [
      CLIPS_HEADER,
      makeClipsRow('a.mp3', 'Southern Welsh'),
    ].join('\n') + '\n'
    fs.writeFileSync(srcPath, content, 'utf-8')

    await filterClipsTsvForVariant(srcPath, dstPath, 'Southern Welsh', 'cy-southwes')

    const result = fs.readFileSync(dstPath, 'utf-8')
    expect(result.split('\n')[0]).toBe(CLIPS_HEADER)
  })
})

// ---------------------------------------------------------------------------
// filterClipDurationsForVariant
// ---------------------------------------------------------------------------

describe('filterClipDurationsForVariant', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dur-filter-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('filters durations to matching clips and returns total duration', async () => {
    const srcPath = path.join(tmpDir, 'clip_durations.tsv')
    const dstPath = path.join(tmpDir, 'out_durations.tsv')

    const content = [
      DURATIONS_HEADER,
      'a.mp3\t5000',
      'b.mp3\t3000',
      'c.mp3\t7000',
    ].join('\n') + '\n'
    fs.writeFileSync(srcPath, content, 'utf-8')

    const matching = new Set(['a.mp3', 'c.mp3'])
    const totalMs = await filterClipDurationsForVariant(srcPath, dstPath, matching)

    expect(totalMs).toBe(12000) // 5000 + 7000
    const result = fs.readFileSync(dstPath, 'utf-8')
    expect(result).toContain('a.mp3')
    expect(result).toContain('c.mp3')
    expect(result).not.toContain('b.mp3')
  })

  it('leaves a malformed duration out of the total instead of making it NaN', async () => {
    const srcPath = path.join(tmpDir, 'clip_durations.tsv')
    const dstPath = path.join(tmpDir, 'out_durations.tsv')
    fs.writeFileSync(srcPath, [DURATIONS_HEADER, 'a.mp3\t5000', 'b.mp3\tabc', 'c.mp3\t', 'd.mp3\t7000'].join('\n') + '\n', 'utf-8')

    const totalMs = await filterClipDurationsForVariant(srcPath, dstPath, new Set(['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3']))

    expect(totalMs).toBe(12000)
  })

  it('returns 0 when source file does not exist', async () => {
    const dstPath = path.join(tmpDir, 'out_durations.tsv')
    const totalMs = await filterClipDurationsForVariant(
      '/nonexistent/clip_durations.tsv',
      dstPath,
      new Set(['a.mp3']),
    )
    expect(totalMs).toBe(0)
  })

  it('returns 0 when no clips match', async () => {
    const srcPath = path.join(tmpDir, 'clip_durations.tsv')
    const dstPath = path.join(tmpDir, 'out_durations.tsv')

    const content = [DURATIONS_HEADER, 'a.mp3\t5000'].join('\n') + '\n'
    fs.writeFileSync(srcPath, content, 'utf-8')

    const totalMs = await filterClipDurationsForVariant(srcPath, dstPath, new Set(['b.mp3']))
    expect(totalMs).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// deriveVariantEnv
// ---------------------------------------------------------------------------

describe('deriveVariantEnv', () => {
  const variant: VariantInfo = {
    variantToken: 'southwes',
    variantName: 'Southern Welsh',
    clipCount: 100,
  }

  it('sets locale to compound locale', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    expect(env.locale).toBe('cy-southwes')
  })

  it('sets releaseName to effective name with -variants suffix', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    expect(env.releaseName).toBe('cv-corpus-25.0-2026-03-06-variants')
  })

  it('sets type to variants', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    expect(env.type).toBe('variants')
  })

  it('uses base releaseName in tarball filename for short naming', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    // uploadPath directory uses effective name, filename uses base name
    expect(env.uploadPath).toBe(
      'cv-corpus-25.0-2026-03-06-variants/cv-corpus-25.0-2026-03-06-cy-southwes.tar.gz',
    )
  })

  it('sets releaseDirPath using effective release name', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    expect(env.releaseDirPath).toBe('/cache/cv-corpus-25.0-2026-03-06-variants')
  })

  it('sets clipsDirPath for compound locale', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    expect(env.clipsDirPath).toBe(
      '/cache/cv-corpus-25.0-2026-03-06-variants/cy-southwes/clips',
    )
  })

  it('initialises problemClips as empty array', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    expect(env.problemClips).toEqual([])
  })

  it('initialises clipCount as 0', () => {
    const env = deriveVariantEnv(makeJob(), variant, '/cache')
    expect(env.clipCount).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// rewriteLocaleColumn
// ---------------------------------------------------------------------------

describe('rewriteLocaleColumn', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewrite-locale-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('rewrites locale column from compound back to original', async () => {
    const header = 'client_id\tpath\tsentence_id\tsentence\tsentence_domain\tup_votes\tdown_votes\tage\tgender\taccents\tvariant\tlocale\tsegment'
    const row = 'hash\ta.mp3\tsid\ttext\t\t1\t0\t\t\t\tSouthern Welsh\tcy-southwes\t'
    const content = [header, row].join('\n') + '\n'
    fs.writeFileSync(path.join(tmpDir, 'validated.tsv'), content, 'utf-8')

    await rewriteLocaleColumn(tmpDir, ['validated.tsv'], 'cy-southwes', 'cy')

    const result = fs.readFileSync(path.join(tmpDir, 'validated.tsv'), 'utf-8')
    const dataLine = result.split('\n')[1]
    const cols = dataLine.split('\t')
    expect(cols[11]).toBe('cy') // locale column restored
  })

  it('does not throw for a file that does not exist', async () => {
    // Should not throw
    await rewriteLocaleColumn(tmpDir, ['nonexistent.tsv'], 'cy-southwes', 'cy')
  })

  it('skips files without a locale column', async () => {
    const content = 'clip\tduration[ms]\na.mp3\t5000\n'
    fs.writeFileSync(path.join(tmpDir, 'clip_durations.tsv'), content, 'utf-8')

    await rewriteLocaleColumn(tmpDir, ['clip_durations.tsv'], 'cy-southwes', 'cy')

    const result = fs.readFileSync(path.join(tmpDir, 'clip_durations.tsv'), 'utf-8')
    expect(result).toBe(content) // unchanged
  })

  it('processes multiple files', async () => {
    const header = 'client_id\tpath\tsentence_id\tsentence\tsentence_domain\tup_votes\tdown_votes\tage\tgender\taccents\tvariant\tlocale\tsegment'
    const row = 'hash\ta.mp3\tsid\ttext\t\t1\t0\t\t\t\tSouthern Welsh\tcy-southwes\t'
    const content = [header, row].join('\n') + '\n'

    fs.writeFileSync(path.join(tmpDir, 'validated.tsv'), content, 'utf-8')
    fs.writeFileSync(path.join(tmpDir, 'train.tsv'), content, 'utf-8')

    await rewriteLocaleColumn(tmpDir, ['validated.tsv', 'train.tsv'], 'cy-southwes', 'cy')

    for (const file of ['validated.tsv', 'train.tsv']) {
      const result = fs.readFileSync(path.join(tmpDir, file), 'utf-8')
      const cols = result.split('\n')[1].split('\t')
      expect(cols[11]).toBe('cy')
    }
  })
})

// ---------------------------------------------------------------------------
// processVariants: a failure's message reaches the process-log row
// ---------------------------------------------------------------------------

describe('processVariants failures', () => {
  const errorEnvs = () =>
    (flushReleaseLogs as jest.Mock).mock.calls
      .filter(([, status]) => status === 'error')
      .map(([env]) => env as AppEnv)

  beforeEach(() => (flushReleaseLogs as jest.Mock).mockClear())

  it('sets the error message of each variant when the full release tarball is not found', async () => {
    ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => () => TE.right(false))
    await processVariants({ data: makeJob() } as Job<ProcessLocaleJob>)

    const envs = errorEnvs()
    expect(envs).toHaveLength(2)
    for (const env of envs) expect(env.errorMessage).toContain('Full release tarball not found')
  })

  it('sets the error message of each variant when the tarball download fails', async () => {
    ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => () => TE.right(true))
    ;(streamDownloadFileFromBucket as jest.Mock).mockImplementation(() => () => {
      throw new Error('connection reset')
    })
    await processVariants({ data: makeJob() } as Job<ProcessLocaleJob>)

    const envs = errorEnvs()
    expect(envs).toHaveLength(2)
    for (const env of envs) expect(env.errorMessage).toContain('connection reset')
  })

  it('writes no error row for a variant that already has an outcome in this run', async () => {
    ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => () => TE.right(false))
    ;(hasOutcome as jest.Mock).mockImplementation(async (env: AppEnv) => env.uploadPath.includes('-southwes'))
    await processVariants({ data: makeJob() } as Job<ProcessLocaleJob>)
    ;(hasOutcome as jest.Mock).mockImplementation(async () => false)

    const envs = errorEnvs()
    expect(envs).toHaveLength(1)
    expect(envs[0].uploadPath).toContain('-northwes')
  })
})

// ---------------------------------------------------------------------------
// recordVariantStallFailure: a variant job BullMQ failed after two stalls
// ---------------------------------------------------------------------------

describe('recordVariantStallFailure', () => {
  const stallLimit = new Error('job stalled more than allowable limit')
  const stalled = { name: 'processVariants', data: makeJob() } as Job<ProcessLocaleJob>
  const errorEnvs = () =>
    (flushReleaseLogs as jest.Mock).mock.calls
      .filter(([, status]) => status === 'error')
      .map(([env]) => env as AppEnv)

  beforeEach(() => (flushReleaseLogs as jest.Mock).mockClear())

  it('writes an error row for each variant, with its clip count, so the run reaches its total', async () => {
    await recordVariantStallFailure(stalled, stallLimit)

    const envs = errorEnvs()
    expect(envs.map(e => e.uploadPath)).toEqual([
      expect.stringContaining('-southwes'),
      expect.stringContaining('-northwes'),
    ])
    expect(envs.map(e => e.clipCount)).toEqual([100, 50])
    for (const env of envs) expect(env.errorMessage).toContain('stalled more than allowable limit')
  })

  it('writes no error row for a variant that already has an outcome in this run', async () => {
    ;(hasOutcome as jest.Mock).mockImplementation(async (env: AppEnv) => env.uploadPath.includes('-southwes'))
    await recordVariantStallFailure(stalled, stallLimit)
    ;(hasOutcome as jest.Mock).mockImplementation(async () => false)

    const envs = errorEnvs()
    expect(envs).toHaveLength(1)
    expect(envs[0].uploadPath).toContain('-northwes')
  })

  it('ignores a failure that is not the stall limit', async () => {
    await recordVariantStallFailure(stalled, new Error('query failed'))
    expect(flushReleaseLogs).not.toHaveBeenCalled()
  })

  it('ignores a job that is not a variant job', async () => {
    await recordVariantStallFailure({ ...stalled, name: 'processLocale' } as Job<ProcessLocaleJob>, stallLimit)
    expect(flushReleaseLogs).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// The TSV rewrites: a write error rejects
// ---------------------------------------------------------------------------

describe('the variant TSV rewrites when the output cannot be written', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'variant-write-error-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // A promise that neither resolves nor rejects in time is reported as hung.
  const settled = async <T>(promise: Promise<T>) => {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        promise,
        new Promise(resolve => {
          timer = setTimeout(() => resolve('hung'), 2_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  it('filterClipsTsvForVariant rejects', async () => {
    const srcPath = path.join(tmpDir, 'clips.tsv')
    fs.writeFileSync(srcPath, [CLIPS_HEADER, makeClipsRow('a.mp3', 'Southern Welsh')].join('\n') + '\n', 'utf-8')
    // The output path is a directory: opening it for writing fails.
    const dstPath = path.join(tmpDir, 'out')
    fs.mkdirSync(dstPath)

    await expect(settled(filterClipsTsvForVariant(srcPath, dstPath, 'Southern Welsh', 'cy-southwes'))).rejects.toThrow(
      /EISDIR/,
    )
  })

  it('filterClipDurationsForVariant rejects', async () => {
    const srcPath = path.join(tmpDir, 'clip_durations.tsv')
    fs.writeFileSync(srcPath, [DURATIONS_HEADER, 'a.mp3\t5000'].join('\n') + '\n', 'utf-8')
    const dstPath = path.join(tmpDir, 'out')
    fs.mkdirSync(dstPath)

    await expect(settled(filterClipDurationsForVariant(srcPath, dstPath, new Set(['a.mp3'])))).rejects.toThrow(/EISDIR/)
  })
})

afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// processVariants: the rule of five per variant archive
// ---------------------------------------------------------------------------

describe('processVariants: demographics of a variant archive', () => {
  const LOCALE = 'cy'
  const job = makeJob({ force: true })
  const row = (speaker: string, clip: string, variant: string) => {
    const cols: Record<(typeof TSV_COLUMNS)[number], string> = {
      client_id: speaker, path: clip, sentence_id: 'sid', sentence: 'text', sentence_domain: '',
      up_votes: '1', down_votes: '0', age: 'twenties', gender: 'female', accents: '',
      variant, locale: LOCALE, segment: '',
    }
    return TSV_COLUMNS.map(c => cols[c]).join('\t')
  }

  // A 6-speaker language: Southern Welsh is spoken by 3 of them, Northern Welsh by 5.
  const rows = [
    ...[0, 1, 2].map(i => row(`spk${i}`, `s${i}.mp3`, 'Southern Welsh')),
    ...[1, 2, 3, 4, 5].map(i => row(`spk${i}`, `n${i}.mp3`, 'Northern Welsh')),
  ]

  // The variant's clips.tsv as CorporaCreator is about to read it, by compound locale.
  let seen: Record<string, string[][]>

  beforeEach(() => {
    seen = {}
    const releaseDir = path.join(workDir, job.releaseName)
    ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => (p: string) =>
      TE.right(!p.includes('-variants/')),
    )
    ;(streamDownloadFileFromBucket as jest.Mock).mockImplementation(() => () => Readable.from(['x']))
    ;(extractTar as jest.Mock).mockImplementation(() => async () => {
      const localeDir = path.join(releaseDir, LOCALE)
      fs.mkdirSync(path.join(localeDir, 'clips'), { recursive: true })
      for (const r of rows) fs.writeFileSync(path.join(localeDir, 'clips', r.split('\t')[1]), 'audio')
      fs.writeFileSync(path.join(localeDir, 'validated.tsv'), [CLIPS_HEADER, ...rows].join('\n') + '\n')
      fs.writeFileSync(path.join(localeDir, 'invalidated.tsv'), CLIPS_HEADER + '\n')
      fs.writeFileSync(path.join(localeDir, 'other.tsv'), CLIPS_HEADER + '\n')
      return E.right(undefined)
    })
    ;(corporaCreatorPipeline as jest.Mock).mockImplementation((compound: string, dir: string) => async () => {
      seen[compound] = fs
        .readFileSync(path.join(dir, compound, 'clips.tsv'), 'utf-8')
        .trim()
        .split('\n')
        .slice(1)
        .map(line => line.split('\t'))
      return E.left(new Error('stop here'))
    })
  })

  it('blanks age and gender of a 3-speaker variant and keeps those of a 5-speaker variant', async () => {
    await processVariants({ data: job } as Job<ProcessLocaleJob>)

    const demographics = (compound: string) =>
      seen[compound].map(cols => [cols[TSV_COLUMNS.indexOf('age')], cols[TSV_COLUMNS.indexOf('gender')]])
    expect(demographics('cy-southwes')).toEqual([['', ''], ['', ''], ['', '']])
    expect(demographics('cy-northwes')).toEqual(Array(5).fill(['twenties', 'female']))
  })
})

// ---------------------------------------------------------------------------
// processVariants: the problem-clip push
// ---------------------------------------------------------------------------

describe('processVariants: a failed problem-clip push', () => {
  const job = makeJob({ force: true, variants: [{ variantToken: 'southwes', variantName: 'Southern Welsh', clipCount: 1 }] })
  const statuses = () => (flushReleaseLogs as jest.Mock).mock.calls.map(([env, status]) => [(env as AppEnv).errorMessage, status])

  beforeEach(() => {
    ;(flushReleaseLogs as jest.Mock).mockClear()
    const releaseDir = path.join(workDir, job.releaseName)
    ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => (p: string) => TE.right(!p.includes('-variants/')))
    ;(streamDownloadFileFromBucket as jest.Mock).mockImplementation(() => () => Readable.from(['x']))
    ;(extractTar as jest.Mock).mockImplementation(() => async () => {
      const localeDir = path.join(releaseDir, 'cy')
      const clipRow = TSV_COLUMNS.map(c => ({ path: 's0.mp3', variant: 'Southern Welsh', client_id: 'spk0', locale: 'cy' } as Record<string, string>)[c] ?? '').join('\t')
      fs.mkdirSync(path.join(localeDir, 'clips'), { recursive: true })
      fs.writeFileSync(path.join(localeDir, 'clips', 's0.mp3'), 'audio')
      fs.writeFileSync(path.join(localeDir, 'validated.tsv'), [CLIPS_HEADER, clipRow].join('\n') + '\n')
      fs.writeFileSync(path.join(localeDir, 'invalidated.tsv'), CLIPS_HEADER + '\n')
      fs.writeFileSync(path.join(localeDir, 'other.tsv'), CLIPS_HEADER + '\n')
      return E.right(undefined)
    })
    ;(corporaCreatorPipeline as jest.Mock).mockImplementation(() => async () => E.right(undefined))
    ;(compressPipeline as jest.Mock).mockImplementation(() => async () =>
      E.right({ streamed: true, tarballFilepath: 'x.tar.gz' }),
    )
    ;(metadataPipeline as jest.Mock).mockImplementation(() => async () => E.right(undefined))
    ;(scanLocaleData as jest.Mock).mockImplementation(() => async () => E.left(new Error('no scan')))
    ;(cleanUp as jest.Mock).mockImplementation(() => async () => E.right(undefined))
  })

  beforeEach(() => {
    ;(compressPipeline as jest.Mock).mockClear()
    ;(runUploadProblemClipLog as jest.Mock).mockImplementation(() => () => async () => E.right(undefined))
    ;(runPushProblemClipRows as jest.Mock).mockImplementation(() => () => async () => E.right(undefined))
  })

  it('is an error row when the log upload fails, and the archive is never built', async () => {
    ;(runUploadProblemClipLog as jest.Mock).mockImplementation(() => () => async () => E.left(new Error('log upload failed')))
    await processVariants({ data: job } as Job<ProcessLocaleJob>)

    expect(statuses()).toEqual([[expect.stringContaining('log upload failed'), 'error']])
    expect(compressPipeline).not.toHaveBeenCalled()
  })

  it('uploads the log before it builds the archive', async () => {
    const order: string[] = []
    ;(runUploadProblemClipLog as jest.Mock).mockImplementation(() => () => async () => {
      order.push('log')
      return E.right(undefined)
    })
    ;(compressPipeline as jest.Mock).mockImplementation(() => async () => {
      order.push('archive')
      return E.right({ streamed: true, tarballFilepath: 'x.tar.gz' })
    })
    await processVariants({ data: job } as Job<ProcessLocaleJob>)

    expect(order).toEqual(['log', 'archive'])
    expect(statuses()).toEqual([[undefined, 'success']])
  })

  it('stays a success row when only the release-wide rows fail', async () => {
    ;(runPushProblemClipRows as jest.Mock).mockImplementation(() => () => async () => E.left(new Error('rows failed')))
    await processVariants({ data: job } as Job<ProcessLocaleJob>)

    expect(statuses()).toEqual([[undefined, 'success']])
  })

  it('is a success row when both work', async () => {
    await processVariants({ data: job } as Job<ProcessLocaleJob>)

    expect(statuses()).toEqual([[undefined, 'success']])
  })
})

describe('processVariants: a variant already built', () => {
  const job = makeJob({ variants: [{ variantToken: 'southwes', variantName: 'Southern Welsh', clipCount: 1 }] })

  beforeEach(() => {
    ;(flushReleaseLogs as jest.Mock).mockClear()
    ;(doesFileExistInBucket as jest.Mock).mockImplementation(() => () => TE.right(true))
    ;(streamDownloadFileFromBucket as jest.Mock).mockImplementation(() => () => Readable.from(['x']))
    ;(extractTar as jest.Mock).mockImplementation(() => async () => {
      const localeDir = path.join(workDir, job.releaseName, 'cy')
      fs.mkdirSync(path.join(localeDir, 'clips'), { recursive: true })
      for (const f of ['validated.tsv', 'invalidated.tsv', 'other.tsv']) fs.writeFileSync(path.join(localeDir, f), CLIPS_HEADER + '\n')
      return E.right(undefined)
    })
  })

  it('writes a skipped row when the variant has no outcome in this run', async () => {
    ;(hasOutcome as jest.Mock).mockResolvedValue(false)
    await processVariants({ data: job } as Job<ProcessLocaleJob>)

    expect((flushReleaseLogs as jest.Mock).mock.calls.map(([, status]) => status)).toEqual(['skipped'])
  })

  it('writes no row when the variant already has one: a duplicate copy keeps its outcome', async () => {
    ;(hasOutcome as jest.Mock).mockResolvedValue(true)
    await processVariants({ data: job } as Job<ProcessLocaleJob>)

    expect(flushReleaseLogs).not.toHaveBeenCalled()
  })
})
