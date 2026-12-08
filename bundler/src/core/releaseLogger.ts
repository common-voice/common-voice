import { uploadToBucket } from '../infrastructure/storage'
import { redisClient } from '../infrastructure/redis'
import {
  getDatasetBundlerBucketName,
  RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS,
  RELEASE_LOG_FINAL_UPLOAD_RETRY_MS,
  RELEASE_LOG_FLUSH_INTERVAL,
  RELEASE_LOG_FLUSH_MAX_AGE_MS,
  RELEASE_LOG_KEPT_TTL_SEC,
  RELEASE_LOG_KEY_TTL_SEC,
  RELEASE_LOG_ROW_ATTEMPTS,
  RELEASE_LOG_ROW_RETRY_MS,
  TimeUnitsMs,
  TimeUnitsSec,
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
 * Pushes the row and sets the tarball's outcome in one MULTI, and returns its
 * replies: the earlier outcome, whether this one is new, the count. Tries
 * RELEASE_LOG_ROW_ATTEMPTS times, RELEASE_LOG_ROW_RETRY_MS apart: the MULTI
 * runs whole or not at all, so a retry adds no second row, unless Redis ran
 * it and its reply was lost.
 */
const writeRow = async (
  env: AppEnv,
  logRow: string,
  status: string,
): Promise<{ previous: string | null; isNewOutcome: boolean; count: number }> => {
  const { locale, releaseName } = env
  const logKey = redisKeys.processLog(releaseName)
  const loggedKey = redisKeys.logged(releaseName)
  for (let attempt = 1; ; attempt++) {
    try {
      // The run's total keeps its TTL while the run writes rows (an absent
      // total is not created again).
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
      return {
        previous: replies[1][1] as string | null,
        isNewOutcome: Number(replies[2][1]) === 1,
        count: Number(replies[3][1]),
      }
    } catch (err) {
      if (attempt >= RELEASE_LOG_ROW_ATTEMPTS) throw err
      logger.warn(
        'RELEASE-LOGGER',
        `[${locale}] Could not write the ${status} row of ${env.uploadPath} (attempt ${attempt} of ${RELEASE_LOG_ROW_ATTEMPTS}), retrying: ${String(err)}`,
      )
      await new Promise(resolve => setTimeout(resolve, RELEASE_LOG_ROW_RETRY_MS))
    }
  }
}

/**
 * Called at the end of every locale job (success, error, or skipped).
 *
 * 1. In one MULTI: pushes a process-log row to the Redis list
 *    `scripted:log:process:<releaseName>` (the log records every event), sets
 *    the tarball's outcome in the `logged` hash (field = tarball path, value =
 *    status) and reads the hash's length. The run counts tarballs, not rows:
 *    the count is that length, and a later outcome for the same tarball
 *    replaces the earlier one without counting it again. A failed MULTI is
 *    retried (writeRow): without the row the run never ends.
 * 2. Credits the tarball's clips at its first outcome, and again when a
 *    success replaces it: the credit is set, not added, so a tarball counts
 *    once in the progress.
 * 3. Emits a two-line progress summary for every completed job.
 * 4. Every `RELEASE_LOG_FLUSH_INTERVAL` tarballs, when an outcome replaces
 *    an earlier one, and when the last snapshot is older than
 *    `RELEASE_LOG_FLUSH_MAX_AGE_MS`, uploads snapshots of both lists to GCS:
 *      `<releaseName>/logs/problem-clips-<runTs>.tsv`
 *      `<releaseName>/logs/process-log-<runTs>.tsv`
 *    where `<runTs>` is a compact UTC timestamp derived from `timeStart`
 *    (e.g. `20260322T143000`), ensuring batch re-runs don't overwrite each other.
 * 5. When the count reaches the total stored by the init job: the summary, the
 *    group's final upload, and in the run's last group the end-of-run cleanup.
 *
 * The end of a group fires only when this call created the tarball's outcome
 * and the count equals the total: HSET in a MULTI is atomic, so exactly one
 * pod sees that -- no distributed lock needed.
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
    const { previous, isNewOutcome, count } = await writeRow(
      env,
      buildProcessLogRow(env, finishTimestamp, status),
      status,
    )
    if (!isNewOutcome) {
      logger.info(
        'RELEASE-LOGGER',
        `[${locale}] ${env.uploadPath} already had an outcome in this run -- ${status} replaces it, not counted again`,
      )
    }

    // 2. Credit the tarball's clips: at its first outcome, or when a success
    //    replaces it. A skipped or failed job may already have counted clips;
    //    the success sets its own count in their place.
    const creditedKey = redisKeys.clipsCredited(releaseName)
    if (isNewOutcome || (status === 'success' && previous !== 'success')) {
      await redisClient.hset(creditedKey, env.uploadPath, env.clipCount)
      await redisClient.expire(creditedKey, RELEASE_LOG_KEY_TTL_SEC)
    }

    // 3. Read totals for progress display.
    const [totalStr, clipsTotalStr, credited, timeStartStr] =
      await Promise.all([
        redisClient.get(redisKeys.localeTotal(releaseName)),
        redisClient.get(redisKeys.clipsTotal(releaseName)),
        redisClient.hvals(creditedKey),
        redisClient.get(redisKeys.timeStart(releaseName)),
      ])

    const total = parseInt(totalStr ?? '0')
    const clipsTotal = parseInt(clipsTotalStr ?? '0')
    const clipsDone = credited.reduce((sum, n) => sum + (parseInt(n) || 0), 0)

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
    //    Flush on: every N jobs, a replaced outcome, OR if >10 min since last
    //    flush (large locales like en/ca can take 1h+, don't wait for count
    //    threshold). A replaced outcome leaves the count where it was: it
    //    never ends the group, but its row is uploaded at once, as the group
    //    may have ended already and no later job of it would upload the row.
    const isFinal = isNewOutcome && total > 0 && count === total
    const runTs = formatRunTimestamp(timeStartStr)
    if (!isFinal) {
      const isCountTrigger = isNewOutcome && count % RELEASE_LOG_FLUSH_INTERVAL === 0
      let isTimeTrigger = false
      if (isNewOutcome && !isCountTrigger) {
        const lastFlushStr = await redisClient.get(redisKeys.lastFlush(releaseName))
        const lastFlushMs = lastFlushStr ? new Date(lastFlushStr).getTime() : 0
        isTimeTrigger = Date.now() - lastFlushMs > RELEASE_LOG_FLUSH_MAX_AGE_MS
      }
      if (!isNewOutcome || isCountTrigger || isTimeTrigger) {
        await uploadSnapshots(releaseName, runTs)
      }
      return
    }

    // 6. The group's end: print the FINISHED summary.
    const logRows = await redisClient.lrange(logKey, 0, -1)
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

    // 7. The group's final upload, then the end-of-run cleanup, gated on the
    //    pending groups counter. In --license-mode both, there are 2 groups
    //    (base + licensed) with independent counters. A group that is not
    //    the last uploads its own logs; the last one uploads every group's,
    //    so a group whose final upload failed, or that had an outcome
    //    replaced since, is uploaded again before the cleanup deletes the
    //    keys. Should an upload still fail, the cleanup keeps the log lists.
    const baseRelease = toBaseReleaseName(releaseName)
    const remaining = await redisClient.decr(redisKeys.pendingGroups(baseRelease))

    if (remaining <= 0) {
      // Last group done -- upload every group's logs, then clean up.
      const uploaded = await uploadAllGroupsFinal(releaseName)
      await cleanupRedisKeys(releaseName, { keepLogs: !uploaded })
      await drainQueue()
    } else {
      await uploadSnapshotsFinal(releaseName)
      logger.info(
        'RELEASE-LOGGER',
        `[${releaseName}] Group finished, ${remaining} group(s) still running -- deferring cleanup`,
      )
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
// Snapshot uploads
// ---------------------------------------------------------------------------

/**
 * Uploads snapshots of a group's two lists to GCS, each only when it holds a
 * row, and records the flush time when every upload succeeded. A failed upload
 * leaves the flush time as it was, so the next job's time trigger retries it.
 * Returns whether every upload succeeded.
 */
const uploadSnapshots = async (
  name: string,
  runTs: string,
  verb: 'Flushed' | 'Force-flushed' = 'Flushed',
): Promise<boolean> => {
  let ok = true
  let uploaded = false
  const lists = [
    ['problem-clip', 'problem-clips', redisKeys.problemClips(name), PROBLEM_CLIPS_HEADER],
    ['process-log', 'process-log', redisKeys.processLog(name), PROCESS_LOG_HEADER],
  ] as const
  for (const [label, file, key, header] of lists) {
    const rows = await redisClient.lrange(key, 0, -1)
    if (rows.length === 0) continue
    const tsv = [header, ...rows].join('\n') + '\n'
    const result = await uploadToDatasetBucket(`${name}/logs/${file}-${runTs}.tsv`)(
      Buffer.from(tsv, 'utf-8'),
    )()
    if (result._tag === 'Right') {
      uploaded = true
      logger.info('RELEASE-LOGGER', `[${name}] ${verb} ${rows.length} ${label} row(s) to GCS`)
    } else {
      ok = false
      logger.warn(
        'RELEASE-LOGGER',
        `[${name}] Failed to ${verb === 'Flushed' ? 'flush' : 'force-flush'} ${file}: ${String(result.left)}`,
      )
    }
  }
  if (ok && uploaded) {
    await redisClient.set(redisKeys.lastFlush(name), new Date().toISOString())
    await redisClient.expire(redisKeys.lastFlush(name), RELEASE_LOG_KEY_TTL_SEC)
  }
  return ok
}

/**
 * A group's final upload: no later job of the group retries it, so it tries
 * RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS times, RELEASE_LOG_FINAL_UPLOAD_RETRY_MS
 * apart. Returns whether it succeeded.
 */
const uploadSnapshotsFinal = async (name: string): Promise<boolean> => {
  const runTs = formatRunTimestamp(await redisClient.get(redisKeys.timeStart(name)))
  for (let attempt = 1; attempt <= RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS; attempt++) {
    if (await uploadSnapshots(name, runTs)) return true
    if (attempt < RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS) {
      logger.warn(
        'RELEASE-LOGGER',
        `[${name}] Final log upload failed (attempt ${attempt} of ${RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS}), retrying`,
      )
      await new Promise(resolve => setTimeout(resolve, RELEASE_LOG_FINAL_UPLOAD_RETRY_MS))
    }
  }
  logger.error(
    'RELEASE-LOGGER',
    `[${name}] Final log upload failed ${RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS} times`,
  )
  return false
}

/**
 * The run's last group: the final upload of every group's logs (base,
 * licensed, variants). Returns whether every group's upload succeeded.
 */
const uploadAllGroupsFinal = async (releaseName: string): Promise<boolean> => {
  let ok = true
  for (const name of allReleaseNameVariants(releaseName)) {
    if (!(await uploadSnapshotsFinal(name))) ok = false
  }
  return ok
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
  for (const name of allReleaseNameVariants(releaseName)) {
    try {
      const runTs = formatRunTimestamp(await redisClient.get(redisKeys.timeStart(name)))
      await uploadSnapshots(name, runTs, 'Force-flushed')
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
 * Called once, by the run's last group, after its final uploads.
 * Also cleans up keys for licensed/variant sub-releases that share
 * the same base release name. With keepLogs (a final upload failed) it keeps
 * the two log lists, for RELEASE_LOG_KEPT_TTL_SEC: they keep the rows of
 * every run, so the next run of the release uploads them with its own.
 */
const cleanupRedisKeys = async (
  releaseName: string,
  { keepLogs }: { keepLogs: boolean },
): Promise<void> => {
  const names = allReleaseNameVariants(releaseName)

  let deleted = 0
  for (const name of names) {
    const logLists = [redisKeys.problemClips(name), redisKeys.processLog(name)]
    const keys = [
      ...(keepLogs ? [] : logLists),
      redisKeys.localeTotal(name),
      redisKeys.clipsCredited(name),
      redisKeys.clipsTotal(name),
      redisKeys.timeStart(name),
      redisKeys.done(name),
      redisKeys.processing(name),
      redisKeys.logged(name),
      redisKeys.lastFlush(name),
    ]
    const result = await redisClient.del(...keys)
    deleted += result
    if (keepLogs) {
      for (const key of logLists) await redisClient.expire(key, RELEASE_LOG_KEPT_TTL_SEC)
    }
  }

  // Clean up the pending-groups counter (keyed by base name).
  deleted += await redisClient.del(redisKeys.pendingGroups(toBaseReleaseName(releaseName)))

  if (deleted > 0) {
    logger.info('RELEASE-LOGGER', `Cleaned up ${deleted} Redis key(s) (end-of-run)`)
  }
  if (keepLogs) {
    logger.error(
      'RELEASE-LOGGER',
      `[${toBaseReleaseName(releaseName)}] Kept the release's log lists in Redis for ${RELEASE_LOG_KEPT_TTL_SEC / TimeUnitsSec.DAY} days: the next run of the release uploads them`,
    )
  }
}
