// ---------------------------------------------------------------------------
// Time-unit enums
// ---------------------------------------------------------------------------

/** Duration constants in milliseconds. */
export enum TimeUnitsMs {
  SECOND = 1_000,
  MINUTE = 60_000,
  HOUR = 3_600_000,
  DAY = 86_400_000,
  WEEK = 604_800_000,
}

/** Duration constants in seconds. */
export enum TimeUnitsSec {
  SECOND = 1,
  MINUTE = 60,
  HOUR = 3_600,
  DAY = 86_400,
  WEEK = 604_800,
}

// ---------------------------------------------------------------------------
// BullMQ lock settings
// ---------------------------------------------------------------------------

/** Lock duration for BullMQ worker jobs. Must match LOCK_EXTEND_MS. */
export const BULLMQ_LOCK_DURATION_MS = 600_000 // 10 min

/** Amount to extend the lock by on each renewal. Must equal BULLMQ_LOCK_DURATION_MS. */
export const LOCK_EXTEND_MS = BULLMQ_LOCK_DURATION_MS

/** Interval between lock extension attempts. Must be < BULLMQ_LOCK_DURATION_MS. */
export const LOCK_EXTEND_INTERVAL_MS = 300_000 // 5 min

/**
 * Takeover threshold: a re-dispatched job waits while the heartbeat in the
 * processing HASH is younger than this, and takes the language over once it is
 * older (the pod that held it has stopped). A live pod beats every
 * LOCK_EXTEND_INTERVAL_MS. The error row for a job BullMQ fails after two
 * stalls uses BULLMQ_LOCK_DURATION_MS instead (recordStallFailure).
 */
export const PROCESSING_STALE_MS = 2 * BULLMQ_LOCK_DURATION_MS // 20 min

/**
 * How often a re-dispatched job checks the heartbeat of the pod that holds its
 * language, while it waits for that pod to finish or go stale.
 */
export const OWNER_POLL_INTERVAL_MS = 60_000 // 1 min

/**
 * The reason BullMQ gives a job it fails itself after the job stalled too
 * often (recordStallFailure, recordVariantStallFailure).
 */
export const STALL_LIMIT_REASON = 'job stalled more than allowable limit'

// ---------------------------------------------------------------------------
// Redlock settings
// ---------------------------------------------------------------------------

export const REDLOCK_RETRY_COUNT = 10 // max attempts before giving up
export const REDLOCK_RETRY_DELAY_MS = 500 // ms between attempts
export const REDLOCK_RETRY_JITTER_MS = 100 // +/- random jitter to spread concurrent retries

// ---------------------------------------------------------------------------
// Audio clip quality thresholds
// ---------------------------------------------------------------------------

export const MIN_AUDIO_SIZE_BYTES = 256 // GCS objects below this size are considered corrupt (the webapp serves a clip from 256 bytes)

const clipDownloadConcurrency = parseInt(process.env.CLIP_DOWNLOAD_CONCURRENCY ?? '', 10)

/**
 * Concurrent GCS clip downloads per pod. Configurable via CLIP_DOWNLOAD_CONCURRENCY env var.
 * Capped at 128: each in-flight download holds a full clip buffer in memory (~30-200 KB avg).
 * 64 x 200 KB = ~13 MB peak buffer overhead -- safe on a 4 Gi pod.
 */
export const CLIP_DOWNLOAD_CONCURRENCY = Math.max(
  1,
  Math.min(128, Number.isNaN(clipDownloadConcurrency) ? 64 : clipDownloadConcurrency),
)
export const MIN_AUDIO_DURATION_MS = 500 // clips below this duration are flagged TOO_SHORT (WARN)
export const CLIP_DURATION_WARN_MS = 17_000 // clips above this duration are flagged LONG (WARN)
export const MAX_AUDIO_DURATION_MS = 30_000 // clips above this duration are excluded (TOO_LONG / EXCLUDED)

// ---------------------------------------------------------------------------
// Tarball file allowlists
// ---------------------------------------------------------------------------

/**
 * Files allowed in metadata tarballs (TSVs + datasheet, no audio).
 * Anything not in this set is silently skipped -- prevents intermediate
 * files (clips.tsv, temp files) from leaking into shipped archives.
 */
export const METADATA_ALLOWED_FILES = new Set([
  // DataSheet
  'README.md',
  // mp3-duration-reporter output (clip durations)
  'clip_durations.tsv',
  // CorporaCreator output files - main buckets
  'validated.tsv',
  'invalidated.tsv',
  'other.tsv',
  // CorporaCreator output files - training splits
  'train.tsv',
  'dev.tsv',
  'test.tsv',
  // Reported
  'reported.tsv',
  // Text Corpus
  'validated_sentences.tsv',
  'unvalidated_sentences.tsv',
])

/**
 * Files allowed in main release tarballs (metadata + clips/ directory).
 * The clips/ directory is handled separately (it's a directory, not a file).
 */
export const RELEASE_ALLOWED_FILES = new Set([
  ...METADATA_ALLOWED_FILES,
  'clips',  // directory -- included by tar traversal
])

/**
 * Returns true if a filename (not path) is allowed in the release tarball.
 * For delta releases, CC split files (dev/test/train) are also excluded.
 */
export const isAllowedInRelease = (filename: string, isDelta: boolean): boolean => {
  if (!RELEASE_ALLOWED_FILES.has(filename)) return false
  if (isDelta && (filename === 'dev.tsv' || filename === 'test.tsv' || filename === 'train.tsv')) return false
  return true
}

/**
 * Returns true if a filename (not path) is allowed in the metadata tarball.
 * For delta releases, CC split files (dev/test/train) are also excluded.
 */
export const isAllowedInMetadata = (filename: string, isDelta: boolean): boolean => {
  if (!METADATA_ALLOWED_FILES.has(filename)) return false
  if (isDelta && (filename === 'dev.tsv' || filename === 'test.tsv' || filename === 'train.tsv')) return false
  return true
}

// ---------------------------------------------------------------------------
// Release logging
// ---------------------------------------------------------------------------

/** Upload a GCS snapshot of accumulated logs every N completed locales. */
export const RELEASE_LOG_FLUSH_INTERVAL = 10

/** Max time between GCS log flushes (ms). Ensures logs are uploaded even when
 *  large locales take a long time to process, regardless of job count. */
export const RELEASE_LOG_FLUSH_MAX_AGE_MS = 10 * 60 * 1000

/**
 * TTL applied to all release-scoped Redis keys.
 * Acts as a safety net -- keys are explicitly cleaned up after a successful
 * run, but the TTL ensures they expire even if cleanup fails or the process
 * crashes. With parallel clip downloads a full run completes in hours,
 * so 24 h gives ample headroom for restarts while keeping Redis lean.
 */
export const RELEASE_LOG_KEY_TTL_SEC = TimeUnitsSec.DAY

/**
 * Attempts at writing a tarball's process-log row and outcome (one MULTI), and
 * the wait before each retry. The Redis client has retried the command
 * already; without the row the run never counts the tarball, and never ends.
 */
export const RELEASE_LOG_ROW_ATTEMPTS = 3
export const RELEASE_LOG_ROW_RETRY_MS = 30_000 // 30 s

/**
 * Attempts at the end-of-run upload of a group's log snapshots, and the wait
 * before each retry. No later job retries them: the run's last group
 * deletes the keys after this upload.
 */
export const RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS = 3
export const RELEASE_LOG_FINAL_UPLOAD_RETRY_MS = 30_000 // 30 s

/**
 * TTL of the two log lists when the end-of-run upload failed and the cleanup
 * kept them: the next run of the release uploads them with its own rows.
 */
export const RELEASE_LOG_KEPT_TTL_SEC = TimeUnitsSec.WEEK
