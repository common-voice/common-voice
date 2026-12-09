# MDC Uploader

CLI tool that uploads Common Voice release tarballs to [Mozilla Data Collective](https://mozilladatacollective.com/) (MDC) via the MDC API. Each upload includes a datasheet as metadata, displayed on the dataset page in MDC.

Supports both SCS (Scripted Speech) and SPS (Spontaneous Speech) releases, including full, delta, and future licensed, and variant dataset types.

This package also ships a companion tool, **`mdc-disable`**, which sets prior dataset versions to private on MDC (used before publishing a new version). See [Companion Tool: mdc-disable](#companion-tool-mdc-disable).

For architecture and development details see [DEVELOPER.md](DEVELOPER.md).

## Capabilities

- Can upload release tarballs for all locales to MDC in a single batch run
- Can auto-detect available locales from the release directory (sorted largest-first)
- Can upload specific locales only via `-l`
- Can attach datasheet metadata to each dataset submission for display on MDC
- Can handle full (CC0), delta (CC0), licensed (e.g. CC-BY 4.0), and variant release types
- Can retry only failed locales from a previous run via `--retry-failed`
- Can resume a partially uploaded locale (multipart) via `--resume` -- only missing parts are re-sent
- Can upload new file versions to existing MDC datasets via `--submission-id`
- Can preview uploads without calling MDC via `--dry-run` (checks each tarball is there; downloads nothing)
- Can stream uploads directly from GCS to MDC without downloading to disk (default for `gs://` base dirs)
- Can upload multiple locales concurrently via `-j` (default: 4 jobs, streaming mode only)
- Can upload several parts of one large locale in parallel via `--part-workers` (default: 4 for tarballs of 10 GB or more, streaming mode only)
- Can auto-retry failed locales up to 3 times before marking them as failed (not when a retry cannot help: the API key or its access is refused, the tarball, dataset or submission is missing, or a draft was left behind)
- Can read files from local directories or GCS buckets (`gs://` URIs)
- Can wait out 429 rate limiting (Retry-After) on every MDC call, including each part's upload URL
- Can recover orphaned drafts on retry -- if upload succeeded but metadata update failed, `--retry-failed` skips re-upload and resumes from step 3
- Can log full HTTP request payloads and response bodies on error for debugging
- Can write all output to a log file via `--log-file` (always captures DEBUG level)
- Can persist batch state to JSON after each locale for `--retry-failed` support
- Can save log file and state JSON to `<base-dir>/<release>/upload-logs/` after each batch so they survive pod recycling

## Data Pipeline

```mermaid
flowchart LR

    subgraph SCS["Scripted Speech (SCS)"]
        SCS_DB[("DB")]
        SCS_GCS["GCS"]
    end
    subgraph SCS_BUN["SCS Bundler"]
        CC["CorporaCreator"]
    end
    subgraph SCS_BUN2["SCS Bundler"]
      UP["Uploader ◀"]
    end

    DSH["cv-datasheets"]

    subgraph SPS["Spontaneous Speech (SPS)"]
        SPS_DB[("DB")]
        SPS_GCS["GCS"]
    end
    subgraph SPS_BUN["SPS Bundler"]
        QA["QA Pipeline"]
    end

    BUN_GCS["GCS
    datasets
    datasheets
    stats"]

    MDC[["MDC
    downloads"]]
    CDS[["cv-dataset"]]

    SCS_DB -->|data| SCS_BUN
    SCS_GCS -->|clips| SCS_BUN
    DSH -->|JSON| SCS_BUN
    DSH -->|JSON| SPS_BUN
    SPS_DB -->|data| SPS_BUN
    SPS_GCS -->|audio| SPS_BUN
    SCS_BUN --> BUN_GCS
    SPS_BUN --> BUN_GCS
    BUN_GCS -->|datasets| UP
    BUN_GCS -->|datasheets| UP
    UP -->|API| MDC
    BUN_GCS -->|stats| CDS

    style UP fill:#1a73e8,color:#ffffff,stroke:#1558b0,stroke-width:2px
```

## Authentication

API keys are created in the MDC platform under your profile settings. Dev and prod environments use separate accounts and keys.

Set the key for your target environment:

```bash
export MDC_API_KEY_DEV=your-dev-key
export MDC_API_KEY_PROD=your-prod-key
```

Not required for `--dry-run`.

## Quick Start

```bash
# Install (Python 3.13, the version the bundler image runs)
cd bundler/uploader
python3.13 -m venv .venv
source .venv/bin/activate
pip install --require-hashes -r requirements.lock
pip install --no-deps -e .

# Dry run -- preview what would be uploaded
mdc-upload -r sps-corpus-3.0-2026-03-09 -ut dev --dry-run

# Upload a single locale to dev MDC (requires MDC_API_KEY_DEV)
mdc-upload -r sps-corpus-3.0-2026-03-09 -l ga-IE -ut dev

# Upload all locales to production (requires MDC_API_KEY_PROD)
mdc-upload -r cv-corpus-25.0-2026-03-09 -ut prod
```

## CLI Reference

```txt
mdc-upload [OPTIONS]

Required:
  -r,  --release TEXT                          Release name (e.g. cv-corpus-25.0-2026-03-09)

Optional:
  -ut, --upload-target [dev|prod]              MDC target environment (default: dev)
  -l,  --locales TEXT                          Space-separated locale codes (default: auto-detect)
  -rt, --release-type [full|delta|licensed|variants] Release type (default: full)
       --base-dir TEXT                         Root directory with release files (default: /gcs)
       --submission-id TEXT                    Existing MDC submission ID (version update mode)
       --retry-failed FILE                     State JSON from a previous run (retries failed only)
       --resume                                Resume a partial upload from saved SDK state (use with -r and -l)
       --dry-run                               Preview without uploading
  -j,  --jobs INTEGER                          Concurrent locale uploads (default: 4, streaming only)
       --no-stream                             Disable GCS streaming; download to temp before upload
       --part-workers INTEGER                  Parallel parts within one locale (default: 4, streaming only)
       --part-workers-min-gb FLOAT             Smallest tarball that gets --part-workers (default: 10)
       --max-parts-in-memory INTEGER           Cap on 256 MB parts in memory, whole batch (default: 24 = 6 GB)
       --log-file PATH                         Write log output to file (always DEBUG level)
  -v,  --verbose                               Debug logging on console + show MDC SDK output
  -h,  --help                                  Show help and exit
```

### Locale auto-detection

When `--locales` is omitted, the tool checks all known locales (from the Common Voice API) against the release directory and includes only those with existing tarballs. Locales are sorted largest-first by file size, so with `-j N` the big locales start together instead of finishing one by one at the end of the batch.

### 429 Rate Limiting

Every MDC API call (draft, upload, each part's upload URL, metadata, submit) handles a 429 itself:

1. Reads `Retry-After` and waits that long (up to 1 hour), then repeats the same call, up to 3 tries
2. A dropped connection or 5xx is repeated the same way only for calls that are safe to repeat (URL requests, the metadata update, the file upload, which resumes); never for draft creation or submit
3. If a call still fails, the locale fails as usual (an orphaned draft after step 1, recoverable with `--retry-failed` or `--resume`) and the batch continues
4. The batch never aborts -- all failures are collected and shown in the summary

### GCS Streaming Mode

When `--base-dir` is a `gs://` URI, streaming is enabled by default. Instead of downloading each tarball to a temp file before uploading, the tool reads 256 MB chunks directly from GCS and uploads each chunk to MDC via presigned URLs. This eliminates the multi-hour download phase for large files (85-100 GB) and enables concurrent uploads.

- Parallel parts: tarballs of at least `--part-workers-min-gb` (default 10 GB) upload `--part-workers` parts at once (default 4); smaller ones use one stream. Parts are still read and hashed in order, so resume and the checksum are unchanged
- Memory: up to `workers + 1` parts of 256 MB per locale (the next part is read while the others upload), capped for the whole batch by `--max-parts-in-memory` (default 24 = 6 GB)
- Disk: zero (no temp files)
- Progress: logged per finished part, with the locale's average MB/s; the batch log names the parallel-part locales
- Resume: supported via the same state file format as non-streaming mode
- Each part costs one MDC API call for its presigned URL: ask MDC to lift the hourly rate limit for the upload day

Use `--no-stream` to fall back to the download-to-temp path. Concurrency (`-j`) is only available in streaming mode -- non-streaming mode runs sequentially to avoid disk exhaustion.

### Error Output

By default, errors show a single-line message. Use `-v` for full tracebacks:

```bash
# Clean error output (default)
[2026-03-13 14:30:00] [ERROR] [UPLOAD    ] Fatal: Invalid release name 'bad-name'
[2026-03-13 14:30:00] [ERROR] [UPLOAD    ] Re-run with -v for full traceback

# Verbose traceback
mdc-upload -r bad-name -ut dev -v
```

## Usage Examples

### Upload by release type

```bash
# Full (CC0) release -- default
mdc-upload -r cv-corpus-25.0-2026-03-09 -ut prod

# Delta (CC0) -- only new clips since last release
mdc-upload -r cv-corpus-25.0-delta-2026-03-09 -rt delta -ut prod

# Licensed (CC-BY 4.0) tarballs
mdc-upload -r cv-corpus-25.0-2026-03-09 -rt licensed -ut prod

# Variant datasets
mdc-upload -r cv-corpus-25.0-2026-03-09 -rt variants -ut prod
```

### Upload from a local directory (testing)

```bash
# Point --base-dir to a directory with the same structure as the GCS mount
mdc-upload -r sps-corpus-3.0-2026-03-09 --base-dir ./test-releases -ut dev -l ga-IE
```

### Upload specific locales

```bash
mdc-upload -r cv-corpus-25.0-2026-03-09 -ut prod -l "en ga-IE mt"
```

### Concurrent uploads (streaming)

```bash
# 8 concurrent streams from GCS (default is 4)
mdc-upload -r cv-corpus-25.0-2026-03-09 --base-dir gs://common-voice-bundler -ut prod -j 8

# Sequential (disable concurrency)
mdc-upload -r cv-corpus-25.0-2026-03-09 --base-dir gs://common-voice-bundler -ut prod -j 1

# One large locale alone: 8 parts at once
mdc-upload -r cv-corpus-25.0-2026-03-09 --base-dir gs://common-voice-bundler -ut prod -l ps --part-workers 8

# One upload stream per locale, whatever the size
mdc-upload -r cv-corpus-25.0-2026-03-09 --base-dir gs://common-voice-bundler -ut prod --part-workers 1

# Disable streaming entirely (download to temp, sequential only)
mdc-upload -r cv-corpus-25.0-2026-03-09 --base-dir gs://common-voice-bundler -ut prod --no-stream
```

### Update an existing dataset

```bash
# Upload a new file version to an approved dataset on MDC
mdc-upload -r cv-corpus-26.0-2026-06-15 -l en --submission-id abc-123 -ut prod
```

### Retry failed locales

```bash
# After a batch run with failures, retry only the failed ones
mdc-upload --retry-failed ./upload-state-cv-corpus-25.0-2026-03-09-20260313T143000.json
```

### Resume a partial upload

When a large locale fails midway through the multipart upload, the SDK saves per-part progress. On GCSFuse mounts (production), state is written directly to `<base-dir>/<release>/upload-logs/` so it survives pod eviction. Use `--resume` to pick up where it left off -- only the remaining parts are uploaded:

```bash
# Resume a failed fr upload (requires -r and -l)
mdc-upload --resume -r cv-corpus-25.0-2026-03-09 -l fr -ut prod
```

The batch summary prints the exact `--resume` command for any locale that has a partial state file.

## Directory Structure

`--base-dir` is the root directory containing release folders. The release name (`-r`) selects the subfolder. Tarballs and datasheets live inside it:

```txt
--base-dir /mnt/cv-datasets
               |
               +-- sps-corpus-3.0-2026-03-09/          <-- -r sps-corpus-3.0-2026-03-09
               |   +-- sps-corpus-3.0-2026-03-09-ga-IE.tar.gz    <-- tarball (per locale)
               |   +-- sps-corpus-3.0-2026-03-09-en.tar.gz
               |   +-- sps-corpus-3.0-2026-03-09-mt.tar.gz
               |   +-- datasheets/
               |   |   +-- sps-corpus-3.0-2026-03-09-datasheet-ga-IE.md  <-- datasheet (per locale)
               |   |   +-- sps-corpus-3.0-2026-03-09-datasheet-en.md
               |   |   +-- sps-corpus-3.0-2026-03-09-datasheet-mt.md
               |   +-- upload-logs/                                <-- auto-saved after each batch
               |       +-- mdc-upload-sps-corpus-3.0-...-20260322T143000.log
               |       +-- upload-state-sps-corpus-3.0-...-20260322T143000.json
               |
               +-- cv-corpus-25.0-2026-03-09/           <-- -r cv-corpus-25.0-2026-03-09
               |   +-- cv-corpus-25.0-2026-03-09-en.tar.gz
               |   +-- datasheets/
               |       +-- cv-datasheet-25.0-en.md
               |
               +-- cv-corpus-25.0-delta-2026-03-09/     <-- -r cv-corpus-25.0-delta-2026-03-09 -rt delta
               |   +-- cv-corpus-25.0-delta-2026-03-09-en.tar.gz
               |   +-- datasheets/
               |       +-- cv-datasheet-25.0-en.md
               |
               +-- cv-corpus-25.0-2026-03-09-licensed/  <-- -r cv-corpus-25.0-2026-03-09 -rt licensed
                   +-- cv-corpus-25.0-2026-03-09-en-CC-BY_4.0.tar.gz
                   +-- datasheets/
                       +-- cv-datasheet-25.0-en-CC-BY_4.0.md
```

Example mapping:

```bash
mdc-upload -r sps-corpus-3.0-2026-03-09 --base-dir /mnt/cv-datasets -ut dev -l ga-IE --dry-run
```

```txt
--base-dir  =  /mnt/cv-datasets
-r          =  sps-corpus-3.0-2026-03-09
-l          =  ga-IE

Tarball  :  /mnt/cv-datasets/sps-corpus-3.0-2026-03-09/sps-corpus-3.0-2026-03-09-ga-IE.tar.gz
Datasheet:  /mnt/cv-datasets/sps-corpus-3.0-2026-03-09/datasheets/sps-corpus-3.0-2026-03-09-datasheet-ga-IE.md
```

When `--locales` is omitted, the tool checks all known locales (from the CV API) against the release directory and includes only those with existing tarballs.

## Data Flow

The uploader reads tarballs from `--base-dir` and uploads them to MDC via the API. Each tarball is uploaded as a dataset submission, with the corresponding datasheet attached as metadata.

For `gs://` URIs, GCS streaming is used by default -- chunks are read directly from GCS and uploaded to MDC without touching disk. For local directories, the SDK reads files directly. See [DEVELOPER.md](DEVELOPER.md) for details.

## Release Name Conventions

| Modality | Type  | Format                          | Example                           |
| -------- | ----- | ------------------------------- | --------------------------------- |
| SCS      | full  | `cv-corpus-{ver}-{date}`        | `cv-corpus-25.0-2026-03-09`       |
| SCS      | delta | `cv-corpus-{ver}-delta-{date}`  | `cv-corpus-25.0-delta-2026-03-09` |
| SPS      | full  | `sps-corpus-{ver}-{date}`       | `sps-corpus-3.0-2026-03-09`       |
| SPS      | delta | `sps-corpus-{ver}-delta-{date}` | `sps-corpus-3.0-delta-2026-03-09` |

## MDC Targets

| Target | URL                                         |
| ------ | ------------------------------------------- |
| dev    | `https://dev.mozilladatacollective.com/api` |
| prod   | `https://mozilladatacollective.com/api`     |

## Companion Tool: `mdc-disable`

`mdc-disable` sets **prior** dataset versions to private (`visibility=private`) on MDC. Run it before publishing a new version so users don't see two versions of the same locale side by side. It is a separate entry point installed by the same `pip install -e .`.

It scrapes the organization page for published datasets, resolves each dataset id to its submission id, and PATCHes `visibility=private`. It is serial, resumable, and 429-aware by design — exactly two MDC calls per dataset (one resolve + one PATCH), so a large run stays well under rate limits.

Authentication uses the **same** keys as `mdc-upload` (`MDC_API_KEY_DEV` / `MDC_API_KEY_PROD`). The org id is resolved per target; dev has no default org id, so set `MDC_ORG_ID` for dev runs.

### Quick Start

```bash
# Always dry-run first -- lists what would be disabled, makes no changes, needs no key
mdc-disable -ut prod -m sps --version 3.0 --dry-run

# Disable all SPS 3.0 datasets on prod (prompts for confirmation; requires MDC_API_KEY_PROD)
mdc-disable -ut prod -m sps --version 3.0

# Disable only specific locales of a version
mdc-disable -ut prod -m scs --version 25.0 -l "en ga-IE mt"
```

### CLI Reference

```txt
mdc-disable [OPTIONS]

Required:
  -ut, --target [dev|prod]        MDC environment to operate on
  -m,  --modality [sps|scs]       Speech modality
       --version TEXT             Dataset version to disable (e.g. 3.0)

Optional:
  -l,  --locales TEXT             Space-separated locale codes (default: all of the version)
       --base-dir TEXT            Base dir for org snapshot/state/logs (default: gs://$DATASETS_BUNDLER_BUCKET_NAME)
       --state-file PATH          Resume state path (default: .state/mdc-disable-<modality>-<version>-state.json)
       --fresh                    Force a fresh org-page scrape instead of the cached snapshot
       --dry-run                  List what would be disabled; make no changes
       --yes                      Skip the prod confirmation prompt
       --log-file PATH            Write a full debug log to this path
  -v,  --verbose                  Verbose console logging
  -h,  --help                     Show help and exit
```

Note: `-v` is `--verbose` (consistent with `mdc-upload`); the dataset version is the long-only `--version`.

### Org Snapshot & Resume

The org page is scraped once and cached to `<base-dir>/.state/org-snapshot.{json,tsv}`. Subsequent runs reuse the snapshot (re-scraped automatically when older than 48h, or on demand with `--fresh`), so repeated runs don't re-hit the org page.

Progress is written to the state file after every dataset. Re-running the **same** command resumes automatically: datasets already marked `done` are skipped, and a resolved submission id is reused without re-resolving. On exit, when `--base-dir` is a `gs://` bucket, the state file (and the log, if `--log-file` was set) is copied to `<base-dir>/mdc-disable-logs/` for audit. The command exits non-zero if any dataset failed, so a re-run retries only the failures.

### 429 Rate Limiting

On a 429, the tool reads the `Retry-After` header and waits (capped at 1h), retrying transient/5xx errors with exponential backoff before giving up on a dataset and continuing. A fixed one-second pause between datasets adds proactive headroom against bursting.
