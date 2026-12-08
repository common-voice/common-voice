import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  filterSourceCounts,
  scanClipsTsv,
  scanSentenceFiles,
  scanLocaleData,
} from './localeData'
import {
  CLIPS_TSV_HEADER,
  makeClipRow,
  toValidatedSentencesTsv,
  toUnvalidatedSentencesTsv,
  makeValidatedSentence,
  makeUnvalidatedSentence,
} from '../test-helpers/tsv'

// -- Temp dir setup ----------------------------------------------------------

let tmpDir: string
let localeDir: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-test-'))
  localeDir = path.join(tmpDir, 'en')
  fs.mkdirSync(localeDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

// -- filterSourceCounts ------------------------------------------------------

describe('filterSourceCounts', () => {
  it('keeps sources with count >= 5', () => {
    const result = filterSourceCounts({
      Wikipedia: 100,
      Europarl: 50,
    })
    expect(result).toEqual({ Wikipedia: 100, Europarl: 50 })
  })

  it('groups low-count sources under "Other"', () => {
    const result = filterSourceCounts({
      Wikipedia: 100,
      'John Doe': 2,
      'Jane Smith': 3,
    })
    expect(result).toEqual({ Wikipedia: 100, Other: 5 })
  })

  it('excludes empty/blank source keys', () => {
    const result = filterSourceCounts({
      '': 10,
      '  ': 5,
      Wikipedia: 20,
    })
    expect(result).toEqual({ Wikipedia: 20 })
  })

  it('groups every source under "Other" when all are below threshold', () => {
    const result = filterSourceCounts({
      'User A': 1,
      'User B': 2,
    })
    expect(result).toEqual({ Other: 3 })
  })

  it('returns empty for empty input', () => {
    const result = filterSourceCounts({})
    expect(result).toEqual({})
  })

  it('keeps sources at exactly the threshold', () => {
    const result = filterSourceCounts({ Wikipedia: 5 })
    expect(result).toEqual({ Wikipedia: 5 })
  })

  it('does not create "Other" when there are no low-count sources', () => {
    const result = filterSourceCounts({ Wikipedia: 10, Tatoeba: 8 })
    expect(result).not.toHaveProperty('Other')
  })
})

// -- scanClipsTsv ------------------------------------------------------------

describe('scanClipsTsv', () => {
  const writeClips = (rows: string[]) => {
    fs.writeFileSync(
      path.join(localeDir, 'clips.tsv'),
      [CLIPS_TSV_HEADER, ...rows].join('\n'),
    )
  }

  it('counts clips, speakers, and demographics', async () => {
    writeClips([
      makeClipRow({ client_id: 'u1', gender: 'male_masculine', age: 'twenties' }),
      makeClipRow({ client_id: 'u1', gender: 'male_masculine', age: 'twenties' }),
      makeClipRow({ client_id: 'u2', gender: 'female_feminine', age: 'thirties' }),
    ])

    const result = await scanClipsTsv(path.join(localeDir, 'clips.tsv'))()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.clips).toBe(3)
    expect(result.right.speakers).toBe(2)
    expect(result.right.genderCounts).toEqual({
      male_masculine: 2,
      female_feminine: 1,
    })
    expect(result.right.ageCounts).toEqual({
      twenties: 2,
      thirties: 1,
    })
    // Per-category unique speakers
    expect(result.right.genderSpeakers).toEqual({
      male_masculine: 1, // u1 only
      female_feminine: 1, // u2 only
    })
    expect(result.right.ageSpeakers).toEqual({
      twenties: 1,
      thirties: 1,
    })
  })

  it('counts variants and accents (skipping blank values)', async () => {
    writeClips([
      makeClipRow({ variant: 'Southern Welsh', accents: 'Welsh English' }),
      makeClipRow({ variant: 'Southern Welsh', accents: '' }),
      makeClipRow({ variant: '', accents: 'Welsh English' }),
    ])

    const result = await scanClipsTsv(path.join(localeDir, 'clips.tsv'))()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.variantCounts).toEqual({ 'Southern Welsh': 2 })
    expect(result.right.accentCounts).toEqual({ 'Welsh English': 2 })
    // Default client_id 'user1' for all rows → 1 unique speaker per category
    expect(result.right.variantSpeakers).toEqual({ 'Southern Welsh': 1 })
    expect(result.right.accentSpeakers).toEqual({ 'Welsh English': 1 })
  })

  it('splits comma-separated sentence_domain values', async () => {
    writeClips([
      makeClipRow({ sentence_domain: 'general,healthcare' }),
      makeClipRow({ sentence_domain: 'general' }),
    ])

    const result = await scanClipsTsv(path.join(localeDir, 'clips.tsv'))()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.domainCounts).toEqual({
      general: 2,
      healthcare: 1,
    })
    // Both clips come from default 'user1' → 1 unique speaker per domain
    expect(result.right.domainSpeakers).toEqual({
      general: 1,
      healthcare: 1,
    })
  })

  // A domain list may name a domain twice (`general,general`); a clip counts it once.
  it('counts a domain once per clip when the list repeats it', async () => {
    writeClips([
      makeClipRow({ sentence_domain: 'general,general,healthcare' }),
      makeClipRow({ sentence_domain: 'general' }),
    ])

    const result = await scanClipsTsv(path.join(localeDir, 'clips.tsv'))()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.domainCounts).toEqual({
      general: 2,
      healthcare: 1,
    })
  })

  // Two accents outside the predefined list both map to "": a clip counts once there.
  it('counts a clip once under "" when it lists several unlisted accents', async () => {
    writeClips([
      makeClipRow({ accents: 'Custom one|Custom two', client_id: 'u1' }),
      makeClipRow({ accents: 'Baksan|Custom one', client_id: 'u2' }),
    ])

    const result = await scanClipsTsv(
      path.join(localeDir, 'clips.tsv'),
      ['Baksan'],
    )()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.accentCounts).toEqual({ '': 2, Baksan: 1 })
    expect(result.right.accentSpeakers).toEqual({ '': 2, Baksan: 1 })
  })

  it('returns error for missing clips.tsv', async () => {
    const result = await scanClipsTsv(
      path.join(localeDir, 'clips.tsv'),
    )()
    expect(result._tag).toBe('Left')
  })

  it('handles header-only clips.tsv', async () => {
    writeClips([])

    const result = await scanClipsTsv(path.join(localeDir, 'clips.tsv'))()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.clips).toBe(0)
    expect(result.right.speakers).toBe(0)
    expect(result.right.variantCounts).toEqual({})
    expect(result.right.domainCounts).toEqual({})
    expect(result.right.genderSpeakers).toEqual({})
    expect(result.right.ageSpeakers).toEqual({})
    expect(result.right.variantSpeakers).toEqual({})
    expect(result.right.accentSpeakers).toEqual({})
    expect(result.right.domainSpeakers).toEqual({})
  })
  it('groups non-predefined accents under "" when predefined list is provided', async () => {
    writeClips([
      makeClipRow({ accents: 'Baksan', client_id: 'u1' }),
      makeClipRow({ accents: 'Gilahsteney', client_id: 'u2' }),
      makeClipRow({ accents: 'User typed something', client_id: 'u3' }),
      makeClipRow({ accents: 'Another custom', client_id: 'u3' }),
    ])

    const result = await scanClipsTsv(
      path.join(localeDir, 'clips.tsv'),
      ['Baksan', 'Gilahsteney', 'Besleney'],
    )()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.accentCounts).toEqual({
      'Baksan': 1,
      'Gilahsteney': 1,
      '': 2,  // user-submitted grouped
    })
    expect(result.right.accentSpeakers).toEqual({
      'Baksan': 1,
      'Gilahsteney': 1,
      '': 1,  // u3 contributed both user-submitted
    })
  })

  it('groups ALL accents under "" when predefined list is empty', async () => {
    writeClips([
      makeClipRow({ accents: 'Istanbul' }),
      makeClipRow({ accents: 'Some accent' }),
    ])

    const result = await scanClipsTsv(
      path.join(localeDir, 'clips.tsv'),
      [],  // empty predefined list = no predefined accents for this locale
    )()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.accentCounts).toEqual({ '': 2 })
  })

  it('does not filter accents when predefined list is undefined (no metadata)', async () => {
    writeClips([
      makeClipRow({ accents: 'Istanbul' }),
      makeClipRow({ accents: 'Some accent' }),
    ])

    const result = await scanClipsTsv(
      path.join(localeDir, 'clips.tsv'),
      // no predefined list passed -- legacy behavior
    )()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.accentCounts).toEqual({
      'Istanbul': 1,
      'Some accent': 1,
    })
  })
})

// -- scanSentenceFiles -------------------------------------------------------

describe('scanSentenceFiles', () => {
  it('counts validated sentences and extracts source + variant', async () => {
    fs.writeFileSync(
      path.join(localeDir, 'validated_sentences.tsv'),
      toValidatedSentencesTsv([
        makeValidatedSentence({ source: 'Wikipedia', variant: 'Southern Welsh' }),
        makeValidatedSentence({ source: 'Wikipedia', variant: 'Southern Welsh' }),
        makeValidatedSentence({ source: 'Tatoeba', variant: 'Northern Welsh' }),
      ]),
    )

    const result = await scanSentenceFiles(localeDir)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.validatedSentences).toBe(3)
    expect(result.right.sourceCounts).toEqual({
      // Both below threshold of 5 — grouped under Other
      Other: 3,
    })
    expect(result.right.sentenceVariantCounts).toEqual({
      'Southern Welsh': 2,
      'Northern Welsh': 1,
    })
  })

  it('extracts status breakdown from unvalidated sentences', async () => {
    fs.writeFileSync(
      path.join(localeDir, 'unvalidated_sentences.tsv'),
      toUnvalidatedSentencesTsv([
        makeUnvalidatedSentence({ status: 'rejected' }),
        makeUnvalidatedSentence({ status: 'rejected' }),
        makeUnvalidatedSentence({ status: 'pending' }),
        makeUnvalidatedSentence({ status: 'pending' }),
        makeUnvalidatedSentence({ status: 'pending' }),
      ]),
    )

    const result = await scanSentenceFiles(localeDir)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.unvalidatedSentences).toBe(5)
    expect(result.right.rejectedSentences).toBe(2)
    expect(result.right.pendingSentences).toBe(3)
  })

  it('merges variant counts from both sentence TSVs', async () => {
    fs.writeFileSync(
      path.join(localeDir, 'validated_sentences.tsv'),
      toValidatedSentencesTsv([
        makeValidatedSentence({ variant: 'Welsh' }),
        makeValidatedSentence({ variant: 'Welsh' }),
      ]),
    )
    fs.writeFileSync(
      path.join(localeDir, 'unvalidated_sentences.tsv'),
      toUnvalidatedSentencesTsv([
        makeUnvalidatedSentence({ variant: 'Welsh' }),
        makeUnvalidatedSentence({ variant: 'Scots' }),
      ]),
    )

    const result = await scanSentenceFiles(localeDir)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.sentenceVariantCounts).toEqual({
      Welsh: 3,
      Scots: 1,
    })
  })

  it('filters sources by threshold (>= 5 kept, rest grouped)', async () => {
    const rows = [
      ...Array.from({ length: 10 }, () =>
        makeValidatedSentence({ source: 'Wikipedia' }),
      ),
      ...Array.from({ length: 6 }, () =>
        makeValidatedSentence({ source: 'Europarl' }),
      ),
      makeValidatedSentence({ source: 'John Doe' }),
      makeValidatedSentence({ source: 'Jane Smith' }),
    ]
    fs.writeFileSync(
      path.join(localeDir, 'validated_sentences.tsv'),
      toValidatedSentencesTsv(rows),
    )

    const result = await scanSentenceFiles(localeDir)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.sourceCounts['Wikipedia']).toBe(10)
    expect(result.right.sourceCounts['Europarl']).toBe(6)
    expect(result.right.sourceCounts['Other']).toBe(2)
    expect(result.right.sourceCounts['John Doe']).toBeUndefined()
  })

  it('counts reported sentences from reported.tsv line count', async () => {
    const header = 'sentence_id\tsentence\tlocale\treason\n'
    const row = 'sid1\tBad sentence\ten\toffensive\n'
    fs.writeFileSync(
      path.join(localeDir, 'reported.tsv'),
      header + row + row + row,
    )

    const result = await scanSentenceFiles(localeDir)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.reportedSentences).toBe(3)
  })

  it('returns zeros when no sentence files exist', async () => {
    const result = await scanSentenceFiles(localeDir)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.validatedSentences).toBe(0)
    expect(result.right.unvalidatedSentences).toBe(0)
    expect(result.right.rejectedSentences).toBe(0)
    expect(result.right.pendingSentences).toBe(0)
    expect(result.right.reportedSentences).toBe(0)
    expect(result.right.sourceCounts).toEqual({})
    expect(result.right.sentenceVariantCounts).toEqual({})
  })

  it('skips blank variant values', async () => {
    fs.writeFileSync(
      path.join(localeDir, 'validated_sentences.tsv'),
      toValidatedSentencesTsv([
        makeValidatedSentence({ variant: '' }),
        makeValidatedSentence({ variant: 'Welsh' }),
      ]),
    )

    const result = await scanSentenceFiles(localeDir)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.sentenceVariantCounts).toEqual({ Welsh: 1 })
  })
})

// -- scanLocaleData (orchestrator) -------------------------------------------

describe('scanLocaleData', () => {
  const writeFullLocale = () => {
    // clips.tsv
    fs.writeFileSync(
      path.join(localeDir, 'clips.tsv'),
      [
        CLIPS_TSV_HEADER,
        makeClipRow({ client_id: 'u1', gender: 'male_masculine', age: 'twenties', variant: 'v1', sentence_domain: 'general' }),
        makeClipRow({ client_id: 'u2', gender: 'female_feminine', age: 'thirties', variant: '', sentence_domain: 'healthcare' }),
      ].join('\n'),
    )

    // CC output files
    const ccHeader = 'client_id\tpath\tsentence\n'
    const ccRow = 'u1\tclip1.mp3\tHello\n'
    fs.writeFileSync(path.join(localeDir, 'train.tsv'), ccHeader + ccRow.repeat(10))
    fs.writeFileSync(path.join(localeDir, 'dev.tsv'), ccHeader + ccRow.repeat(3))
    fs.writeFileSync(path.join(localeDir, 'test.tsv'), ccHeader + ccRow.repeat(3))
    fs.writeFileSync(path.join(localeDir, 'validated.tsv'), ccHeader + ccRow.repeat(15))
    fs.writeFileSync(path.join(localeDir, 'invalidated.tsv'), ccHeader + ccRow)
    fs.writeFileSync(path.join(localeDir, 'other.tsv'), ccHeader)

    // Sentence files
    fs.writeFileSync(
      path.join(localeDir, 'validated_sentences.tsv'),
      toValidatedSentencesTsv([
        makeValidatedSentence({ sentence: 'Sentence 1', source: 'Wikipedia' }),
        makeValidatedSentence({ sentence: 'Sentence 2', source: 'Wikipedia' }),
      ]),
    )
    fs.writeFileSync(
      path.join(localeDir, 'unvalidated_sentences.tsv'),
      toUnvalidatedSentencesTsv([
        makeUnvalidatedSentence({ status: 'pending' }),
        makeUnvalidatedSentence({ status: 'rejected' }),
      ]),
    )
    const reportedHeader = 'sentence_id\tsentence\tlocale\treason\n'
    fs.writeFileSync(
      path.join(localeDir, 'reported.tsv'),
      reportedHeader + 'sid1\tBad\ten\toffensive\n',
    )
  }

  it('produces a complete LocaleReleaseData', async () => {
    writeFullLocale()
    const totalDurationMs = 7_200_000 // 2 hours

    const result = await scanLocaleData(localeDir, totalDurationMs)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return
    const data = result.right

    // Clips scan
    expect(data.clips).toBe(2)
    expect(data.speakers).toBe(2)
    expect(data.genderCounts).toEqual({ male_masculine: 1, female_feminine: 1 })
    expect(data.genderSpeakers).toEqual({ male_masculine: 1, female_feminine: 1 })
    expect(data.variantCounts).toEqual({ v1: 1 })
    expect(data.variantSpeakers).toEqual({ v1: 1 })
    expect(data.domainCounts).toEqual({ general: 1, healthcare: 1 })
    expect(data.domainSpeakers).toEqual({ general: 1, healthcare: 1 })

    // CC buckets
    expect(data.buckets.train).toBe(10)
    expect(data.buckets.dev).toBe(3)
    expect(data.buckets.test).toBe(3)
    expect(data.buckets.validated).toBe(15)
    expect(data.buckets.invalidated).toBe(1)
    expect(data.buckets.other).toBe(0)

    // Sentence scan
    expect(data.validatedSentences).toBe(2)
    expect(data.unvalidatedSentences).toBe(2)
    expect(data.rejectedSentences).toBe(1)
    expect(data.pendingSentences).toBe(1)
    expect(data.reportedSentences).toBe(1)

    // Duration
    expect(data.totalDurationMs).toBe(7_200_000)
    expect(data.totalHrs).toBe(2)
    expect(data.avgDurationSecs).toBe(3600) // 7200000ms / 2 clips / 1000
    // validDurationSecs = round(avgDurationMs * validated) / 1000
    // avgDurationMs = 7200000/2 = 3600000, validated = 15
    // round(3600000 * 15) / 1000 = 54000000 / 1000 = 54000
    expect(data.validDurationSecs).toBe(54_000)

    // Sentence sample (should exist since we wrote validated_sentences.tsv)
    expect(data.sentencesSample.length).toBeGreaterThan(0)
  })

  it('returns error when clips.tsv is missing', async () => {
    // No files written at all
    const result = await scanLocaleData(localeDir, 0)()
    expect(result._tag).toBe('Left')
  })

  it('handles zero duration gracefully', async () => {
    fs.writeFileSync(
      path.join(localeDir, 'clips.tsv'),
      CLIPS_TSV_HEADER + '\n',
    )

    const result = await scanLocaleData(localeDir, 0)()
    expect(result._tag).toBe('Right')
    if (result._tag !== 'Right') return

    expect(result.right.clips).toBe(0)
    expect(result.right.avgDurationSecs).toBe(0)
    expect(result.right.totalHrs).toBe(0)
  })
})
