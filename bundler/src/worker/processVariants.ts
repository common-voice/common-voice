import * as fs from 'node:fs'
import { rm as rmAsync } from 'node:fs/promises'
import * as path from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'

import { either as E, task as T, taskEither as TE } from 'fp-ts'
import { Job } from 'bullmq'
import { pipe } from 'fp-ts/lib/function'

import { AppEnv, ProcessLocaleJob, VariantInfo } from '../types'
import {
  getDatasetBundlerBucketName,
  getTmpDir,
  RELEASE_LOG_KEY_TTL_SEC,
  redisKeys,
  STALL_LIMIT_REASON,
} from '../config'
import { generateTarFilename } from '../core/compress'
import { doesFileExistInBucket, streamDownloadFileFromBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import { logger } from '../infrastructure/logger'
import { extractTar } from '../infrastructure/tar'
import { concatFiles, prepareDir, rewriteLines, transformLines } from '../infrastructure/filesystem'
import { CORPORA_CREATOR_CLIP_SPLIT_FILES, CORPORA_CREATOR_FILES } from '../infrastructure/corporaCreator'
import { TSV_COLUMNS } from '../core/clips'
import { blankDemographicsBelowMinimum, MINIMUM_UNIQUE_SPEAKERS } from '../core/ruleOfFive'
import { flushReleaseLogs, hasOutcome } from '../core/releaseLogger'
import { compressPipeline } from '../core/compress'
import { uploadDataset } from '../core/upload'
import { statsPipeline } from '../core/stats'
import { scanLocaleData } from '../core/localeData'
import { metadataPipeline } from '../core/metadata'
import { corporaCreatorPipeline } from '../infrastructure/corporaCreator'
import {
  runFilterProblemClips,
  runPushProblemClipRows,
  runUploadProblemClipLog,
} from '../core/problemClips'
import { cleanUp } from '../core/cleanUp'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const VARIANT_COL_IDX = TSV_COLUMNS.indexOf('variant')
const LOCALE_COL_IDX = TSV_COLUMNS.indexOf('locale')

/** CC output files that contain a locale column and need rewriting */
const CC_FILES_WITH_LOCALE = [...CORPORA_CREATOR_FILES] as string[]

// ---------------------------------------------------------------------------
// Pure helpers (exported for testing)
// ---------------------------------------------------------------------------

/**
 * Filters clips.tsv rows to only those whose variant column matches `variantName`.
 * Rewrites the locale column to the compound locale (e.g. "cy-southwes") so that
 * CorporaCreator routes output to the correct subdirectory.
 *
 * Returns the number of matching clips (excluding header).
 */
export const filterClipsTsvForVariant = async (
  srcClipsTsv: string,
  dstClipsTsv: string,
  variantName: string,
  compoundLocale: string,
): Promise<number> => {
  fs.mkdirSync(path.dirname(dstClipsTsv), { recursive: true })

  let count = 0
  await transformLines(srcClipsTsv, dstClipsTsv, (line, index) => {
    if (index === 0) return line
    if (!line.trim()) return null
    const cols = line.split('\t')
    if (cols[VARIANT_COL_IDX] !== variantName) return null
    // HACK: Rewrite locale to compound so CC creates output in the
    // correct subdirectory (CC uses `os.path.join(directory, self.locale)`).
    // This will be undone after CC runs -- see rewriteLocaleColumn call below.
    cols[LOCALE_COL_IDX] = compoundLocale
    count++
    return cols.join('\t')
  })

  return count
}

/**
 * Filters clip_durations.tsv to only clips present in the variant.
 * Returns the total duration in ms of matching clips.
 */
export const filterClipDurationsForVariant = async (
  srcDurationsPath: string,
  dstDurationsPath: string,
  matchingClipPaths: Set<string>,
): Promise<number> => {
  if (!fs.existsSync(srcDurationsPath)) return 0

  let totalDurationMs = 0
  await transformLines(srcDurationsPath, dstDurationsPath, (line, index) => {
    if (index === 0) return line
    if (!line.trim()) return null
    const [clip, durationStr] = line.split('\t')
    if (!matchingClipPaths.has(clip)) return null
    // A malformed duration (empty or not a number) is not measured: it stays
    // out of the total.
    if (durationStr?.trim() && Number.isFinite(Number(durationStr))) {
      totalDurationMs += Number(durationStr)
    } else {
      logger.warn('VARIANTS', `Malformed duration "${durationStr ?? ''}" for ${clip}, left out of the total`)
    }
    return line
  })

  return totalDurationMs
}

/**
 * Derives the AppEnv for a single variant within a locale job.
 *
 * Key naming decisions:
 * - `locale` = compound (e.g. "cy-southwes") -- used by CC and pipeline steps
 * - `releaseName` = effective name with "-variants" suffix -- used for GCS paths and Redis keys
 * - `uploadPath` uses effective release name for directory, base release name for filename
 */
export const deriveVariantEnv = (
  jobData: ProcessLocaleJob,
  variant: VariantInfo,
  tmpDir: string,
): AppEnv => {
  const baseReleaseName = jobData.releaseName
  const effectiveReleaseName = `${baseReleaseName}-variants`
  const compoundLocale = `${jobData.locale}-${variant.variantToken}`

  const releaseDirPath = path.join(tmpDir, effectiveReleaseName)
  // Tarball filename uses BASE release name for short naming
  const tarFilename = generateTarFilename(compoundLocale, baseReleaseName)
  const uploadPath = `${effectiveReleaseName}/${tarFilename}`

  return {
    ...jobData,
    locale: compoundLocale,
    releaseName: effectiveReleaseName,
    type: 'variants',
    releaseDirPath,
    clipsDirPath: path.join(releaseDirPath, compoundLocale, 'clips'),
    releaseTarballsDirPath: path.join(releaseDirPath, 'tarballs'),
    uploadPath,
    problemClips: [],
    clipCount: 0,
    startTimestamp: new Date().toISOString(),
  }
}

// ---------------------------------------------------------------------------
// rewriteLocaleColumn -- rewrite locale column in CC output TSV files
// ---------------------------------------------------------------------------

/**
 * Rewrites the `locale` column in TSV files from `fromLocale` to `toLocale`.
 *
 * Used to undo the CorporaCreator locale hack: CC uses the locale column
 * for output directory routing (`os.path.join(directory, self.locale)`), so
 * we temporarily set it to a compound name (e.g. "cy-southwes") before CC.
 * After CC, we rewrite back to the original locale (e.g. "cy") so that
 * tarball consumers see the correct locale.
 *
 * Only processes files that exist; silently skips missing ones.
 */
export const rewriteLocaleColumn = async (
  dir: string,
  filenames: string[],
  fromLocale: string,
  toLocale: string,
): Promise<void> => {
  for (const filename of filenames) {
    const filepath = path.join(dir, filename)
    if (!fs.existsSync(filepath)) continue

    // The header names the locale column; a file without one is rewritten unchanged.
    let localeIdx = -1
    await rewriteLines(filepath, (line, index) => {
      if (index === 0) {
        localeIdx = line.split('\t').indexOf('locale')
        return line
      }
      if (localeIdx === -1 || !line.trim()) return line
      const cols = line.split('\t')
      if (cols[localeIdx] === fromLocale) {
        cols[localeIdx] = toLocale
      }
      return cols.join('\t')
    })

    if (localeIdx !== -1)
      logger.debug(
        'PIPELINE-TOOLS',
        `[${filename}] Rewrote locale column: ${fromLocale} -> ${toLocale}`,
      )
  }
}

// ---------------------------------------------------------------------------
// linkMatchingClips -- hard-link MP3 files from full release to variant dir
// ---------------------------------------------------------------------------

const linkMatchingClips = (
  srcClipsDir: string,
  dstClipsDir: string,
  clipPaths: Set<string>,
): { linked: number; missing: string[] } => {
  fs.mkdirSync(dstClipsDir, { recursive: true })
  let linked = 0
  const missing: string[] = []
  for (const clipFile of clipPaths) {
    const src = path.join(srcClipsDir, clipFile)
    const dst = path.join(dstClipsDir, clipFile)
    if (fs.existsSync(src)) {
      try {
        fs.linkSync(src, dst)
        linked++
      } catch {
        // If hard-link fails (cross-device), fall back to copy
        fs.copyFileSync(src, dst)
        linked++
      }
    } else {
      missing.push(clipFile)
    }
  }
  return { linked, missing }
}

/**
 * Removes rows from clips.tsv whose path column references a missing MP3.
 * Returns the reduced set of clip paths that remain.
 */
const reconcileClipsTsv = async (
  clipsTsvPath: string,
  missingClips: Set<string>,
): Promise<Set<string>> => {
  const keptPaths = new Set<string>()
  await rewriteLines(clipsTsvPath, (line, index) => {
    if (index === 0) return line
    if (!line.trim()) return null
    const clipPath = line.split('\t')[1]
    if (!clipPath || missingClips.has(clipPath)) return null
    keptPaths.add(clipPath)
    return line
  })
  return keptPaths
}

/**
 * Extracts the set of clip filenames (path column) from a clips.tsv file.
 */
const extractClipPaths = async (clipsTsvPath: string): Promise<Set<string>> => {
  const rl = createInterface({
    input: fs.createReadStream(clipsTsvPath, { encoding: 'utf-8' }),
    crlfDelay: Infinity,
  })
  const paths = new Set<string>()
  let isHeader = true
  // path is column index 1 (after client_id)
  for await (const line of rl) {
    if (isHeader) { isHeader = false; continue }
    if (!line.trim()) continue
    const clipPath = line.split('\t')[1]
    if (clipPath) paths.add(clipPath)
  }
  return paths
}

// ---------------------------------------------------------------------------
// reconstructClipsTsv -- rebuild clips.tsv from CC output files
// ---------------------------------------------------------------------------

/**
 * Reconstructs clips.tsv by concatenating validated.tsv + invalidated.tsv + other.tsv
 * from the extracted full release tarball. This is the same pattern used by
 * generateStatistics -> runGenerateClipsTsv in dataset.ts.
 */
const reconstructClipsTsv = (
  locale: string,
  releaseDir: string,
): TE.TaskEither<Error, void> => {
  const clipsTsvPath = path.join(releaseDir, locale, 'clips.tsv')
  const filepaths = CORPORA_CREATOR_CLIP_SPLIT_FILES.map(f =>
    path.join(releaseDir, locale, f),
  )

  // Remove any pre-existing clips.tsv so the append-mode concatFiles calls
  // start from a clean slate. Without this, a stale clips.tsv left over from
  // an earlier pipeline run (e.g. the full release that produced the tarball)
  // would survive tar extraction (clips.tsv is excluded from the tarball) and
  // the CC output rows would be appended to it, doubling the entries.
  if (fs.existsSync(clipsTsvPath)) {
    fs.rmSync(clipsTsvPath)
  }

  return pipe(
    TE.Do,
    TE.chain(() => concatFiles(filepaths[0], clipsTsvPath)),
    TE.chain(() =>
      concatFiles(filepaths[1], clipsTsvPath, { skipFirstLine: true }),
    ),
    TE.chain(() =>
      concatFiles(filepaths[2], clipsTsvPath, { skipFirstLine: true }),
    ),
  )
}

/**
 * Writes an error row for each variant of a job that BullMQ failed itself
 * after it stalled twice (the pods running it stopped), as processVariants
 * never ran to write them. Called from the worker's 'failed' event. A variant
 * with an outcome keeps it. A variant job keeps no heartbeat: should a pod
 * still build a variant, its outcome replaces the error (the error row stays
 * in the process log).
 */
export const recordVariantStallFailure = async (
  job: Job<ProcessLocaleJob>,
  err: Error,
): Promise<void> => {
  if (job.name !== 'processVariants' || err.message !== STALL_LIMIT_REASON) return
  const { locale, variants } = job.data
  if (!variants || variants.length === 0) return
  const failure = `${STALL_LIMIT_REASON}: the pods running it stopped twice`
  logger.error('VARIANTS', `[${locale}] FAILED: ${failure}`)
  await flushVariantErrors(job.data, variants, getTmpDir(), failure)
}

// ---------------------------------------------------------------------------
// processVariants -- main entry point
// ---------------------------------------------------------------------------

/** Flushes an error row, with the failure's message, for every variant of the job. */
const flushVariantErrors = async (
  jobData: ProcessLocaleJob,
  variants: VariantInfo[],
  tmpDir: string,
  failure: string,
): Promise<void> => {
  for (const variant of variants) {
    const env = deriveVariantEnv(jobData, variant, tmpDir)
    // A variant with an outcome in this run keeps it.
    if (await hasOutcome(env)) continue
    env.clipCount = variant.clipCount
    env.errorMessage = failure
    await flushReleaseLogs(env, 'error')
  }
}

export const processVariants = async (job: Job<ProcessLocaleJob>) => {
  const { locale, releaseName, variants } = job.data
  const tmpDir = getTmpDir()
  const bucketName = getDatasetBundlerBucketName()

  // 1. VALIDATE
  if (!variants || variants.length === 0) {
    logger.error('VARIANTS', `[${locale}] No variants found in job data`)
    return
  }

  // 2. GUARD: Check full release tarball exists in GCS
  // Variant releases source clips from the same release (-r), not a previous one.
  const fullTarFilename = generateTarFilename(locale, releaseName)
  const fullTarGcsPath = `${releaseName}/${fullTarFilename}`

  const fullExists = await pipe(
    doesFileExistInBucket(bucketName)(fullTarGcsPath),
    TE.getOrElse(() => T.of(false)),
  )()

  if (!fullExists) {
    const failure = `Full release tarball not found at ${fullTarGcsPath}. Run -t full first before -t variants.`
    logger.error('VARIANTS', `[${locale}] ${failure}`)
    await flushVariantErrors(job.data, variants, tmpDir, failure)
    return
  }

  // 3. Download + extract full release tarball
  const fullTarLocalPath = path.join(tmpDir, fullTarFilename)

  logger.info('VARIANTS', `[${locale}] Downloading full release tarball: ${fullTarGcsPath}`)
  const downloadResult = await pipe(
    TE.tryCatch(async () => {
      const writeStream = fs.createWriteStream(fullTarLocalPath)
      await pipeline(
        streamDownloadFileFromBucket(bucketName)(fullTarGcsPath),
        writeStream,
      )
    }, (err: unknown) => Error(String(err))),
  )()

  if (E.isLeft(downloadResult)) {
    const failure = `Failed to download full tarball: ${String(downloadResult.left)}`
    logger.error('VARIANTS', `[${locale}] ${failure}`)
    await flushVariantErrors(job.data, variants, tmpDir, failure)
    return
  }

  // Extract into tmpDir -- tar will recreate the releaseName/locale/ structure
  logger.info('VARIANTS', `[${locale}] Extracting full release tarball`)
  const extractResult = await extractTar(fullTarLocalPath, tmpDir)()
  if (E.isLeft(extractResult)) {
    const failure = `Failed to extract tarball: ${String(extractResult.left)}`
    logger.error('VARIANTS', `[${locale}] ${failure}`)
    await flushVariantErrors(job.data, variants, tmpDir, failure)
    return
  }

  // The tarball extracts to releaseName/locale/ structure
  const fullReleaseDir = path.join(tmpDir, releaseName)
  const fullLocaleDir = path.join(fullReleaseDir, locale)

  // 4. Reconstruct clips.tsv from CC output (validated + invalidated + other)
  logger.info('VARIANTS', `[${locale}] Reconstructing clips.tsv from CC output`)
  const clipsTsvResult = await reconstructClipsTsv(locale, fullReleaseDir)()
  if (E.isLeft(clipsTsvResult)) {
    const failure = `Failed to reconstruct clips.tsv: ${String(clipsTsvResult.left)}`
    logger.error('VARIANTS', `[${locale}] ${failure}`)
    await flushVariantErrors(job.data, variants, tmpDir, failure)
    return
  }

  const srcClipsTsv = path.join(fullLocaleDir, 'clips.tsv')
  const srcDurationsPath = path.join(fullLocaleDir, 'clip_durations.tsv')
  const srcClipsDir = path.join(fullLocaleDir, 'clips')
  const effectiveReleaseName = `${releaseName}-variants`

  // 5. FOR EACH variant
  for (const variant of variants) {
    const compoundLocale = `${locale}-${variant.variantToken}`
    const env = deriveVariantEnv(job.data, variant, tmpDir)
    env.clipCount = variant.clipCount

    logger.info('', '-- -- -- -- -- -- -- -- -- -- -- -- -- -- -- -- -- -- --')
    logger.info(
      'VARIANTS',
      `[${compoundLocale}] Processing variant: ${variant.variantName} (${variant.clipCount} clips)${job.data.force ? ' | FORCE' : ''}`,
    )

    try {
      // 5a. Skip check: Redis done-set + GCS existence
      // --force bypasses both checks, re-creating and overwriting the variant tarball.
      if (!job.data.force) {
        const isDoneInRedis =
          (await redisClient.sismember(redisKeys.done(effectiveReleaseName), compoundLocale)) > 0

        if (isDoneInRedis) {
          logger.info('VARIANTS', `[${compoundLocale}] Already done (Redis), skipping`)
          if (!(await hasOutcome(env))) await flushReleaseLogs(env, 'skipped')
          continue
        }

        const variantTarFilename = generateTarFilename(compoundLocale, releaseName)
        const variantGcsPath = `${effectiveReleaseName}/${variantTarFilename}`

        const existsInGcs = await pipe(
          doesFileExistInBucket(bucketName)(variantGcsPath),
          TE.getOrElse(() => T.of(false)),
        )()

        if (existsInGcs) {
          await redisClient.sadd(redisKeys.done(effectiveReleaseName), compoundLocale)
          await redisClient.expire(redisKeys.done(effectiveReleaseName), RELEASE_LOG_KEY_TTL_SEC)
          logger.info('VARIANTS', `[${compoundLocale}] Already exists in GCS, skipping`)
          if (!(await hasOutcome(env))) await flushReleaseLogs(env, 'skipped')
          continue
        }
      }

      // 5b. Filter clips.tsv for this variant
      const variantDir = path.join(env.releaseDirPath, compoundLocale)
      const variantClipsTsv = path.join(variantDir, 'clips.tsv')
      const matchCount = await filterClipsTsvForVariant(
        srcClipsTsv,
        variantClipsTsv,
        variant.variantName,
        compoundLocale,
      )

      if (matchCount === 0) {
        logger.warn('VARIANTS', `[${compoundLocale}] No clips matched variant "${variant.variantName}", skipping`)
        await flushReleaseLogs(env, 'skipped')
        continue
      }

      logger.info('VARIANTS', `[${compoundLocale}] ${matchCount} clips matched`)

      // 5c. Hard-link matching MP3 files
      let clipPaths = await extractClipPaths(variantClipsTsv)
      const variantClipsDir = path.join(variantDir, 'clips')
      const linkResult = linkMatchingClips(srcClipsDir, variantClipsDir, clipPaths)
      logger.info('VARIANTS', `[${compoundLocale}] Linked ${linkResult.linked} MP3 files`)

      // Defense-in-depth: if some TSV entries have no matching MP3, drop them
      // from clips.tsv so CorporaCreator and the tarball stay consistent.
      if (linkResult.missing.length > 0) {
        logger.warn(
          'VARIANTS',
          `[${compoundLocale}] ${linkResult.missing.length} clip(s) in TSV but missing from source -- removing from clips.tsv`,
        )
        const missingSet = new Set(linkResult.missing)
        clipPaths = await reconcileClipsTsv(variantClipsTsv, missingSet)
      }

      // 5d. Filter clip_durations.tsv
      const variantDurationsPath = path.join(variantDir, 'clip_durations.tsv')
      const rawDurationInMs = await filterClipDurationsForVariant(
        srcDurationsPath,
        variantDurationsPath,
        clipPaths,
      )
      logger.info('VARIANTS', `[${compoundLocale}] Total duration: ${rawDurationInMs} ms`)

      // 5e. Problem-clip filter (reads clip_durations.tsv, rewrites clips.tsv)
      const problemClipResult = await runFilterProblemClips(rawDurationInMs)(env)()
      const totalDurationInMs = E.isRight(problemClipResult)
        ? problemClipResult.right
        : rawDurationInMs

      // The speakers left after the filter are this archive's cohort: fewer
      // than the minimum and age and gender are blanked.
      if (await blankDemographicsBelowMinimum(variantClipsTsv, MINIMUM_UNIQUE_SPEAKERS)) {
        logger.info('VARIANTS', `[${compoundLocale}] Fewer than ${MINIMUM_UNIQUE_SPEAKERS} speakers: age and gender blanked`)
      }

      // 5f. Run CorporaCreator
      const ccResult = await corporaCreatorPipeline(compoundLocale, env.releaseDirPath)()
      if (E.isLeft(ccResult)) {
        env.errorMessage = String(ccResult.left)
        logger.error('VARIANTS', `[${compoundLocale}] CorporaCreator failed: ${env.errorMessage}`)
        await flushReleaseLogs(env, 'error')
        continue
      }

      // 5g. UNDO HACK: Rewrite locale column back to original locale in CC output files.
      // CC wrote the compound locale (e.g. "cy-southwes") because it uses the locale column
      // for directory routing. Tarball consumers should see the real locale (e.g. "cy").
      await rewriteLocaleColumn(
        path.join(env.releaseDirPath, compoundLocale),
        CC_FILES_WITH_LOCALE,
        compoundLocale,
        locale,
      )

      // 5h. The variant's problem-clip log goes up before its archive: a rerun
      // skips a variant whose archive exists, so the log must already be there.
      const logResult = await runUploadProblemClipLog()(env)()
      if (E.isLeft(logResult)) {
        env.errorMessage = String(logResult.left)
        logger.error('VARIANTS', `[${compoundLocale}] Problem-clip log failed: ${env.errorMessage}`)
        await flushReleaseLogs(env, 'error')
        continue
      }

      // 5i. Compress -- tarball named with BASE releaseName (short name)
      const tarballsDir = env.releaseTarballsDirPath
      prepareDir(tarballsDir)()

      const compressResult = await compressPipeline(
        compoundLocale,
        releaseName, // base release name for short tarball filename
        env.releaseDirPath,
        tarballsDir,
        'variants',
        undefined,
        variant.clipCount,
        effectiveReleaseName, // GCS directory: ${baseReleaseName}-variants
      )()

      if (E.isLeft(compressResult)) {
        env.errorMessage = String(compressResult.left)
        logger.error('VARIANTS', `[${compoundLocale}] Compress failed: ${env.errorMessage}`)
        await flushReleaseLogs(env, 'error')
        continue
      }

      const cr = compressResult.right

      // 5j. Upload tarball to GCS -- skip when already streamed during compress
      if (!cr.streamed) {
        const uploadResult = await uploadDataset(cr.tarballFilepath, effectiveReleaseName)()
        if (E.isLeft(uploadResult)) {
          env.errorMessage = String(uploadResult.left)
          logger.error('VARIANTS', `[${compoundLocale}] Upload failed: ${env.errorMessage}`)
          await flushReleaseLogs(env, 'error')
          continue
        }
      }

      // 5k. Upload metadata
      const metaResult = await metadataPipeline(
        compoundLocale,
        effectiveReleaseName,
        env.releaseDirPath,
        tarballsDir,
      )()
      if (E.isLeft(metaResult)) {
        logger.warn('VARIANTS', `[${compoundLocale}] Metadata upload failed: ${String(metaResult.left)}`)
        // Non-fatal: continue to stats
      }

      // 5l. Scan locale data + Stats
      const scanResult = await scanLocaleData(
        path.join(env.releaseDirPath, compoundLocale),
        totalDurationInMs,
      )()

      if (E.isRight(scanResult)) {
        const statsResult = await statsPipeline(
          compoundLocale,
          scanResult.right,
          cr,
          effectiveReleaseName,
        )()
        if (E.isRight(statsResult)) {
          env.clipCount = statsResult.right.locales[compoundLocale]?.clips ?? 0
        }
      } else {
        logger.warn('VARIANTS', `[${compoundLocale}] Failed to scan locale data for stats: ${String(scanResult.left)}`)
      }

      // 5m. Cleanup variant dir + tarball
      const cleanResult = await cleanUp(
        compoundLocale,
        env.releaseDirPath,
        cr.tarballFilepath,
      )()
      if (E.isLeft(cleanResult)) {
        logger.warn('VARIANTS', `[${compoundLocale}] Cleanup failed: ${String(cleanResult.left)}`)
      }

      // 5n. Problem-clip rows into the release-wide list. A failure only
      // warns: the archive is out, and a rerun skips the variant anyway.
      const pushResult = await runPushProblemClipRows()(env)()
      if (E.isLeft(pushResult)) {
        logger.warn('VARIANTS', `[${compoundLocale}] Problem-clip rows not pushed (non-fatal): ${String(pushResult.left)}`)
      }

      // 5o. Mark done + flush release logs
      await redisClient.sadd(redisKeys.done(effectiveReleaseName), compoundLocale)
      await redisClient.expire(redisKeys.done(effectiveReleaseName), RELEASE_LOG_KEY_TTL_SEC)
      await flushReleaseLogs(env, 'success')

      logger.info('VARIANTS', `[${compoundLocale}] Variant completed successfully`)
    } catch (err) {
      env.errorMessage = String(err)
      logger.error('VARIANTS', `[${compoundLocale}] Unexpected error: ${env.errorMessage}`)
      // A throw after the variant's own row (from the done set, say) keeps that row.
      if (!(await hasOutcome(env))) await flushReleaseLogs(env, 'error')
    }
  }

  // 6. Clean up extracted full release source directory + downloaded tarball
  try {
    await rmAsync(fullReleaseDir, { recursive: true, force: true })
    await rmAsync(fullTarLocalPath, { force: true })
    logger.info('VARIANTS', `[${locale}] Cleaned up full release source`)
  } catch (err) {
    logger.warn('VARIANTS', `[${locale}] Cleanup of full release failed: ${String(err)}`)
  }
}
