import { uploadToBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import {
  getDatasetBundlerBucketName,
  RELEASE_LOG_FLUSH_INTERVAL,
  RELEASE_LOG_FLUSH_MAX_AGE_MS,
  RELEASE_LOG_KEY_TTL_SEC,
  TimeUnitsMs,
  redisKeys,
} from '../config'
import { drainQueue } from '../infrastructure/queue'
import { logger } from '../infrastructure/logger'
import { AppEnv } from '../types'
import { formatCompact, formatDuration, formatEta, renderBar } from './utils'
import { PROBLEM_CLIPS_HEADER } from './problemClips'

const BUCKET = getDatasetBundlerBucketName()
const uploadToDatasetBucket = uploadToBucket(BUCKET)

const PROCESS_LOG_HEADER =
  'locale\trelease_type\tfinal_path\tstart_timestamp\tfinish_timestamp\tduration_sec\tduration\tnum_clips\tspeed\tstatus\tproblem_clips\terror_message'


/**
 * Formats an ISO timestamp into a compact filename-safe suffix: YYYYMMDDTHHmmss.
 * Falls back to current time if the input is nullish or an invalid date string.
 */
export const formatRunTimestamp = (isoTimestamp?: string | null): string => {
  const parsed = isoTimestamp ? new Date(isoTimestamp) : null
  const d = parsed && !isNaN(parsed.getTime()) ? parsed : new Date()
  return d.toISOString().replace(/[-:]/g, '').slice(0, 15) // YYYYMMDDTHHmmss, e.g. "20260322T143005"
}

/** Width of the ASCII progress bar (in characters). */
const BAR_WIDTH = 100

// ---------------------------------------------------------------------------
// buildProcessLogRow (exported for unit-testing)
// ---------------------------------------------------------------------------

/** Builds a single TSV row for the process log. Accepts explicit timestamps for testability. */
export const buildProcessLogRow = (
  env: AppEnv,
  finishTimestamp: string,
  status: 'success' | 'error' | 'skipped',
): string => {
  const durationMs =
    new Date(finishTimestamp).getTime() - new Date(env.startTimestamp).getTime()
  const durationSec = (durationMs / TimeUnitsMs.SECOND).toFixed(2)
  const duration = formatDuration(durationMs)
  const speed =
    durationMs === 0
      ? '0.00'
      : (env.clipCount / (durationMs / TimeUnitsMs.SECOND)).toFixed(2)
  // Sanitize error message for TSV (replace tabs/newlines to keep single-row)
  const errorMsg = (env.errorMessage ?? '').replace(/[\t\r\n]/g, ' ').slice(0, 500)
  return [
    env.locale,
    env.type,
    env.uploadPath,
    env.startTimestamp,
    finishTimestamp,
    durationSec,
    duration,
    env.clipCount,
    speed,
    status,
    env.problemClips.length,
    errorMsg,
  ].join('\t')
}

// ---------------------------------------------------------------------------
// flushReleaseLogs
// ---------------------------------------------------------------------------

/**
 * True when the tarball already has an outcome in this run: the job is a
 * duplicate copy, and a skipped row would replace the outcome it got.
 */
export const hasOutcome = async (env: AppEnv): Promise<boolean> =>
  (await redisClient.hget(redisKeys.logged(env.releaseName), env.uploadPath)) !== null

/**
 * Called at the end of every locale job (success, error, or skipped).
 *
 * 1. In one MULTI: pushes a process-log row to the Redis list
 *    `scripted:log:process:<releaseName>` (the log records every event), sets
 *    the tarball's outcome in the `logged` hash (field = tarball path, value =
 *    status) and reads the hash's length. The run counts tarballs, not rows:
 *    the count is that length, and a later outcome for the same tarball
 *    replaces the earlier one without counting it again.
 * 2. Increments the clip counter for a tarball's first outcome, and when a
 *    success replaces an outcome that was not one.
 * 3. Emits a two-line progress summary for every completed job.
 * 4. Every `RELEASE_LOG_FLUSH_INTERVAL` tarballs, when the count reaches the
 *    total stored by the init job, and when the last snapshot is older than
 *    `RELEASE_LOG_FLUSH_MAX_AGE_MS`, uploads snapshots of both lists to GCS:
 *      `<releaseName>/logs/problem-clips-<runTs>.tsv`
 *      `<releaseName>/logs/process-log-<runTs>.tsv`
 *    where `<runTs>` is a compact UTC timestamp derived from `timeStart`
 *    (e.g. `20260322T143000`), ensuring batch re-runs don't overwrite each other.
 *
 * The final flush, the summary and the end-of-run cleanup fire only when this
 * call created the tarball's outcome and the count equals the total: HSET in a
 * MULTI is atomic, so exactly one pod sees that -- no distributed lock needed.
 *
 * Errors are swallowed and logged -- log failures must never fail a locale job.
 */
export const flushReleaseLogs = async (
  env: AppEnv,
  status: 'success' | 'error' | 'skipped',
): Promise<void> => {
  const { locale, releaseName } = env

  try {
    const finishTimestamp = new Date().toISOString()

    // 1. Push the row (all types, all statuses) and set the tarball's outcome
    //    together, so neither exists without the other.
    const logKey = redisKeys.processLog(releaseName)
    const loggedKey = redisKeys.logged(releaseName)
    const logRow = buildProcessLogRow(env, finishTimestamp, status)
    //    The run's total keeps its TTL while the run writes rows (an absent
    //    total is not created again).
    const replies = await redisClient
      .multi()
      .rpush(logKey, logRow)
      .hget(loggedKey, env.uploadPath)
      .hset(loggedKey, env.uploadPath, status)
      .hlen(loggedKey)
      .expire(logKey, RELEASE_LOG_KEY_TTL_SEC)
      .expire(loggedKey, RELEASE_LOG_KEY_TTL_SEC)
      .expire(redisKeys.localeTotal(releaseName), RELEASE_LOG_KEY_TTL_SEC)
      .exec()
    if (!replies) throw new Error('the process-log MULTI was aborted')
    for (const [err] of replies) if (err) throw err
    const previous = replies[1][1] as string | null
    const isNewOutcome = Number(replies[2][1]) === 1
    const count = Number(replies[3][1])
    if (!isNewOutcome) {
      logger.info(
        'RELEASE-LOGGER',
        `[${locale}] ${env.uploadPath} already had an outcome in this run -- ${status} replaces it, not counted again`,
      )
    }

    // 2. Add the tarball's clips once: at its first outcome, or when a later
    //    success replaces an outcome that was not one.
    const clipsCountKey = redisKeys.clipsCount(releaseName)
    if (isNewOutcome || (status === 'success' && previous !== 'success')) {
      await redisClient.incrby(clipsCountKey, env.clipCount)
      await redisClient.expire(clipsCountKey, RELEASE_LOG_KEY_TTL_SEC)
    }

    // 3. Read totals for progress display.
    const [totalStr, clipsTotalStr, clipsDoneStr, timeStartStr] =
      await Promise.all([
        redisClient.get(redisKeys.localeTotal(releaseName)),
        redisClient.get(redisKeys.clipsTotal(releaseName)),
        redisClient.get(redisKeys.clipsCount(releaseName)),
        redisClient.get(redisKeys.timeStart(releaseName)),
      ])

    const total = parseInt(totalStr ?? '0')
    const clipsTotal = parseInt(clipsTotalStr ?? '0')
    const clipsDone = parseInt(clipsDoneStr ?? '0')

    // 4. Emit progress lines (every job).
    {
      const statusTag = status === 'success' ? 'ok' : status === 'error' ? 'er' : 'sk'
      const pct = clipsTotal > 0
        ? clipsDone / clipsTotal
        : total > 0
          ? count / total
          : 0
      const bar = renderBar(pct, BAR_WIDTH)
      const pctStr = `${Math.min(100, Math.round(pct * 100)).toString().padStart(3)}%`

      const elapsedMs = timeStartStr
        ? new Date(finishTimestamp).getTime() - new Date(timeStartStr).getTime()
        : 0
      const rate = elapsedMs > 0 ? clipsDone / (elapsedMs / TimeUnitsMs.SECOND) : 0
      const remaining = clipsTotal - clipsDone
      const etaMs = rate > 0 ? (remaining / rate) * TimeUnitsMs.SECOND : 0

      logger.info(
        '',
        `${pctStr} ${bar}`,
      )
      logger.info(
        '',
        `[${locale}:${statusTag}] ${count}/${total > 0 ? total : '?'} tarballs | ${formatCompact(clipsDone)}/${formatCompact(clipsTotal)} clips | ${Math.round(rate)}c/s | elapsed ${formatEta(elapsedMs)} | ETA ${formatEta(etaMs)}`,
      )
    }

    // 5. Determine whether to flush to GCS.
    //    Flush on: every N jobs, final job, OR if >10 min since last flush
    //    (large locales like en/ca can take 1h+, don't wait for count threshold).
    //    A replaced outcome leaves the count where it was: it never ends the run.
    const isFinal = isNewOutcome && total > 0 && count === total
    const isCountTrigger = isNewOutcome && count % RELEASE_LOG_FLUSH_INTERVAL === 0
    let isTimeTrigger = false
    if (!isFinal && !isCountTrigger) {
      const lastFlushStr = await redisClient.get(redisKeys.lastFlush(releaseName))
      const lastFlushMs = lastFlushStr ? new Date(lastFlushStr).getTime() : 0
      isTimeTrigger = Date.now() - lastFlushMs > RELEASE_LOG_FLUSH_MAX_AGE_MS
    }
    if (!isFinal && !isCountTrigger && !isTimeTrigger) return

    // 6. Build unique log filename suffix from run start time.
    const runTs = formatRunTimestamp(timeStartStr)

    // 7. Flush problem-clips snapshot to GCS (only when the list is non-empty).
    let uploadsOk = true
    const pcRows = await redisClient.lrange(redisKeys.problemClips(releaseName), 0, -1)
    if (pcRows.length > 0) {
      const pcTsv = [PROBLEM_CLIPS_HEADER, ...pcRows].join('\n') + '\n'
      const pcResult = await uploadToDatasetBucket(
        `${releaseName}/logs/problem-clips-${runTs}.tsv`,
      )(Buffer.from(pcTsv, 'utf-8'))()
      if (pcResult._tag === 'Right') {
        logger.info(
          'RELEASE-LOGGER',
          `[${releaseName}] Flushed ${pcRows.length} problem-clip row(s) to GCS`,
        )
      } else {
        uploadsOk = false
        logger.warn(
          'RELEASE-LOGGER',
          `[${releaseName}] Failed to flush problem-clips: ${String(pcResult.left)}`,
        )
      }
    }

    // 8. Flush process-log snapshot to GCS.
    const logRows = await redisClient.lrange(logKey, 0, -1)
    const logTsv = [PROCESS_LOG_HEADER, ...logRows].join('\n') + '\n'
    const logResult = await uploadToDatasetBucket(
      `${releaseName}/logs/process-log-${runTs}.tsv`,
    )(Buffer.from(logTsv, 'utf-8'))()
    if (logResult._tag === 'Right') {
      logger.info(
        'RELEASE-LOGGER',
        `[${releaseName}] Flushed ${logRows.length} process-log row(s) to GCS`,
      )
    } else {
      uploadsOk = false
      logger.warn(
        'RELEASE-LOGGER',
        `[${releaseName}] Failed to flush process-log: ${String(logResult.left)}`,
      )
    }

    // Record the flush time only after both uploads succeeded, so that a
    // failed upload is retried by the next job's time trigger.
    if (uploadsOk) {
      await redisClient.set(redisKeys.lastFlush(releaseName), new Date().toISOString())
      await redisClient.expire(redisKeys.lastFlush(releaseName), RELEASE_LOG_KEY_TTL_SEC)
    }

    // 9. Print FINISHED summary when all jobs are done.
    if (isFinal) {
      const elapsedMs = timeStartStr
        ? new Date(finishTimestamp).getTime() - new Date(timeStartStr).getTime()
        : 0

      // This run's counts: one outcome per tarball of the run.
      const outcomes = Object.values(await redisClient.hgetall(loggedKey))
      const okCount = outcomes.filter(s => s === 'success').length
      const errCount = outcomes.filter(s => s === 'error').length
      const skipCount = outcomes.filter(s => s === 'skipped').length

      logger.info('', '== == == == == == == == == == == == == == == == == == ==')
      logger.info(
        'FINISHED',
        `${releaseName} | ${total} tarball(s) this run | ${formatCompact(clipsDone)} clips`,
      )
      logger.info(
        'FINISHED',
        `this run: processed: ${okCount} | skipped: ${skipCount} | errors: ${errCount} | duration: ${formatEta(elapsedMs)}`,
      )
      // The release's state: the last row of each tarball over every run.
      const failed = failedLocales(logRows)
      if (failed.length > 0) {
        logger.error(
          'FINISHED',
          `${releaseName} | release state, last row per tarball: ${failed.length} failed: ${failed.join(', ')}`,
        )
      }
      logger.info('', '== == == == == == == == == == == == == == == == == == ==')

      // 10. End-of-run cleanup, gated on pending groups counter.
      //    In --license-mode both, there are 2 groups (base + licensed) with
      //    independent counters. Only the last group to finish runs cleanup.
      const baseRelease = toBaseReleaseName(releaseName)
      const remaining = await redisClient.decr(redisKeys.pendingGroups(baseRelease))

      if (remaining <= 0) {
        // Last group done -- safe to clean up everything.
        await cleanupRedisKeys(releaseName)
        await drainQueue()
      } else {
        logger.info(
          'RELEASE-LOGGER',
          `[${releaseName}] Group finished, ${remaining} group(s) still running -- deferring cleanup`,
        )
      }
    }
  } catch (err) {
    logger.error(
      'RELEASE-LOGGER',
      `[${locale}] Failed to flush release logs: ${String(err)}`,
    )
  }
}

/**
 * The outcome of each tarball, keyed by its path (column 2), which tells
 * licences and variants apart. The list keeps the rows of earlier runs of the
 * same release, so a tarball's last row decides, except that a skipped row
 * after an error keeps the error: the skip did not build the tarball.
 */
const tarballOutcomes = (
  logRows: string[],
): Map<string, { locale: string; status: string }> => {
  const outcomes = new Map<string, { locale: string; status: string }>()
  for (const row of logRows) {
    const cols = row.split('\t')
    const [locale, path, status] = [cols[0], cols[2], cols[9]]
    const previous = outcomes.get(path)
    const keepsError = status === 'skipped' && previous?.status === 'error'
    outcomes.set(path, { locale, status: keepsError ? 'error' : status })
  }
  return outcomes
}

/**
 * The licence a licensed tarball path names, as generateTarFilename writes it:
 * `<release>-licensed/<release>-licensed-<locale>-<licence>.tar.gz`.
 * Undefined for an unlicensed or variant path.
 */
const licenceOfPath = (path: string, locale: string): string | undefined => {
  const slash = path.indexOf('/')
  const dir = path.slice(0, slash)
  if (slash < 0 || !dir.endsWith('-licensed')) return undefined
  const file = path.slice(slash + 1).replace(/\.tar\.gz$/, '')
  const prefix = `${dir}-${locale}-`
  return file.startsWith(prefix) ? file.slice(prefix.length) : undefined
}

/**
 * The tarballs whose outcome is an error, sorted: the bare locale for an
 * unlicensed tarball, `locale (licence)` for a licensed one.
 */
export const failedLocales = (logRows: string[]): string[] =>
  [...tarballOutcomes(logRows)]
    .filter(([, o]) => o.status === 'error')
    .map(([path, o]) => {
      const licence = licenceOfPath(path, o.locale)
      return licence ? `${o.locale} (${licence})` : o.locale
    })
    .sort()

// ---------------------------------------------------------------------------
// Release name helpers
// ---------------------------------------------------------------------------

/**
 * Strips `-licensed` / `-variants` suffixes from an effective release name
 * to recover the base name. Safe to call on a base name (no-op).
 */
const toBaseReleaseName = (name: string): string =>
  name.replace(/-(licensed|variants)$/, '')

/**
 * Returns all effective release name variants (base, -licensed, -variants)
 * from any input (base or already-suffixed). Deduplicates so the base name
 * is never listed twice.
 */
const allReleaseNameVariants = (name: string): string[] => {
  const base = toBaseReleaseName(name)
  return [base, `${base}-licensed`, `${base}-variants`]
}

// ---------------------------------------------------------------------------
// Force-flush logs to GCS (standalone, called before --force obliteration)
// ---------------------------------------------------------------------------

/**
 * Flushes any accumulated problem-clips and process-log rows from Redis to GCS
 * for the given release name (and its licensed/variants sub-releases).
 * Called before --force obliterates the queue so partial-run logs are preserved.
 * Errors are swallowed -- best-effort, must not block the new run.
 */
export const forceFlushLogs = async (releaseName: string): Promise<void> => {
  const names = allReleaseNameVariants(releaseName)

  for (const name of names) {
    try {
      const timeStartStr = await redisClient.get(redisKeys.timeStart(name))
      const runTs = formatRunTimestamp(timeStartStr)

      const pcRows = await redisClient.lrange(redisKeys.problemClips(name), 0, -1)
      if (pcRows.length > 0) {
        const pcTsv = [PROBLEM_CLIPS_HEADER, ...pcRows].join('\n') + '\n'
        const pcResult = await uploadToDatasetBucket(
          `${name}/logs/problem-clips-${runTs}.tsv`,
        )(Buffer.from(pcTsv, 'utf-8'))()
        if (pcResult._tag === 'Right') {
          logger.info(
            'RELEASE-LOGGER',
            `[${name}] Force-flushed ${pcRows.length} problem-clip row(s) to GCS`,
          )
        } else {
          logger.warn(
            'RELEASE-LOGGER',
            `[${name}] Failed to force-flush problem-clips: ${String(pcResult.left)}`,
          )
        }
      }

      const logRows = await redisClient.lrange(redisKeys.processLog(name), 0, -1)
      if (logRows.length > 0) {
        const logTsv = [PROCESS_LOG_HEADER, ...logRows].join('\n') + '\n'
        const logResult = await uploadToDatasetBucket(
          `${name}/logs/process-log-${runTs}.tsv`,
        )(Buffer.from(logTsv, 'utf-8'))()
        if (logResult._tag === 'Right') {
          logger.info(
            'RELEASE-LOGGER',
            `[${name}] Force-flushed ${logRows.length} process-log row(s) to GCS`,
          )
        } else {
          logger.warn(
            'RELEASE-LOGGER',
            `[${name}] Failed to force-flush process-log: ${String(logResult.left)}`,
          )
        }
      }
    } catch (err) {
      logger.warn(
        'RELEASE-LOGGER',
        `[${name}] Failed to force-flush logs (proceeding anyway): ${String(err)}`,
      )
    }
  }
}

// ---------------------------------------------------------------------------
// End-of-run Redis cleanup
// ---------------------------------------------------------------------------

/**
 * Deletes all release-scoped Redis keys for the given release name.
 * Called once after a successful full run (all jobs completed).
 * Also cleans up keys for licensed/variant sub-releases that share
 * the same base release name.
 */
const cleanupRedisKeys = async (releaseName: string): Promise<void> => {
  const names = allReleaseNameVariants(releaseName)

  let deleted = 0
  for (const name of names) {
    const keys = [
      redisKeys.problemClips(name),
      redisKeys.processLog(name),
      redisKeys.localeTotal(name),
      redisKeys.clipsCount(name),
      redisKeys.clipsTotal(name),
      redisKeys.timeStart(name),
      redisKeys.done(name),
      redisKeys.processing(name),
      redisKeys.logged(name),
      redisKeys.lastFlush(name),
    ]
    const result = await redisClient.del(...keys)
    deleted += result
  }

  // Clean up the pending-groups counter (keyed by base name).
  deleted += await redisClient.del(redisKeys.pendingGroups(toBaseReleaseName(releaseName)))

  if (deleted > 0) {
    logger.info('RELEASE-LOGGER', `Cleaned up ${deleted} Redis key(s) (end-of-run)`)
  }
}
