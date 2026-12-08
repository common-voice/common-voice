import * as path from 'node:path'

import { either as E, task as T, taskEither as TE } from 'fp-ts'
import { Job } from 'bullmq'
import { pipe } from 'fp-ts/lib/function'
import { readerTaskEither as RTE } from 'fp-ts'
import { logger } from '../infrastructure/logger'
import { runFetchAllClipsForLocale } from '../core/clips'
import { runRuleOfFive } from '../core/ruleOfFive'
import { AppEnv, ProcessLocaleJob } from '../types'
import { runCorporaCreator } from '../infrastructure/corporaCreator'
import {
  generateTarFilename,
  runCompress,
  sanitizeLicenseName,
} from '../core/compress'
import { runMp3DurationReporter } from '../infrastructure/mp3DurationReporter'
import { runStats } from '../core/stats'
import { runReportedSentences } from '../core/reportedSentences'
import { runUpload } from '../core/upload'
import { cleanUp, runCleanUp } from '../core/cleanUp'
import { runCompressAndUploadMetadata } from '../core/metadata'
import { runGenerateDatasheet } from '../core/datasheets'
import { runScanLocaleData } from '../core/localeData'
import {
  runFilterProblemClips,
  runPushProblemClipRows,
  runUploadProblemClipLog,
} from '../core/problemClips'
import { flushReleaseLogs, hasOutcome } from '../core/releaseLogger'
import { doesFileExistInBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import {
  BULLMQ_LOCK_DURATION_MS,
  getDatasetBundlerBucketName,
  getEnvironment,
  getTmpDir,
  LOCK_EXTEND_MS,
  LOCK_EXTEND_INTERVAL_MS,
  OWNER_POLL_INTERVAL_MS,
  PROCESSING_STALE_MS,
  RELEASE_LOG_KEY_TTL_SEC,
  redisKeys,
  STALL_LIMIT_REASON,
} from '../config'
import { runFetchSentencesForLocale } from '../core/sentences'
import { fetchLocaleMetadata } from '../core/locales'

// Pipeline steps -- no match at the end so processLocale can inspect the Either result.
const processPipeline = pipe(
  RTE.Do,
  RTE.chainFirst(runFetchAllClipsForLocale),
  RTE.bind('rawDurationInMs', runMp3DurationReporter),
  RTE.bind('totalDurationInMs', ({ rawDurationInMs }) =>
    runFilterProblemClips(rawDurationInMs),
  ),
  // The rule of five on the clips that ship; every output below reads this clips.tsv.
  RTE.chainFirst(runRuleOfFive),
  RTE.chainFirst(runCorporaCreator),
  RTE.chainFirst(runReportedSentences),
  RTE.chainFirst(runFetchSentencesForLocale),
  // Fetch accent + variant metadata (predefined names + code maps) from DB
  // BEFORE scanning locale data so scanClipsTsv can filter user-submitted accents.
  RTE.chainFirstW(() =>
    pipe(
      RTE.ask<AppEnv>(),
      RTE.chainTaskEitherK(env =>
        pipe(
          fetchLocaleMetadata(env.locale),
          TE.map(({ accentPredefinedNames, accentCodeMap, variantCodeMap }) => {
            env.predefinedAccentNames = accentPredefinedNames
            env.accentCodeMap = accentCodeMap
            env.variantCodeMap = variantCodeMap
          }),
        ),
      ),
    ),
  ),
  RTE.chainFirstW(({ totalDurationInMs }) =>
    pipe(
      runScanLocaleData(totalDurationInMs),
      RTE.chainFirstW(localeData =>
        RTE.asks<AppEnv, void>(env => {
          env.localeData = localeData
          if (env.localeData) {
            env.localeData.predefinedAccentNames = env.predefinedAccentNames
            env.localeData.accentCodeMap = env.accentCodeMap
            env.localeData.variantCodeMap = env.variantCodeMap
          }
        }),
      ),
    ),
  ),
  RTE.chainFirst(() => runGenerateDatasheet),
  // The problem-clip log goes out before the archive: a rerun skips a language
  // whose archive exists, so the archive is the last required output.
  RTE.chainFirst(runUploadProblemClipLog),
  RTE.bind('compressResult', runCompress),
  // Upload local tarball to GCS -- skip when already streamed during compress
  RTE.bind('uploadPath', ({ compressResult }) =>
    compressResult.streamed
      ? RTE.right<AppEnv, Error, string>(compressResult.uploadPath)
      : runUpload(compressResult.tarballFilepath),
  ),
  RTE.chainFirst(runCompressAndUploadMetadata),
  RTE.bind('stats', ({ compressResult }) => runStats(compressResult)),
  RTE.chainFirstW(({ stats }) =>
    RTE.asks<AppEnv, void>(env => {
      env.clipCount = stats.locales[env.locale]?.clips ?? 0
    }),
  ),
  RTE.chainFirst(({ compressResult }) => runCleanUp(compressResult.tarballFilepath)),
  // The release-wide list gets the language's rows only once its archive is
  // out, so a language that fails before adds none. A failure here only warns:
  // the archive is out, and a rerun skips the language anyway.
  RTE.chainFirst(() =>
    pipe(
      runPushProblemClipRows(),
      RTE.orElse(err =>
        RTE.asks<AppEnv, void, Error>(({ locale }) => {
          logger.warn('PROCESSOR', `[${locale}] Problem-clip rows not pushed (non-fatal): ${String(err)}`)
        }),
      ),
    ),
  ),
)

/**
 * Derives effective release names, directory paths, and AppEnv from raw job
 * parameters. Pure function (aside from getTmpDir()) --extracted so the
 * naming logic is unit-testable independently of BullMQ and GCS.
 */
export const deriveJobEnv = (
  jobData: ProcessLocaleJob,
  tmpDir: string,
): AppEnv => {
  const { locale, releaseName, previousReleaseName, license, type } = jobData

  // Licensed jobs go into a separate directory suffixed with "-licensed".
  // Each license gets its own subdirectory so concurrent jobs for different
  // licenses on the same locale don't collide on the filesystem.
  const effectiveReleaseName = license
    ? `${releaseName}-licensed`
    : releaseName

  // Both previousReleaseName and deltaReleaseName only apply to full releases.
  // Delta releases are defined purely by their from/until time window --they
  // contain only new clips and do not merge from any prior release.
  const effectivePreviousReleaseName =
    type === 'full' && previousReleaseName
      ? license
        ? `${previousReleaseName}-licensed`
        : previousReleaseName
      : undefined

  // Derived from releaseName by inserting "-delta" before the date portion.
  // e.g. "cv-corpus-24.0-2025-12-05" -> "cv-corpus-24.0-delta-2025-12-05"
  // Licensed variant appends "-licensed" at the end.
  // The delta release must have been run beforehand with that exact name.
  const baseDeltaName = releaseName.replace(/-(\d{4}-\d{2}-\d{2})$/, '-delta-$1')
  const effectiveDeltaReleaseName =
    type === 'full'
      ? license
        ? `${baseDeltaName}-licensed`
        : baseDeltaName
      : undefined

  const releaseDirPath = license
    ? path.join(tmpDir, effectiveReleaseName, sanitizeLicenseName(license))
    : path.join(tmpDir, effectiveReleaseName)

  // Precompute the GCS upload path so it is available for logging even if
  // the job fails before reaching the upload step.
  const tarFilename = generateTarFilename(locale, effectiveReleaseName, license)
  const uploadPath = `${effectiveReleaseName}/${tarFilename}`

  return {
    ...jobData,
    releaseName: effectiveReleaseName,
    previousReleaseName: effectivePreviousReleaseName,
    deltaReleaseName: effectiveDeltaReleaseName,
    license,
    releaseDirPath,
    releaseTarballsDirPath: path.join(releaseDirPath, 'tarballs'),
    clipsDirPath: path.join(releaseDirPath, locale, 'clips'),
    uploadPath,
    problemClips: [],
    clipCount: 0,
    startTimestamp: new Date().toISOString(),
  }
}

/**
 * Logs a language's failure, keeps its message for the process-log row, and
 * removes its working files.
 */
const recordFailure = async (env: AppEnv, failure: Error): Promise<void> => {
  const { locale } = env
  const errMsg = String(failure)
  env.errorMessage = errMsg
  logger.error('PROCESSOR', `[${locale}] Failed: ${errMsg}`)
  // Repeat on stdout -- stderr lines can be lost in GCP log aggregation
  // when multiple writes happen in the same millisecond across fds.
  logger.info('PROCESSOR', `[${locale}] FAILED: ${errMsg}`)

  // Clean up working files on failure to prevent disk exhaustion.
  // Skip in local environment to preserve files for debugging
  // (consistent with the success-path runCleanUp behaviour).
  if (getEnvironment() === 'local') return

  // Compute the expected tarball path for cleanup (may not exist since
  // compression streams directly to GCS, but covers edge cases).
  const tarFilename = generateTarFilename(locale, env.releaseName, env.license)
  const expectedTarPath = path.join(env.releaseTarballsDirPath, tarFilename)

  const cleanupResult = await cleanUp(
    locale,
    env.releaseDirPath,
    expectedTarPath,
    env.previousReleaseName,
    env.deltaReleaseName,
    env.license,
  )()
  if (E.isLeft(cleanupResult)) {
    logger.warn('PROCESSOR', `[${locale}] Failure cleanup error (non-fatal): ${String(cleanupResult.left)}`)
  } else {
    logger.info('PROCESSOR', `[${locale}] Failure cleanup completed -- disk space reclaimed`)
  }
}

/** Age of the heartbeat in a processing entry; null once the entry is gone. */
const heartbeatAge = async (processingKey: string, member: string): Promise<number | null> => {
  const beat = await redisClient.hget(processingKey, member)
  if (beat === null) return null
  const age = Date.now() - Number(beat)
  // An unreadable entry has no heartbeat to wait for.
  return Number.isFinite(age) ? age : Infinity
}

/**
 * Renews this job's BullMQ lock. BullMQ returns 0 instead of throwing when the
 * lock is gone, so both cases are logged with the words of the worker's
 * lock-renewal warning.
 */
const renewLock = async (job: Job<ProcessLocaleJob>, token: string, locale: string): Promise<void> => {
  try {
    const renewed = await job.extendLock(token, LOCK_EXTEND_MS)
    if (!renewed) {
      logger.warn('PROCESSOR', `[${locale}] Lock renewal failed - could not renew lock for job ${job.id}: the lock is gone`)
    }
  } catch (err) {
    logger.warn('PROCESSOR', `[${locale}] Lock renewal failed - could not renew lock for job ${job.id}: ${String(err)}`)
  }
}

/**
 * Waits while another pod holds the language and keeps its heartbeat. Once the
 * processing entry is gone, the logged hash tells why: the tarball has an
 * outcome -> 'done' (an error outcome fails this job, still without a row);
 * no outcome and the run has ended (its total is gone) -> 'ended'; no outcome
 * in an open run -> this job claims the language with HSETNX and returns
 * 'claimed' (the caller sets the key's TTL), or keeps waiting when another
 * pod claims it first. Returns
 * 'stale' once the heartbeat is older than PROCESSING_STALE_MS (the pod has
 * stopped). Keeps this job's own lock, and never touches the other pod's
 * heartbeat.
 */
const waitForOwner = async (
  job: Job<ProcessLocaleJob>,
  token: string | undefined,
  processingKey: string,
  member: string,
  env: AppEnv,
): Promise<'done' | 'ended' | 'claimed' | 'stale'> => {
  const { locale, uploadPath } = env
  for (let polls = 0; ; polls++) {
    const age = await heartbeatAge(processingKey, member)
    if (age === null) {
      const status = await redisClient.hget(redisKeys.logged(env.releaseName), uploadPath)
      if (status === 'error') {
        throw new Error(`The pod that held ${uploadPath} failed it (its error row is in the process log)`)
      }
      if (status !== null) return 'done'
      if (!(await redisClient.exists(redisKeys.localeTotal(env.releaseName)))) return 'ended'
      if (await redisClient.hsetnx(processingKey, member, String(Date.now()))) return 'claimed'
    } else if (age >= PROCESSING_STALE_MS) {
      return 'stale'
    } else if (polls === 0) {
      logger.info(
        'PROCESSOR',
        `[${locale}] Held by another pod (heartbeat ${Math.round(age / 1000)}s ago), waiting for it to finish or stop`,
      )
    }
    await new Promise(resolve => setTimeout(resolve, OWNER_POLL_INTERVAL_MS))
    if (token) await renewLock(job, token, locale)
  }
}

/**
 * Writes an error row for a language this job did not build, unless the
 * tarball has an outcome, or a pod still keeps its heartbeat: a live pod beats
 * every LOCK_EXTEND_INTERVAL_MS, so a heartbeat younger than the lock duration
 * means that pod writes the row. Returns whether it wrote one.
 */
const writeErrorRowUnlessHeld = async (env: AppEnv, member: string, message: string): Promise<boolean> => {
  if (await hasOutcome(env)) return false
  const age = await heartbeatAge(redisKeys.processing(env.releaseName), member)
  if (age !== null && age < BULLMQ_LOCK_DURATION_MS) return false
  env.errorMessage = message
  logger.error('PROCESSOR', `[${env.locale}] FAILED: ${message}`)
  await flushReleaseLogs(env, 'error')
  return true
}

/**
 * Records a failure before the build (a Redis or bucket call of the skip, the
 * claim or the wait for another pod): the job fails, and without a row the run
 * would never count the language. Releases the processing entry when this job
 * holds it, so a waiting copy can take the language, then writes the error
 * row as writeErrorRowUnlessHeld does: never over another pod's outcome, never
 * while another pod builds it. A failure to record is logged.
 */
const recordFailureBeforeBuild = async (
  env: AppEnv,
  member: string,
  ownsEntry: boolean,
  failure: Error,
): Promise<void> => {
  try {
    if (ownsEntry) await redisClient.hdel(redisKeys.processing(env.releaseName), member)
    await writeErrorRowUnlessHeld(env, member, `Failed before the build: ${String(failure)}`)
  } catch (err) {
    logger.error('PROCESSOR', `[${env.locale}] Could not record the failure of ${env.uploadPath}: ${String(err)}`)
  }
}

/**
 * Writes the error row for a language whose job BullMQ failed itself after it
 * stalled twice (the pods running it stopped), as the processor never ran to
 * write one. Called from the worker's 'failed' event. Writes nothing when the
 * tarball has an outcome, or while a pod still keeps its heartbeat
 * (writeErrorRowUnlessHeld). Leaves the processing entry in
 * place: a copy still waiting on the dead heartbeat takes over at
 * PROCESSING_STALE_MS, and its outcome replaces the error (the error row
 * stays in the process log).
 */
export const recordStallFailure = async (job: Job<ProcessLocaleJob>, err: Error): Promise<void> => {
  if (job.name !== 'processLocale' || err.message !== STALL_LIMIT_REASON) return
  const env = deriveJobEnv(job.data, getTmpDir())
  const member = env.license ? `${env.locale}|${env.license}` : env.locale
  await writeErrorRowUnlessHeld(env, member, `${STALL_LIMIT_REASON}: the pods running it stopped twice`)
}

export const processLocale = async (job: Job<ProcessLocaleJob>, token?: string) => {
  const env = deriveJobEnv(job.data, getTmpDir())
  const { locale, releaseName, uploadPath } = env

  logger.info('', '-- -- -- -- -- -- -- -- -- -- -- -- -- -- -- -- -- -- --')
  logger.info('PROCESSOR', `[${locale}] ${env.type} job | ${env.license ?? 'unlicensed'}${env.force ? ' | FORCE' : ''} | -> ${uploadPath}`)

  // The member key includes the license so that different license jobs for the
  // same locale are tracked independently (e.g. "en|CC-BY 4.0" vs "en").
  const doneMember = env.license ? `${locale}|${env.license}` : locale

  // Guard against duplicate processing from BullMQ stall re-dispatch.
  // Uses a HASH (locale -> heartbeat timestamp). HSETNX is atomic for the
  // common case (first claim).
  const processingKey = redisKeys.processing(releaseName)
  // Whether this job holds the processing entry (its heartbeat is in it).
  let ownsEntry = false

  // A failure before the build is recorded here: the build's own failures
  // are recorded below.
  try {
    // --force bypasses both the Redis done-SET and GCS existence checks,
    // re-creating the release from scratch and overwriting any existing archive.
    if (!env.force) {
      // Fast-path: Redis done SET (~1 ms). Skips the GCS round-trip entirely.
      const isDoneInRedis =
        (await redisClient.sismember(redisKeys.done(releaseName), doneMember)) > 0

      if (isDoneInRedis) {
        logger.info('PROCESSOR', `[${locale}] Release ${uploadPath} exists already, skipping`)
        if (await hasOutcome(env)) return
        env.clipCount = job.data.expectedClipCount ?? 0
        await flushReleaseLogs(env, 'skipped')
        return
      }

      // Authoritative check: GCS file existence. Backfill the done SET so future
      // checks use the fast path.
      const releaseExistsAlready = await pipe(
        doesFileExistInBucket(getDatasetBundlerBucketName())(uploadPath),
        TE.getOrElse(() => T.of(false)),
      )()

      if (releaseExistsAlready) {
        await redisClient.sadd(redisKeys.done(releaseName), doneMember)
        await redisClient.expire(redisKeys.done(releaseName), RELEASE_LOG_KEY_TTL_SEC)
        logger.info('PROCESSOR', `[${locale}] Release ${uploadPath} exists already, skipping`)
        if (await hasOutcome(env)) return
        env.clipCount = job.data.expectedClipCount ?? 0
        await flushReleaseLogs(env, 'skipped')
        return
      }
    }

    const claimed = await redisClient.hsetnx(processingKey, doneMember, String(Date.now()))
    ownsEntry = claimed === 1
    await redisClient.expire(processingKey, RELEASE_LOG_KEY_TTL_SEC)

    if (!claimed) {
      // BullMQ re-dispatched this job: the pod that holds the language died, or
      // Redis evicted its lock while it still runs. Wait for its heartbeat to tell.
      const owner = await waitForOwner(job, token, processingKey, doneMember, env)
      if (owner === 'done') {
        // The owner recorded the tarball's outcome.
        logger.info('PROCESSOR', `[${locale}] The pod that held it has finished, ending`)
        return
      }
      if (owner === 'ended') {
        // The run's end-of-run cleanup has run: nothing is left to build for it.
        logger.info('PROCESSOR', `[${locale}] The run has ended while this job waited, ending`)
        return
      }
      if (owner === 'claimed') {
        ownsEntry = true
        await redisClient.expire(processingKey, RELEASE_LOG_KEY_TTL_SEC)
        logger.info('PROCESSOR', `[${locale}] The processing entry is gone with no outcome recorded -- building it here`)
      } else {
        // Stale -- take over. Should the stopped pod come back and record its
        // outcome first, this job's outcome replaces it without a second count.
        logger.warn(
          'PROCESSOR',
          `[${locale}] No heartbeat for ${PROCESSING_STALE_MS / 1000}s -- taking over from a stopped pod`,
        )
        await redisClient.hset(processingKey, doneMember, String(Date.now()))
        ownsEntry = true
        await redisClient.expire(processingKey, RELEASE_LOG_KEY_TTL_SEC)
      }
    }
  } catch (err) {
    const failure = err instanceof Error ? err : Error(String(err))
    await recordFailureBeforeBuild(env, doneMember, ownsEntry, failure)
    throw failure
  }

  // Timer-based lock extension + processing heartbeat: covers all pipeline
  // steps uniformly (stream-extract, compress, CorporaCreator subprocess,
  // etc.) without threading a callback through every function
  // signature. The heartbeat refresh prevents long-running locales from
  // being falsely reclaimed as stale by another pod.
  const lockTimer = token
    ? setInterval(async () => {
        // The lock may already be lost (LRU eviction); the heartbeat below
        // still tells other pods this one is alive.
        await renewLock(job, token, locale)
        try {
          // Refresh processing HASH timestamp so other pods see this job is alive.
          // The key may have been deleted (a new run's init) and re-created here.
          await redisClient.hset(processingKey, doneMember, String(Date.now()))
          await redisClient.expire(processingKey, RELEASE_LOG_KEY_TTL_SEC)
        } catch (err) {
          logger.warn('PROCESSOR', `[${locale}] Heartbeat refresh failed: ${String(err)}`)
        }
      }, LOCK_EXTEND_INTERVAL_MS)
    : undefined

  try {
    // Every way a step can fail ends here: an error it returns, or one it throws.
    let failure: Error | undefined
    try {
      const result = await processPipeline(env)()
      if (E.isLeft(result)) throw result.left
      await redisClient.sadd(redisKeys.done(releaseName), doneMember)
      await redisClient.expire(redisKeys.done(releaseName), RELEASE_LOG_KEY_TTL_SEC)
      const hours = (result.right.totalDurationInMs / 3_600_000).toFixed(1)
      logger.info(
        'PROCESSOR',
        `[${locale}] Done: ${env.clipCount.toLocaleString()} clips | ${hours}h recorded`,
      )
    } catch (err) {
      failure = err instanceof Error ? err : Error(String(err))
      await recordFailure(env, failure)
    }
    await flushReleaseLogs(env, failure ? 'error' : 'success')
    // The row is written; failing the job also marks the language failed in BullMQ.
    if (failure) throw failure
  } finally {
    if (lockTimer) clearInterval(lockTimer)
    // Remove from processing HASH (done or failed -- either way, no longer active).
    await redisClient.hdel(redisKeys.processing(releaseName), doneMember)
  }
}
