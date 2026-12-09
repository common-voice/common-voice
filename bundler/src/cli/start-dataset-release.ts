import 'dotenv/config'
import { program, Option } from 'commander'
import { Queue } from 'bullmq'
import { getRedisUrl, VERBOSITY_CHOICES } from '../config'
import { askOnTerminal } from './confirmRerun'
import { enqueueRelease } from './enqueueRelease'

program
  .name('start-dataset-release')
  .description('Enqueue a dataset release job for the bundler worker')
  .requiredOption(
    '-t, --type <type>',
    `
     Determines the type of the dataset release or whether to generate statistics
     <type>: 'full | delta | statistics | variants'
    `,
  )
  .option(
    '-f, --from <datetime>',
    "Earliest date to be included in the release, e.g. '2000-01-01 00:00:00'",
    '1970-01-01 00:00:00',
  )
  .requiredOption(
    '-u, --until <datetime>',
    "Latest date (inclusive) to include clips in the release, e.g. '2026-03-09 23:59:59'",
  )
  .requiredOption(
    '-r, --releaseName <name>',
    "Define the release name, usually in the shape of 'cv-corpus-15.0-{delta-}2023-10-19'",
  )
  .option(
    '-l, --languages <language...>',
    `
    Optional list of languages to create a release for. Every other language will be ignored.
    This option is useful if you want to create a release for only certain languages.
    `,
  )
  .option(
    '-p, --previousReleaseName <name>',
    `
    Required for full releases. The previous release whose clips will be downloaded
    to bootstrap the new release. Ignored for delta, statistics, and variants.
    Usually in the shape of 'cv-corpus-24.0-2025-12-05'.
    `,
  )
  .option(
    '-d, --datasheets-file <file>',
    `
    Datasheets JSON filename or full URL. Required for full releases.
    Resolved against DATASHEETS_BASE_URL if not a URL.
    Example filename: 'datasheets-2026-03-09.json'
    Example URL: 'https://raw.githubusercontent.com/common-voice/cv-datasheets/<commit>/releases/datasheets-2026-03-09.json'
    `,
  )
  .option(
    '--force',
    `
    Bypass all existence checks and re-create release tarballs from scratch.
    Overwrites any existing archives in GCS. Useful for fixing corrupt releases.
    `,
    false,
  )
  .option(
    '-y, --yes',
    `
    Skip the confirmation a -l rerun (without --force) asks for. Required when
    not run from a terminal. Use only once no job of this release is running.
    `,
    false,
  )
  .addOption(
    new Option(
      '--license-mode <mode>',
      `
    Define how to handle licensed and unlicensed sentences/clips:
    - 'unlicensed' (default): Only include CC0 (unlicensed) sentences/clips
    - 'licensed': Only include licensed sentences/clips (optimized: only processes locales with licenses)
    - 'both': Create separate bundles for unlicensed and each license type
    `,
    )
      .choices(['unlicensed', 'licensed', 'both'])
      .default('unlicensed'),
  )
  .addOption(
    new Option(
      '--verbosity <level>',
      `
    Control output verbosity and subprocess log detail:
    - 'quiet':   Warnings and errors only; all subprocess output suppressed
    - 'normal':  Standard operation (default)
    - 'verbose': Debug-level logs + subprocess stderr streamed live
    - 'debug':   All output including subprocess stdout, tqdm progress bars
    `,
    )
      .choices([...VERBOSITY_CHOICES])
      .default('normal'),
  )

  .action(async args => {
    process.exit(
      await enqueueRelease(args, {
        openQueue: () =>
          new Queue('datasetRelease', {
            connection: { host: getRedisUrl() },
          }),
        isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        ask: askOnTerminal,
      }),
    )
  })

program.parse()
