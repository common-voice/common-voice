import type { Queue } from 'bullmq'
import type { Settings } from '../types'
import { confirmRerun } from './confirmRerun'

/** The queue calls the CLI makes. */
export type ReleaseQueue = Pick<Queue, 'add' | 'close' | 'getJobCounts'>

/** What the CLI takes from its process: the queue, the terminal and the question. */
export type StartDeps = {
  openQueue: () => ReleaseQueue
  isTTY: boolean
  ask: (question: string) => Promise<string>
}

/** Checks the arguments, asks before a rerun, enqueues the init job; returns the exit code. */
export const enqueueRelease = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- commander's action options are untyped
  args: any,
  { openQueue, isTTY, ask }: StartDeps,
): Promise<number> => {
  // -f is required for delta releases (defines the start of the time window)
  if (args.type === 'delta' && args.from === '1970-01-01 00:00:00') {
    console.error(
      'Error: -f (--from) is required for -t delta.\n' +
        'It defines the start of the time window for clips included in the delta.\n' +
        "Example: -t delta -f '2025-09-05 00:00:00' -u '2026-03-09 23:59:59'",
    )
    return 1
  }

  // -p is required for full releases (bootstraps clips from previous tarball)
  if (args.type === 'full' && !args.previousReleaseName) {
    console.error(
      'Error: -p (--previousReleaseName) is required for -t full.\n' +
        'It specifies the previous release whose clips bootstrap the new one.\n' +
        'Example: -t full -r cv-corpus-25.0-2026-03-09 -p cv-corpus-24.0-2025-12-05',
    )
    return 1
  }

  // -d is required for full releases (datasheets filename never matches release name)
  if (args.type === 'full' && !args.datasheetsFile) {
    console.error(
      'Error: -d (--datasheets-file) is required for -t full.\n' +
        'The datasheets JSON filename does not match the release name,\n' +
        'so it must always be specified explicitly.\n' +
        "Example: -d 'datasheets-2026-03-09.json'",
    )
    return 1
  }

  // -p is ignored for variants (source is always the same release, derived from -r)
  if (args.type === 'variants' && args.previousReleaseName) {
    console.warn(
      'Warning: -p (--previousReleaseName) is ignored for -t variants.\n' +
        'Variant releases use -r (releaseName) as the source full release.',
    )
  }

  // -p is ignored for delta and statistics
  if (
    (args.type === 'delta' || args.type === 'statistics') &&
    args.previousReleaseName
  ) {
    console.warn(
      `Warning: -p (--previousReleaseName) is ignored for -t ${args.type}.`,
    )
  }

  const job: Settings = {
    type: args.type,
    from: args.from,
    until: args.until,
    releaseName: args.releaseName,
    previousReleaseName:
      args.type === 'full' ? args.previousReleaseName : undefined,
    languages: args.languages || [],
    licenseMode: args.licenseMode || 'unlicensed',
    datasheetsFile: args.datasheetsFile,
    force: args.force || false,
    verbosity: args.verbosity || 'normal',
  }

  const queue = openQueue()
  // Closed on every way out, a failed count, question or add included.
  try {
    const decision = await confirmRerun({
      languages: job.languages,
      force: job.force ?? false,
      yes: args.yes || false,
      isTTY,
      releaseName: job.releaseName,
      counts: async () => {
        const c = await queue.getJobCounts(
          'active',
          'waiting',
          'delayed',
          'prioritized',
        )
        return {
          active: c.active ?? 0,
          waiting: (c.waiting ?? 0) + (c.delayed ?? 0) + (c.prioritized ?? 0),
        }
      },
      ask,
    })
    if (decision !== 'proceed') {
      console.error(
        decision === 'refuse'
          ? 'Error: a -l rerun without --force needs --yes when not run from a terminal.\n' +
              "Its init clears the release's processing guard and resets its counters:\n" +
              'pass --yes only once no job of this release is running.'
          : 'Aborted: nothing enqueued.',
      )
      return 1
    }

    await queue.add('init', job)
    console.log(`Job enqueued: ${job.type} release "${job.releaseName}"`)
    return 0
  } finally {
    await queue.close()
  }
}
