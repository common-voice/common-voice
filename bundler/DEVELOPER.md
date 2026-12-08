# Bundler -- Developer Guide

Technical internals for the Common Voice Dataset Bundler.
For usage and CLI reference see [README.md](README.md).

---

## Pipeline overview

For each locale the processing pipeline runs these steps:

1. Fetches MP3 clips -- streams previous-release and delta tarballs from GCS directly through `tar -xzf -` into the working directory (tarballs never land on disk), then prunes GDPR-deleted clips via a shell `sort`+`comm` pass against the DB query. A clip still missing keeps the reason the previous release logged for its audio (`TOO_SMALL`, `TOO_LONG`, `DURATION_ZERO`, from `logs/problem-clips/<locale>.tsv`) while the current limits still give that reason; every other missing clip is downloaded from GCS, `CLIP_DOWNLOAD_CONCURRENCY` at a time (default 64, 1 to 128). A downloaded clip under 256 bytes is excluded as `TOO_SMALL` (the webapp serves a clip from 256 bytes). A clip that is not in storage (404) is excluded as `FAILED_DOWNLOAD`, and the next release asks for it again. Any other download or write error (a storage outage, a full disk) gets one more pass once the rest of the download is done; a clip that fails again fails the locale, with its `error` row and no archive
2. Measures total audio duration via the `mp3-duration-reporter` binary
3. Filters problem clips -- clips exceeding 30 s and clips whose duration reads 0 ms (`DURATION_ZERO`: a truncated or corrupt MP3) are excluded; clips below 500 ms or between 17-30 s are flagged as warnings but kept
4. Applies the rule of five to the locale's `clips.tsv`: when the clips left after the problem-clip filter come from fewer than 5 distinct speakers, `age` and `gender` are blanked. Each archive counts its own final `clips.tsv`: a full archive the speakers it ships, a delta the speakers of its window. CorporaCreator's buckets, the datasheet and the stats are all built from that file. The rule counts an archive whole, not the slices inside it: a variant is counted only in its own variant archive (see [Variant releases](#variant-releases)). The count stops at the fifth speaker, and the file is closed there
5. Runs CorporaCreator (Python) to split clips into `train / dev / test` sets
6. Writes the reported, validated and unvalidated sentences TSVs
7. Generates a datasheet (`README.md`) for the locale
8. Uploads the locale's problem-clip log to GCS. This runs before the archive: a rerun skips a locale whose archive exists, so the archive is the last required output
9. Compresses all locale files into a `.tar.gz`. It streams the archive directly to GCS (no local tarball) when the locale has `STREAM_COMPRESS_CLIP_THRESHOLD` clips or more (default 2,000,000), when the free disk space is under the locale's data size plus 10 GB, or when either cannot be measured; otherwise it writes the tarball locally and uploads it
10. Streams a metadata-only `.tar.gz` archive directly to GCS
11. Calculates and uploads per-locale stats JSON
12. Cleans up temporary files
13. Pushes the locale's problem-clip rows to the release's Redis list (after the archive, so a locale that fails earlier adds none). A failure here only warns and the locale stays a success: its archive is out, and a rerun skips it anyway
14. Writes the locale's process-log row and the tarball's outcome to Redis (see [Run progress](#run-progress-one-outcome-per-tarball)); GCS snapshots of the process log and problem-clip report are uploaded every 10 tarballs, at the end of the run, and when a job completes more than 10 minutes after the last snapshot
15. On the final tarball of the run: cleans up all release-scoped Redis keys and drains the BullMQ queue

---

## Deduplication and skip logic

Before the pipeline runs, each locale job goes through a three-layer check in this order:

1. **Redis done SET** (fast path, ~1 ms) -- if the locale is already in the `scripted:done:<release>` SET, skip immediately without hitting GCS.
2. **GCS file-existence check** (authoritative) -- if the tarball already exists in the bucket, skip and backfill the done SET so future runs use the fast path.
3. **Processing guard HASH** (stall/crash recovery) -- `scripted:processing:<release>` is a HASH mapping locale identifiers (`locale` or `locale|license`) to heartbeat timestamps. Before processing, the bundler atomically claims the locale via `HSETNX`. If the entry already exists, the job (a BullMQ re-dispatch) **waits**, checking every `OWNER_POLL_INTERVAL_MS` (1 min) and renewing its own BullMQ lock meanwhile:
   - **Fresh heartbeat (age < `PROCESSING_STALE_MS`, 20 min)** -- another pod is working on it. Keep waiting.
   - **Stale heartbeat (age >= `PROCESSING_STALE_MS`)** -- the pod that held it has stopped. Overwrite the heartbeat and take over (logged as a warning).
   - **Entry gone** -- the `scripted:logged:<release>` HASH tells why. The tarball has an outcome: the job ends without a row (if the outcome is `error`, the job fails, so BullMQ shows the failure too). No outcome and the run has ended (its `scripted:jobs:total` key is gone, deleted by the end-of-run cleanup): the job ends without a row or a build. No outcome in an open run: the job claims the locale with `HSETNX` (the key gets the TTL again) and builds it, or keeps waiting if another pod claims it first.

   The heartbeat timestamp is refreshed every `LOCK_EXTEND_INTERVAL_MS` (5 min) alongside the BullMQ lock extension, so long-running locales are never falsely taken over. A lock renewal that fails is logged with `could not renew lock`.

After the pipeline completes (success or failure), the locale is removed from the processing HASH via `try/finally`. On success it is added to the done SET. A job that would skip (done SET or archive found) while the tarball already has an outcome in this run is a duplicate copy: it ends without a row, so it never turns the outcome into `skipped`.

### Run progress: one outcome per tarball

The process log records every event; the run counts tarballs. `flushReleaseLogs` runs one MULTI: `RPUSH` the row, read the tarball's earlier outcome, `HSET scripted:logged:<release> <tarball path> <status>`, `HLEN`, and refresh the TTL of the log, the HASH and the run's total. A MULTI that fails is tried again, up to 3 times 30 s apart (`RELEASE_LOG_ROW_ATTEMPTS`): without its row the run never counts the tarball, and never ends. The run's progress count is the `HLEN`. A later outcome for the same tarball (a pod that took over from one that came back, a waiter that took over after the stall row, a selective `--force` re-run) replaces the earlier one and is not counted again; its row stays in the log, and a snapshot is uploaded at once, as the group may have ended already. Each tarball's clips are set in `scripted:clips:credited:<release>` at its first outcome, and again when a `success` replaces an earlier outcome that was not one: set, not added, so a tarball counts once, and the clip progress is the sum of the HASH. The FINISHED summary, the group's final upload and the end-of-run cleanup fire only when the call created the tarball's outcome and the `HLEN` equals the run's total: one call sees that.

The final upload is tried 3 times, 30 s apart (`RELEASE_LOG_FINAL_UPLOAD_ATTEMPTS`, `RELEASE_LOG_FINAL_UPLOAD_RETRY_MS`): no later job retries it. A group that is not the last uploads its own logs; the last group uploads every group's (base, `-licensed`, `-variants`) before the cleanup, so a group whose final upload failed, or that had an outcome replaced since, is uploaded again. Should an upload still fail, the cleanup deletes the run's other keys and keeps the two log lists for a week (`RELEASE_LOG_KEPT_TTL_SEC`): they hold the rows of every run, so the next run of the release uploads them with its own.

Known limits:

- **A pod that stops right after the MULTI loses the end of the run.** Only the call that created the last outcome fires it, and an outcome written later for the same tarball only replaces it. The run then never logs FINISHED and its keys stay until their TTL; rerun with `--force` to start clean.
- **A selective `--force` of a locale that this run did not schedule ends the run one tarball early.** Its tarball is a new field in the HASH, so the `HLEN` reaches the total before the run's own last tarball: the final flush and the cleanup fire, and the queue is drained of jobs still waiting. Use a selective `--force` only for locales of the running run, or after the run has ended.
- **Writes after the run has ended start fresh keys.** A copy that took over and is still building, a duplicate job's skip, or a late stall row then writes into new keys: a process-log snapshot with that one row, and keys that expire after 24 h. The HASH is reset with the run's counters when a new run's jobs are added, deleted by a full `--force` init, and deleted with the other keys at the end of the run.

### Crash recovery

When a pod crashes mid-processing:

1. BullMQ detects the stalled job after the lock expires (10 min) and re-dispatches it.
2. The new pod finds the entry in the processing HASH and waits until its heartbeat is stale (20 min after the last beat), then takes the locale over.
3. **Total recovery time: ~20 min after the last heartbeat.** No manual intervention or `--force` needed.

BullMQ fails a job itself after it stalled twice (`maxStalledCount` 1), without running it again, so the processor never writes that job's row. The worker's `failed` handler (`recordStallFailure`) writes the `error` row instead, unless the tarball has an outcome already or a pod still beats for it: a live pod beats every 5 min, so a heartbeat younger than the lock duration (`BULLMQ_LOCK_DURATION_MS`, 10 min) means that pod writes the row. This happens when the pod that took over stops too, or when a copy that waits on a dead heartbeat has its own lock evicted. The handler leaves the processing entry in place, so a copy still waiting takes over at 20 min and its outcome replaces the `error`. The exception: when that `error` is the run's last outcome, it ends the run, and the waiting copy then ends without building. The locale is reported failed and needs a rerun.

A Redis or bucket call that fails before the build (the skip checks, the claim, the wait for another pod) fails the job too. The processor writes its `error` row by the same rule as `recordStallFailure`: never over an outcome, never while another pod beats for the language. When the job holds the processing entry itself, it removes it first, so a waiting copy can take the language. Should the row itself fail to write, the failure is logged.

A variant job keeps no heartbeat. When BullMQ fails a stalled `processVariants` job, `recordVariantStallFailure` writes an `error` row for each of its variants that has no outcome, so the run still reaches its total; should a pod still build a variant, its outcome replaces the `error`.

When all pods are restarted (intentional kill), the same mechanism applies -- stale entries are taken over once new workers pick up the re-dispatched jobs. To start a completely fresh run instead, use `--force`.

### `--force` mode

There are two `--force` variants depending on whether `-l` is also passed:

#### Full force (`--force` without `-l`)

The init handler performs a complete reset:

1. **Force-flushes logs** -- any accumulated problem-clips and process-log rows from the previous (potentially bad) run are uploaded to GCS before being destroyed. Log filenames include a run timestamp (e.g. `process-log-20260322T143005.tsv`), so previous runs are preserved. Covers all release name variants (base, `-licensed`, `-variants`).
2. **Obliterates the BullMQ queue** -- removes ALL jobs (active, waiting, delayed, completed, failed) via `queue.obliterate({ force: true })`. The queue is resumed immediately after.
3. **Clears Redis state** -- deletes ALL entries in the done SET(s), processing HASH(es) and logged HASH(es) for the release.
4. **Queue pre-filter** is skipped entirely -- all locales are scheduled regardless of state.
5. **Processor (`processLocale`)** bypasses both the Redis done-SET fast path and the GCS existence check. The tarball is re-created from scratch and uploaded, overwriting any existing archive.
6. **Variant processor (`processVariants`)** bypasses per-variant done-SET and GCS existence checks. The full-release tarball must still exist (source of clips).
7. **Statistics (`generateStatistics`)** re-generates stats unconditionally.
8. The **processing HASH guard** still prevents two pods from processing the same locale simultaneously within the new run.

#### Selective force (`--force -l en tr`)

Only the targeted locales are reset. The rest of the release (including any in-progress jobs) is untouched:

1. **Done SET** -- scans members and removes only those whose locale prefix matches a target (handles both `locale` and `locale|license` members).
2. **Processing HASH** -- scans fields and removes only matching entries.
3. **Logged HASH** -- left as it is: a re-done tarball's outcome replaces its earlier one without counting it again (the run's counters are not reset either).
4. **BullMQ jobs** -- scans completed, failed, waiting, and delayed jobs. Removes only those whose deterministic job ID contains a targeted locale. Active jobs for targeted locales cannot be forcefully removed (BullMQ returns 0 if locked), but their Redis state was cleared, so when the new jobs run they will supersede the old results.
5. **No queue obliteration** -- other locales' jobs continue processing normally.
6. **No log flush** -- only targeted locales are being re-done, not the whole run.

### End-of-run cleanup

When a release name group finishes (its count of tarball outcomes reaches its total), it decrements a `pendingGroups` counter. In `--license-mode both` there are two groups (base + licensed) with independent counters; only the last group to finish triggers cleanup:

1. **Deletes all release-scoped Redis keys** -- logs, counters, timestamps, done SET, processing HASH, logged HASH, for all release name variants (base, `-licensed`, `-variants`).
2. **Drains the BullMQ queue** -- removes any remaining completed/failed/delayed/waiting jobs.

All logs and stats are already persisted in GCS at this point. Redis keys have a 24-hour TTL (`RELEASE_LOG_KEY_TTL_SEC`) as a safety net in case cleanup fails.

The FINISHED summary has two scopes, labelled as such. `this run: processed | skipped | errors` counts this run's outcomes (the logged HASH). `release state, last row per tarball: N failed` lists the tarballs whose last row in the process log is an `error`: the log keeps the rows of earlier runs of the release, and a `skipped` row after an `error` keeps the tarball failed. Failed licensed tarballs are listed as `locale (licence)`, with the licence as the archive file name writes it (spaces and `/` become `_`).

---

## Variant releases

Variant releases produce one tarball per (locale, variant) combination. Requires a completed `full` release -- the bundler downloads the full tarball (derived from `-r`), filters clips by the `variant` column, runs CorporaCreator on each subset, and uploads to a `-variants` GCS directory. The rule of five is applied to each variant archive on its own: a variant with fewer than 5 distinct speakers (counted after the problem-clip filter, before CorporaCreator) has its age and gender blanked, whatever the locale's total. The blanking covers the variant archive only: the full archive is counted whole, so when the locale has 5 speakers or more, its `validated.tsv` and the other buckets keep the age and gender of a small variant's rows. Dispatches one BullMQ job per locale (not per variant) -- each job loops over the locale's variants internally.

---

## Directory structure

```text
bundler/
├── src/
│   ├── cli/                  # CLI tools (start-dataset-release, calculateDurations)
│   ├── config/               # Runtime configuration (env vars, constants, Redis keys)
│   │   ├── index.ts          # Barrel re-export
│   │   ├── config.ts         # Env-var parsing, IO getters, Config/DbConfig types
│   │   ├── constants.ts      # Time enums, lock/redlock, audio thresholds, release log settings
│   │   ├── datasheets.ts     # DATASHEETS_BASE_URL, Modality, modality-key mapping
│   │   └── redisKeys.ts      # Redis key builders (scripted: namespace)
│   ├── core/                 # Domain logic
│   │   ├── clips.ts          # Clip fetch (stream-extract + GDPR prune), clip downloads, TSV streaming
│   │   ├── compress.ts       # tar.gz streaming to GCS and filename helpers
│   │   ├── datasheets.ts     # Datasheet generation from cv-datasheets templates
│   │   ├── metadata.ts       # Metadata-only archive
│   │   ├── problemClips.ts   # Problem-clip duration filter, per-locale problem-clip log upload, previous release's reasons, Redis push
│   │   ├── releaseLogger.ts  # Per-locale process log, GCS flush via Redis
│   │   ├── reportedSentences.ts
│   │   ├── ruleOfFive.ts     # Rule of five: blanks age/gender of a clips.tsv with < 5 speakers
│   │   ├── sentences.ts      # Validated / unvalidated sentence TSVs
│   │   ├── localeData.ts     # Shared locale data extraction (clips, sentences, buckets, durations)
│   │   ├── stats.ts          # Per-locale statistics JSON (reads from localeData)
│   │   ├── upload.ts         # GCS archive upload (used by generateStatistics only)
│   │   ├── utils.ts          # Shared utilities (line counting, unit conversion, duration formatting)
│   │   └── locales.ts        # Locale + variant queries, accent/variant metadata
│   ├── infrastructure/
│   │   ├── corporaCreator.ts       # Python CorporaCreator subprocess
│   │   ├── database.ts             # MySQL connection
│   │   ├── datasheetsFetcher.ts    # Fetch pre-compiled datasheets JSON
│   │   ├── filesystem.ts           # Filesystem helpers (checksum, line count, file concat, line rewrite, back-pressured write)
│   │   ├── lineStream.ts            # Partial-line buffering helper for subprocess data events
│   │   ├── logger.ts               # Structured logger (levels + verbosity: quiet/normal/verbose/debug)
│   │   ├── mp3DurationReporter.ts  # Rust binary wrapper for MP3 duration
│   │   ├── queue.ts                # BullMQ queue setup
│   │   ├── redis.ts                # Shared ioredis client
│   │   ├── storage.ts              # Google Cloud Storage adapter (256 MB upload chunks)
│   │   └── tar.ts                  # tar extraction (file-based and stream-based)
│   ├── test-helpers/
│   │   └── tsv.ts              # Shared TSV serialisation helpers for tests
│   ├── worker/
│   │   ├── generateStatistics.ts  # Statistics-only release pipeline (re-run stats without clips)
│   │   ├── processor.ts           # Per-locale processing pipeline
│   │   ├── processVariants.ts     # Variant release processing (per-locale, loops variants)
│   │   └── worker.ts              # BullMQ worker entry point
│   ├── main.ts               # Service entry point
│   └── types.ts              # Shared TypeScript types
├── python/                   # Image venv: hashed lock (CorporaCreator + uploader + build backends), CorporaCreator pin
├── queries/                  # SQL query files
├── Dockerfile
├── jest.config.js
├── package.json
└── tsconfig.json
```

---

## Output layout

For a release named `cv-corpus-25.0-2026-03-06`:

```text
cv-corpus-25.0-2026-03-06/
├── cv-corpus-25.0-2026-03-06-en.tar.gz      # locale archive (includes README.md)
├── cv-corpus-25.0-2026-03-06-tr.tar.gz
├── ...
├── stats/
│   ├── stats_en.json
│   ├── stats_tr.json
│   └── ...
├── metadata/
│   ├── cv-metadata-25.0-2026-03-06-en.tar.gz
│   └── ...
├── datasheets/
│   ├── cv-datasheet-25.0-2026-03-06-en.md
│   ├── cv-datasheet-25.0-2026-03-06-tr.md
│   └── ...
└── logs/
    ├── problem-clips/
    │   ├── en.tsv                          # one locale's problem clips, its last build; the next release reads it
    │   └── ...
    ├── problem-clips-20260322T143005.tsv   # clips excluded or flagged during processing
    └── process-log-20260322T143005.tsv     # one row per locale: duration, clip count, speed, status
```

A licensed build names its per-locale file like its archive: `problem-clips/<locale>-<licence>.tsv`.

Each locale `.tar.gz` contains a `README.md` (the datasheet) alongside the clip and sentence files.

For variant releases, output goes to a separate `-variants` directory:

```text
cv-corpus-25.0-2026-03-06-variants/
├── cv-corpus-25.0-2026-03-06-cy-southwes.tar.gz
├── cv-corpus-25.0-2026-03-06-cy-northwes.tar.gz
├── cv-corpus-25.0-2026-03-06-ug-cyrl.tar.gz
├── ...
├── stats/
│   ├── stats_cy-southwes.json
│   └── ...
├── metadata/
│   ├── cv-metadata-25.0-2026-03-06-cy-southwes.tar.gz
│   └── ...
└── logs/
    ├── problem-clips-20260322T143005.tsv
    └── process-log-20260322T143005.tsv
```

---

## Progress output

On each locale job completion, a two-line progress summary is emitted:

```text
[q2tjm|2026-03-06T16:42:13.07] INFO   51% ..................................................
[q2tjm|2026-03-06T16:42:13.07] INFO  [en:ok] 15/120 tarballs | 1.3M/2.5M clips | 234c/s | elapsed 1h32m | ETA 1h28m
```

Line 1: space-padded percentage + 100-char bar.
Line 2: locale tag, metrics.
Progress is clip-based so the bar advances proportionally to actual audio processed.
Status tags: `ok`/`er`/`sk` for success, error, or skip.

---

## Verbosity

The `--verbosity` CLI flag controls both the logger output level and how subprocess output (CorporaCreator, mp3-duration-reporter, tar, wc/tail, prune script) is handled. It travels through BullMQ job data and is applied at job start via `applyVerbosity()`.

| Level     | Log level   | CC stdout | CC stderr       | Other subprocesses                                                                  |
| --------- | ----------- | --------- | --------------- | ----------------------------------------------------------------------------------- |
| `quiet`   | `warn`      | drained   | on failure only | `wc`/`tail` stderr as debug; tar and prune stderr only in a failure's message       |
| `normal`  | env default | drained   | on failure only | `wc`/`tail` stderr as warn; tar and prune stderr only in a failure's message        |
| `verbose` | `debug`     | streamed  | streamed live   | tar, prune and mp3-duration-reporter stderr streamed live; `wc`/`tail` as warn      |
| `debug`   | `debug`     | streamed  | streamed live   | as `verbose`                                                                        |

When `--verbosity` is not `normal`, it overrides the `LOG_LEVEL` environment variable. The verbosity state is stored in `logger.ts` alongside `currentLevel` and is read by subprocess handlers via `getVerbosity()`.

In `debug` mode, `TQDM_DISABLE` is not set and CorporaCreator's own `print()` output is visible. This reveals progress information that is normally suppressed.

---

## Testing

Tests use **Jest** with **ts-jest** (runs TypeScript directly, no pre-compile step).

```bash
npm test                                        # all tests
npm test -- --coverage                          # with coverage
npx jest src/core/datasheets.test.ts            # specific file
npx jest src/core/datasheets.e2e.test.ts        # e2e (skipped in CI; requires network)
```

| File                                           | Covers                                                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `src/config/config.test.ts`                    | Env-var defaults and overrides, log levels, `STREAM_COMPRESS_CLIP_THRESHOLD`, verbosity levels  |
| `src/config/constants.test.ts`                 | `CLIP_DOWNLOAD_CONCURRENCY`: default, bounds, a value of 0                                      |
| `src/config/redisKeys.test.ts`                 | Redis key builders: the release name in each key, one key per builder and release               |
| `src/core/__tests__/inputsCutoff.test.ts`      | Queries read clips, votes and sentences only up to the cut-off                                  |
| `src/core/cleanUp.test.ts`                     | Removal of the locale's working files, tarball, previous-release and delta subtrees             |
| `src/core/clips.test.ts`                       | Clip query columns and votes, `TSV_COLUMNS`, connection closed, download errors, size, prune    |
| `src/core/compress.test.ts`                    | Tar filename generation, path filtering, license sanitization                                   |
| `src/core/datasheets.test.ts`                  | Template filling, replacement map, table builders, dangling header cleanup                      |
| `src/core/datasheets.e2e.test.ts`              | Full pipeline with live GitHub data (skipped in CI)                                             |
| `src/core/localeData.test.ts`                  | Clips.tsv scanning, sentence file scanning, locale data orchestration, source filtering         |
| `src/core/locales.test.ts`                     | Delta locale selection (unlicensed and licensed)                                                |
| `src/core/metadata.test.ts`                    | Metadata archive helpers                                                                        |
| `src/core/problemClipBaseline.test.ts`         | Previous release's problem-clip reasons reused for missing clips, per-locale log upload         |
| `src/core/problemClips.test.ts`                | Duration filter classification, clips.tsv rewrite, Redis push, TTL                              |
| `src/core/pruneOrphanClips.test.ts`            | Orphan clips deleted against the DB query TSV; empty and missing clip directories               |
| `src/core/releaseLogger.test.ts`               | Row format, row retries, flush triggers, one outcome per tarball, clip credits, final upload retries, FINISHED scopes, cleanup |
| `src/core/reportedSentences.test.ts`           | reported.tsv with tabs and newlines flattened; connection closed, dropped on a failed stream    |
| `src/core/ruleOfFive.test.ts`                  | Rule of five on a clips.tsv: under 5 speakers blanked, stops at the fifth, after the problem filter, full and delta |
| `src/core/sentences.test.ts`                   | Ordered domain lists in both sentence queries; header-only files; connection closed or dropped  |
| `src/core/stats.test.ts`                       | `unitToHours` conversion, `buildLocale` mapping from `LocaleReleaseData`                        |
| `src/core/utils.test.ts`                       | `countLinesInFile`, `unitToHours`, `formatDuration`, `renderBar`, `formatCompact`, `formatEta`  |
| `src/infrastructure/cleanCacheDir.test.ts`     | Cache directory emptied; empty, missing or unremovable entries                                  |
| `src/infrastructure/corporaCreator.test.ts`    | `create-corpora` exit codes, kill, long stderr, the cut summary, the child's variables          |
| `src/infrastructure/datasheetsFetcher.test.ts` | Local file loading, modality mapping, error recovery                                            |
| `src/infrastructure/filesystem.test.ts`        | Line rewrites: transform and drop, in-place replace, source closed and left intact on an error  |
| `src/infrastructure/lineStream.test.ts`        | Partial-line buffering, multi-chunk assembly, flush, empty-line skipping                        |
| `src/infrastructure/logger.test.ts`            | `applyVerbosity` log-level mapping, `getVerbosity` state, output suppression/promotion          |
| `src/infrastructure/queue.test.ts`             | Run reset of the logged outcomes when jobs are added; no counter key; selective `--force`       |
| `src/infrastructure/storage.test.ts`           | GCS downloads: clips and streams intact, no listener warning, no global limit change            |
| `src/worker/processLocale.test.ts`             | Success/skip/error rows, wait/takeover/claim/run end, duplicates, stall row, failures before the build, lock renew, steps |
| `src/worker/processor.test.ts`                 | Job environment derivation, `uploadPath` precomputation, `--force`/`--verbosity` passthrough    |
| `src/worker/processVariants.test.ts`           | Variant filtering, env derivation, locale rewrite, write errors, error messages, demographics, stall rows |

---

## Datasheets

Datasheets are Markdown README files generated from templates stored in the
[cv-datasheets](https://github.com/common-voice/cv-datasheets) repository.

The bundler fetches a pre-compiled `datasheets-<release>.json` file that
contains templates (per language) and locale metadata. The `-d` CLI flag
accepts a filename (resolved against `DATASHEETS_BASE_URL`) or a full URL.

Filenames are resolved against `DATASHEETS_BASE_URL` (defaults to the `main`
branch of cv-datasheets). Override this env var to fetch from an unmerged
branch or a specific commit.

Datasheets are only generated for `full` releases. Delta and statistics
releases are silently skipped.

### Sources table truncation

The sources table in datasheets is truncated to keep it readable:

- Maximum **9 named sources** are shown (`SOURCES_MAX_ROWS`).
- Sources representing less than **1% of total sentences** (`SOURCES_MIN_PCT`) are excluded.
- Everything below the cutoff (plus any pre-existing "Other" from upstream data) is merged into a single "Other" row.
- If all sources qualify and fit within the limit, no "Other" row is shown.

---

## Stats JSON

Per-locale stats JSON files use machine-readable codes for accent and variant splits (e.g. `shapsug`, `ady-Cyrl`) rather than display names. The `backmap()` function in `stats.ts` translates names to codes using `accentCodeMap` / `variantCodeMap` loaded from the database. Names without a code mapping (including `""` for unspecified) pass through as-is.

The `variant` field was added to the `splits` object alongside `accent`, `age`, `gender`, and `sentence_domain`. For locales with no defined variants or accents, these fields are empty objects (`{}`).

---

## Redis keys

All keys use the `scripted:` prefix (see `config/redisKeys.ts`). `{rel}` is the effective release name (e.g. `cv-corpus-25.0-2026-03-09`, `...-licensed`, `...-variants`).

| Key                                | Type | Purpose                                                    |
| ---------------------------------- | ---- | ---------------------------------------------------------- |
| `scripted:done:{rel}`              | SET  | Locales successfully processed, as `locale` or `locale\|license` (fast-path skip check) |
| `scripted:processing:{rel}`        | HASH | Locales in progress (field = `locale` or `locale\|license`, value = heartbeat ms) |
| `scripted:logged:{rel}`            | HASH | Outcomes this run (field = tarball path, value = status)   |
| `scripted:log:process:{rel}`       | LIST | TSV rows for the process-log report                        |
| `scripted:log:problem-clips:{rel}` | LIST | TSV rows for the problem-clips report                      |
| `scripted:jobs:total:{rel}`        | STR  | Tarballs scheduled this run; its presence marks it open (its TTL is refreshed with every row, so a run with no row for 24 h reads as ended) |
| `scripted:clips:credited:{rel}`    | HASH | Clips each tarball counts for in the progress (field = tarball path, value = clip count) |
| `scripted:clips:total:{rel}`       | STR  | Total expected clips                                       |
| `scripted:time:start:{rel}`        | STR  | ISO 8601 timestamp of the start of the run (set by the init job each time it adds jobs) |
| `scripted:log:last-flush:{rel}`    | STR  | ISO 8601 timestamp of the last GCS log flush               |
| `scripted:pending-groups:{base}`   | STR  | Groups still running (e.g. 2 for `--license-mode both`)    |

All keys have a 24-hour TTL (`RELEASE_LOG_KEY_TTL_SEC`) as a safety net. They are explicitly deleted after a successful run completes; when the final log upload failed, the two log lists are kept for a week.
