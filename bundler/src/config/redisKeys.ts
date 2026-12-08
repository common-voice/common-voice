// ---------------------------------------------------------------------------
// Redis key builders
//
// Prefix `scripted:` namespaces keys for the scripted-speech bundler.
// Future bundlers (SPS, CS) can use their own prefix without colliding.
// ---------------------------------------------------------------------------

const REDIS_PREFIX = 'scripted'

export const redisKeys = {
  /** List of serialised TSV rows for the problem-clips report. */
  problemClips: (releaseName: string) =>
    `${REDIS_PREFIX}:log:problem-clips:${releaseName}`,
  /** List of serialised TSV rows for the process-log report. */
  processLog: (releaseName: string) =>
    `${REDIS_PREFIX}:log:process:${releaseName}`,
  /**
   * Total tarballs scheduled for this run (SET by the init job). Its presence
   * also marks the run as open: the end-of-run cleanup deletes it.
   */
  localeTotal: (releaseName: string) =>
    `${REDIS_PREFIX}:jobs:total:${releaseName}`,
  /**
   * HASH of the clips each tarball of this run counts for in the progress
   * (field = the tarball path, value = its clip count). Set at the tarball's
   * first outcome and again when a success replaces it, so a tarball counts
   * once; the progress is the sum of its values. Reset with the run's
   * counters, deleted at the end of the run.
   */
  clipsCredited: (releaseName: string) =>
    `${REDIS_PREFIX}:clips:credited:${releaseName}`,
  /** Total expected clips of the run's tarballs (SET by the init job, 0 when none). */
  clipsTotal: (releaseName: string) =>
    `${REDIS_PREFIX}:clips:total:${releaseName}`,
  /** ISO 8601 timestamp of the start of the run (SET by the init job each time it adds jobs). */
  timeStart: (releaseName: string) =>
    `${REDIS_PREFIX}:time:start:${releaseName}`,
  /**
   * SET of locale names that have been successfully processed.
   * Used as a fast-path duplicate check before the authoritative GCS call.
   */
  done: (releaseName: string) => `${REDIS_PREFIX}:done:${releaseName}`,
  /**
   * HASH of locale identifiers currently being processed (field = "locale" or
   * "locale|license", value = heartbeat in ms, refreshed every
   * LOCK_EXTEND_INTERVAL_MS by the pod that builds the language). Guards
   * against duplicate processing when BullMQ re-dispatches a job: the new copy
   * waits while the heartbeat is fresh, takes over once it is older than
   * PROCESSING_STALE_MS, and claims the language with HSETNX when the entry is
   * gone, the tarball has no outcome and the run is still open. Deleted by a
   * normal or full --force init and at the end of the run; selective --force
   * removes the targeted fields only.
   */
  processing: (releaseName: string) =>
    `${REDIS_PREFIX}:processing:${releaseName}`,
  /**
   * HASH of this run's outcomes, one per tarball (field = the tarball path,
   * value = the status of its latest row). flushReleaseLogs sets it in the
   * same MULTI as the row; its length is the run's progress count, compared
   * with localeTotal. Tells a waiting, skipping or stalled job whether the
   * tarball has an outcome. Reset with the run's counters, deleted at the end
   * of the run.
   */
  logged: (releaseName: string) => `${REDIS_PREFIX}:logged:${releaseName}`,
  /** ISO 8601 timestamp of the last GCS log flush. */
  lastFlush: (releaseName: string) =>
    `${REDIS_PREFIX}:log:last-flush:${releaseName}`,
  /**
   * Counter of release name groups still running (e.g. base + licensed = 2).
   * Keyed by base release name. Decremented when each group finishes
   * (count === total). Cleanup + drain only runs when this reaches 0.
   */
  pendingGroups: (baseReleaseName: string) =>
    `${REDIS_PREFIX}:pending-groups:${baseReleaseName}`,
}
