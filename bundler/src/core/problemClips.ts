import * as fs from 'node:fs'
import * as path from 'node:path'
import { createInterface } from 'node:readline'

import { readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { constVoid, pipe } from 'fp-ts/lib/function'

import { AppEnv, ProblemClip, ProblemClipReason } from '../types'
import {
  getDatasetBundlerBucketName,
  CLIP_DURATION_WARN_MS,
  MAX_AUDIO_DURATION_MS,
  MIN_AUDIO_DURATION_MS,
  MIN_AUDIO_SIZE_BYTES,
  RELEASE_LOG_KEY_TTL_SEC,
  redisKeys,
} from '../config'
import { redisClient } from '../infrastructure/redis'
import { logger } from '../infrastructure/logger'
import { downloadFileFromBucket, uploadToBucket } from '../infrastructure/storage'
import { sanitizeLicenseName } from './compress'

// ---------------------------------------------------------------------------
// The exclusion rules: one per measurement, used by the download, the filter and the carry
// ---------------------------------------------------------------------------

/** The reason a clip of this size in storage is left out, if any. */
export const sizeExclusion = (bytes: number): ProblemClipReason | undefined =>
  bytes <= MIN_AUDIO_SIZE_BYTES ? ProblemClipReason.TOO_SMALL : undefined

/** The reason a clip of this duration is left out, if any. */
export const durationExclusion = (ms: number): ProblemClipReason | undefined =>
  ms === 0
    ? ProblemClipReason.DURATION_ZERO
    : ms > MAX_AUDIO_DURATION_MS
      ? ProblemClipReason.TOO_LONG
      : undefined

// ---------------------------------------------------------------------------
// runFilterProblemClips
// ---------------------------------------------------------------------------

/**
 * Release-processing step that reads `clip_durations.tsv`, classifies each clip,
 * accumulates problem clips into `env.problemClips`, then for EXCLUDED clips:
 *   1. Rewrites `clips.tsv` to remove them (so they never reach validated/
 *      invalidated/other.tsv or CorporaCreator splits).
 *   2. Deletes the physical mp3 files from `clips/` so they are absent from
 *      the compressed tarball.
 *   3. Rewrites `clip_durations.tsv` to remove their entries so the file
 *      delivered to dataset users reflects only the clean subset.
 * Returns the corrected total duration (raw minus the sum of TOO_LONG durations).
 *
 * Runs for full and delta releases; a variant is cut from the full archive, which it
 * already filtered. No-op for statistics releases.
 */
export const runFilterProblemClips = (
  rawDurationInMs: number,
): RTE.ReaderTaskEither<AppEnv, Error, number> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ type, locale, releaseDirPath, problemClips }) => {
      // 'statistics' releases produce no tarball -- skip entirely.
      if (type === 'statistics') {
        return TE.right(rawDurationInMs)
      }

      return TE.tryCatch(async () => {
        const localeDir = path.join(releaseDirPath, locale)
        const durationsPath = path.join(localeDir, 'clip_durations.tsv')
        const clipsPath = path.join(localeDir, 'clips.tsv')

        // If clip_durations.tsv doesn't exist yet, skip classification.
        if (!fs.existsSync(durationsPath)) {
          logger.warn(
            'PROBLEM-CLIPS',
            `[${locale}] clip_durations.tsv not found, skipping duration filter`,
          )
          return rawDurationInMs
        }

        // Parse clip_durations.tsv -- format: two tab-separated columns with header
        // clip	duration[ms]
        // common_voice_en_1234.mp3	6120
        const durationMap = new Map<string, number>()
        {
          const rl = createInterface({
            input: fs.createReadStream(durationsPath, { encoding: 'utf-8' }),
            crlfDelay: Infinity,
          })
          let isHeader = true
          for await (const line of rl) {
            if (isHeader) { isHeader = false; continue }
            if (!line.trim()) continue
            const tab = line.indexOf('\t')
            if (tab < 0) continue
            const clip = line.slice(0, tab)
            const durationStr = line.slice(tab + 1)
            if (clip) {
              durationMap.set(clip, Number(durationStr))
            }
          }
        }

        const now = new Date().toISOString()
        let excludedDurationMs = 0
        const excludedClips = new Set<string>()

        for (const [clip, durationMs] of durationMap) {
          const excludedFor = durationExclusion(durationMs)
          if (excludedFor) {
            problemClips.push({
              path: clip,
              locale,
              reason: excludedFor,
              status: 'EXCLUDED',
              timestamp: now,
              value: durationMs,
            })
            excludedClips.add(clip)
            excludedDurationMs += durationMs
          } else if (durationMs > CLIP_DURATION_WARN_MS) {
            problemClips.push({
              path: clip,
              locale,
              reason: ProblemClipReason.LONG,
              status: 'WARN',
              timestamp: now,
              value: durationMs,
            })
          } else if (durationMs < MIN_AUDIO_DURATION_MS) {
            problemClips.push({
              path: clip,
              locale,
              reason: ProblemClipReason.TOO_SHORT,
              status: 'WARN',
              timestamp: now,
              value: durationMs,
            })
          }
        }

        // Rewrite clips.tsv removing only EXCLUDED clips (streaming).
        // The `path` column in clips.tsv is the second column (index 1).
        if (excludedClips.size > 0 && fs.existsSync(clipsPath)) {
          const tmpPath = clipsPath + '.tmp'
          const rl = createInterface({
            input: fs.createReadStream(clipsPath, { encoding: 'utf-8' }),
            crlfDelay: Infinity,
          })
          const ws = fs.createWriteStream(tmpPath, { encoding: 'utf-8' })
          let writeError: Error | null = null
          ws.on('error', err => { writeError = err })

          let isHeader = true
          for await (const line of rl) {
            if (writeError) break
            if (isHeader) {
              ws.write(line + '\n')
              isHeader = false
              continue
            }
            if (!line.trim()) continue
            const clipFile = line.split('\t')[1]
            if (!excludedClips.has(clipFile)) {
              ws.write(line + '\n')
            }
          }

          await new Promise<void>((resolve, reject) => {
            if (writeError) return reject(writeError)
            ws.on('finish', resolve)
            ws.on('error', reject)
            ws.end()
          })
          await fs.promises.rename(tmpPath, clipsPath)

          logger.info(
            'PROBLEM-CLIPS',
            `[${locale}] Removed ${excludedClips.size} excluded clip(s) from clips.tsv`,
          )
        }

        // Delete excluded mp3 files from disk and rewrite clip_durations.tsv.
        // Both are required so the tarball contains no ghost mp3 files and
        // clip_durations.tsv delivered to users reflects only the clean subset.
        if (excludedClips.size > 0) {
          const clipsDirPath = path.join(localeDir, 'clips')
          let deletedMp3Count = 0
          for (const clip of excludedClips) {
            try {
              await fs.promises.unlink(path.join(clipsDirPath, clip))
              deletedMp3Count++
            } catch (err: unknown) {
              const e = err as NodeJS.ErrnoException
              if (e && e.code === 'ENOENT') {
                // Already absent -- non-fatal.
                continue
              }
              logger.error(
                'PROBLEM-CLIPS',
                `[${locale}] Failed to delete excluded mp3 file ${path.join(clipsDirPath, clip)}: ${e && e.message ? e.message : String(err)}`,
              )
              throw err
            }
          }
          if (deletedMp3Count > 0) {
            logger.info(
              'PROBLEM-CLIPS',
              `[${locale}] Deleted ${deletedMp3Count} excluded mp3 file(s) from clips/`,
            )
          }

          // Rewrite clip_durations.tsv in-place: durationMap is already in
          // memory so no second read pass is needed.
          const tmpDurationsPath = durationsPath + '.tmp'
          {
            const dw = fs.createWriteStream(tmpDurationsPath, { encoding: 'utf-8' })
            let dwError: Error | null = null
            dw.on('error', err => { dwError = err })
            dw.write('clip\tduration[ms]\n')
            for (const [clip, durationMs] of durationMap) {
              if (!excludedClips.has(clip)) {
                dw.write(`${clip}\t${durationMs}\n`)
              }
            }
            await new Promise<void>((resolve, reject) => {
              if (dwError) return reject(dwError)
              dw.on('finish', resolve)
              dw.on('error', reject)
              dw.end()
            })
          }
          await fs.promises.rename(tmpDurationsPath, durationsPath)
          logger.info(
            'PROBLEM-CLIPS',
            `[${locale}] Rewrote clip_durations.tsv: removed ${excludedClips.size} excluded entry/entries`,
          )
        }

        const correctedDuration = rawDurationInMs - excludedDurationMs
        if (excludedClips.size === 0) {
          logger.info(
            'PROBLEM-CLIPS',
            `[${locale}] Total locale duration: ${rawDurationInMs} ms (no clips excluded)`,
          )
        } else {
          logger.info(
            'PROBLEM-CLIPS',
            `[${locale}] Total locale duration: ${rawDurationInMs} ms -> ${correctedDuration} ms` +
              ` (excluded ${excludedClips.size} clip(s), -${excludedDurationMs} ms)`,
          )
        }

        return correctedDuration
      }, reason => Error(String(reason)))
    }),
  )

// ---------------------------------------------------------------------------
// The problem-clip file (read by the next full build) and the report rows
// ---------------------------------------------------------------------------

export const PROBLEM_CLIPS_HEADER = 'path\tlocale\treason\tstatus\ttimestamp\tvalue'

/** One archive's problem clips in the bundler bucket; the next full build reads them. */
export const problemClipLogPath = (
  releaseName: string,
  locale: string,
  license?: string,
) =>
  `${releaseName}/logs/problem-clips/${locale}${license ? `-${sanitizeLicenseName(license)}` : ''}.tsv`

// Reasons measured in the audio itself, by the rule that gives each from its value. A
// FAILED_DOWNLOAD is not carried: storage is asked again.
const CARRIED_RULES: ReadonlyMap<string, (value: number) => ProblemClipReason | undefined> = new Map([
  [ProblemClipReason.TOO_SMALL, sizeExclusion],
  [ProblemClipReason.TOO_LONG, durationExclusion],
  [ProblemClipReason.DURATION_ZERO, durationExclusion],
])

/**
 * The excluded clips of an earlier release's archive whose reason today's rule still gives
 * from the logged value, by clip file name; a row with no value is not kept. No file or a
 * failed read gives none, with a warning: every clip missing on disk is then asked from
 * storage (slower, never wrong).
 */
export const readCarriedProblemClips = async (
  releaseName: string,
  locale: string,
  license?: string,
): Promise<Map<string, ProblemClip>> => {
  const logPath = problemClipLogPath(releaseName, locale, license)
  const file = await downloadFileFromBucket(getDatasetBundlerBucketName())(logPath)()
  const carried = new Map<string, ProblemClip>()
  if (file._tag === 'Left') {
    logger.warn(
      'PROBLEM-CLIPS',
      `[${locale}] No problem-clip file ${logPath} (${file.left.message}): every missing clip is asked from storage`,
    )
    return carried
  }
  for (const line of file.right.toString('utf-8').split('\n').slice(1)) {
    const [clipPath, clipLocale, reason, status, timestamp, value] = line.split('\t')
    const rule = CARRIED_RULES.get(reason)
    const measured = Number(value)
    if (status !== 'EXCLUDED' || !rule || !value || rule(measured) !== reason) continue
    carried.set(clipPath, {
      path: clipPath,
      locale: clipLocale,
      reason: reason as ProblemClipReason,
      status,
      timestamp,
      value: measured,
    })
  }
  return carried
}

const serialise = (problemClips: ProblemClip[]) =>
  problemClips.map(
    ({ path: p, locale: l, reason, status, timestamp, value }) =>
      `${p}\t${l}\t${reason}\t${status}\t${timestamp}\t${value ?? ''}`,
  )

/**
 * Full-release step, right after the problem-clip filter: uploads `env.problemClips` as
 * this archive's problem-clip file (`problemClipLogPath`), the header alone when there are
 * none, so the next full build can tell "none" from "no file". It runs before anything of
 * the archive is published: a failed upload fails the language, and a rerun builds it whole.
 *
 * No-op for other releases: a delta's clips are carried by the next full release, and a
 * variant is cut from the full archive, whose file holds its clips.
 */
export const runUploadProblemClips = (): RTE.ReaderTaskEither<AppEnv, Error, void> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ type, locale, license, releaseName, problemClips }) => {
      if (type !== 'full') {
        return TE.right(constVoid())
      }

      return TE.tryCatch(async () => {
        const rows = serialise(problemClips)
        const logPath = problemClipLogPath(releaseName, locale, license)
        const tsvContent = [PROBLEM_CLIPS_HEADER, ...rows].join('\n') + '\n'
        const uploaded = await uploadToBucket(getDatasetBundlerBucketName())(logPath)(
          Buffer.from(tsvContent, 'utf-8'),
        )()
        if (uploaded._tag === 'Left') throw uploaded.left
        logger.info(
          'PROBLEM-CLIPS',
          `[${locale}] Uploaded ${rows.length} problem-clip row(s) to ${logPath}`,
        )
      }, err => Error(String(err)))
    }),
  )

/**
 * Full-release step, after the archive is published: appends each row of
 * `env.problemClips` to the Redis list for cross-pod aggregation, once per built archive.
 *
 * The Redis list is read by `releaseLogger.flushReleaseLogs` which uploads a
 * combined TSV snapshot to GCS every N locales and at the end of the release.
 *
 * No-op for other releases, or when there are no problem clips.
 */
export const runPushProblemClips = (): RTE.ReaderTaskEither<
  AppEnv,
  Error,
  void
> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ type, locale, releaseName, problemClips }) => {
      if (type !== 'full' || problemClips.length === 0) {
        return TE.right(constVoid())
      }

      return TE.tryCatch(async () => {
        const rows = serialise(problemClips)
        const key = redisKeys.problemClips(releaseName)
        await redisClient.rpush(key, ...rows)
        await redisClient.expire(key, RELEASE_LOG_KEY_TTL_SEC)
        logger.info(
          'PROBLEM-CLIPS',
          `[${locale}] Pushed ${rows.length} problem-clip row(s) to Redis`,
        )
      }, err => Error(String(err)))
    }),
  )
