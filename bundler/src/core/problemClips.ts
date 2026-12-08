import * as fs from 'node:fs'
import * as path from 'node:path'
import { createInterface } from 'node:readline'

import { readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { constVoid, pipe } from 'fp-ts/lib/function'

import { AppEnv, ProblemClip, ProblemClipReason } from '../types'
import {
  CLIP_DURATION_WARN_MS,
  MAX_AUDIO_DURATION_MS,
  MIN_AUDIO_DURATION_MS,
  MIN_AUDIO_SIZE_BYTES,
  RELEASE_LOG_KEY_TTL_SEC,
  getDatasetBundlerBucketName,
  redisKeys,
} from '../config'
import { redisClient } from '../infrastructure/redis'
import { logger } from '../infrastructure/logger'
import { rewriteLines, writeChunk } from '../infrastructure/filesystem'
import {
  doesFileExistInBucket,
  downloadFileFromBucket,
  uploadToBucket,
} from '../infrastructure/storage'
import { sanitizeLicenseName } from './compress'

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
 * No-op for statistics releases only. Runs for full, variants, and delta releases.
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
        // Rows with a malformed duration, kept as written in a rewritten file
        const malformedLines: string[] = []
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
            if (!clip) continue
            // An empty or non-numeric duration says nothing about the clip:
            // it is not classified, as a clip with no row.
            if (durationStr.trim() === '' || !Number.isFinite(Number(durationStr))) {
              logger.warn(
                'PROBLEM-CLIPS',
                `[${locale}] ${clip}: malformed duration "${durationStr}" in clip_durations.tsv, clip not measured`,
              )
              malformedLines.push(line)
              continue
            }
            durationMap.set(clip, Number(durationStr))
          }
        }

        const now = new Date().toISOString()
        let excludedDurationMs = 0
        const excludedClips = new Set<string>()

        for (const [clip, durationMs] of durationMap) {
          if (durationMs === 0) {
            problemClips.push({
              path: clip,
              locale,
              reason: ProblemClipReason.DURATION_ZERO,
              status: 'EXCLUDED',
              timestamp: now,
              value: 0,
            })
            excludedClips.add(clip)
          } else if (durationMs > MAX_AUDIO_DURATION_MS) {
            problemClips.push({
              path: clip,
              locale,
              reason: ProblemClipReason.TOO_LONG,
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
          await rewriteLines(clipsPath, (line, index) => {
            if (index === 0) return line
            if (!line.trim()) return null
            return excludedClips.has(line.split('\t')[1]) ? null : line
          })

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
            await writeChunk(dw, 'clip\tduration[ms]\n')
            for (const [clip, durationMs] of durationMap) {
              if (!excludedClips.has(clip)) {
                await writeChunk(dw, `${clip}\t${durationMs}\n`)
              }
            }
            for (const line of malformedLines) await writeChunk(dw, line + '\n')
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
// runUploadProblemClipLog, runPushProblemClipRows
// ---------------------------------------------------------------------------

export const PROBLEM_CLIPS_HEADER = 'path\tlocale\treason\tstatus\ttimestamp\tvalue'

/** A language's problem-clip log, the next release's source of known reasons. */
export const problemClipLogPath = (
  releaseName: string,
  locale: string,
  license?: string,
): string =>
  `${releaseName}/logs/problem-clips/${locale}${license ? `-${sanitizeLicenseName(license)}` : ''}.tsv`

// Reasons that come from a clip's audio, which does not change: a later build
// keeps them without asking storage again. A clip not found in storage is
// asked again, in case it was uploaded since.
const CARRIED_REASONS: ReadonlySet<string> = new Set([
  ProblemClipReason.TOO_SMALL,
  ProblemClipReason.TOO_LONG,
  ProblemClipReason.DURATION_ZERO,
])

/**
 * Whether the current limits still give a carried row's reason, by the
 * comparisons the live checks make. A row without a value cannot be checked and
 * stays.
 */
const stillExcluded = (reason: string, value: string | undefined): boolean => {
  if (!value) return true
  if (reason === ProblemClipReason.TOO_LONG) return Number(value) > MAX_AUDIO_DURATION_MS
  if (reason === ProblemClipReason.TOO_SMALL) return Number(value) < MIN_AUDIO_SIZE_BYTES
  return true
}

/**
 * The clips a release excluded for their audio, from its log for one language,
 * by release file name; null when the release has no such log. A row the
 * current limits no longer give is left out, so the clip is asked for again.
 */
export const readCarriedProblemClips = (
  releaseName: string,
  locale: string,
  license?: string,
): TE.TaskEither<Error, Map<string, ProblemClip> | null> => {
  const logPath = problemClipLogPath(releaseName, locale, license)
  const bucket = getDatasetBundlerBucketName()
  return pipe(
    doesFileExistInBucket(bucket)(logPath),
    TE.chain(exists =>
      exists
        ? pipe(downloadFileFromBucket(bucket)(logPath), TE.map(String))
        : TE.right(null),
    ),
    TE.map(tsv => {
      if (tsv === null) return null
      const carried = new Map<string, ProblemClip>()
      for (const line of tsv.split('\n').slice(1)) {
        const [clip, rowLocale, reason, status, timestamp, value] = line.split('\t')
        if (!clip || status !== 'EXCLUDED' || !CARRIED_REASONS.has(reason)) continue
        if (!stillExcluded(reason, value)) continue
        carried.set(clip, {
          path: clip,
          locale: rowLocale,
          reason: reason as ProblemClipReason,
          status: 'EXCLUDED',
          timestamp,
          ...(value ? { value: Number(value) } : {}),
        })
      }
      return carried
    }),
  )
}

/** The TSV rows of `env.problemClips`, without the header. */
const problemClipRows = (problemClips: AppEnv['problemClips']): string[] =>
  problemClips.map(
    ({ path: p, locale: l, reason, status, timestamp, value }) =>
      `${p}\t${l}\t${reason}\t${status}\t${timestamp}\t${value ?? ''}`,
  )

/**
 * Full-release step: writes the language's problem clips as a TSV file to
 * `<releaseDirPath>/logs/` and uploads it to `problemClipLogPath`, header
 * alone when the language has none: the next release keeps the reasons from
 * it (`readCarriedProblemClips`). Runs before the archive, since a rerun skips
 * a language whose archive exists.
 *
 * No-op for delta and statistics releases: a full release carries the reasons.
 */
export const runUploadProblemClipLog = (): RTE.ReaderTaskEither<
  AppEnv,
  Error,
  void
> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ type, locale, license, releaseName, releaseDirPath, problemClips }) => {
      if (type !== 'full' && type !== 'variants') {
        return TE.right(constVoid())
      }

      return TE.tryCatch(async () => {
        const rows = problemClipRows(problemClips)

        // Write per-locale TSV to local filesystem, then upload it.
        const logsDir = path.join(releaseDirPath, 'logs')
        await fs.promises.mkdir(logsDir, { recursive: true })
        const tsvContent = [PROBLEM_CLIPS_HEADER, ...rows].join('\n') + '\n'
        const localPath = path.join(logsDir, `problem-clips-${locale}.tsv`)
        await fs.promises.writeFile(localPath, tsvContent, 'utf-8')
        logger.info(
          'PROBLEM-CLIPS',
          `[${locale}] Wrote ${rows.length} problem-clip row(s) to ${localPath}`,
        )
        const uploaded = await uploadToBucket(getDatasetBundlerBucketName())(
          problemClipLogPath(releaseName, locale, license),
        )(Buffer.from(tsvContent, 'utf-8'))()
        if (uploaded._tag === 'Left') throw uploaded.left
      }, err => Error(String(err)))
    }),
  )

/**
 * Full-release step: appends the language's problem-clip rows to the release's
 * Redis list for cross-pod aggregation. The list is read by
 * `releaseLogger.flushReleaseLogs`, which uploads a combined TSV snapshot to
 * GCS every N locales and at the end of the release. Runs after the archive,
 * so a language that fails before it adds no rows to the list.
 *
 * No-op for delta and statistics releases, and for a language with none.
 */
export const runPushProblemClipRows = (): RTE.ReaderTaskEither<
  AppEnv,
  Error,
  void
> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(({ type, locale, releaseName, problemClips }) => {
      if (type !== 'full' && type !== 'variants') {
        return TE.right(constVoid())
      }

      return TE.tryCatch(async () => {
        const rows = problemClipRows(problemClips)
        if (rows.length === 0) return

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
