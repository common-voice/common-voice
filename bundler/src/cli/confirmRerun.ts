import { createInterface } from 'node:readline/promises'

/** The queue's active jobs, and the jobs waiting to run (waiting, delayed, prioritized). */
export type JobCounts = { active: number; waiting: number }

/** What decides whether a run is enqueued: its options, the terminal, and how to count and ask. */
export type RerunCheck = {
  languages: string[]
  force: boolean
  yes: boolean
  isTTY: boolean
  releaseName: string
  counts: () => Promise<JobCounts>
  ask: (question: string) => Promise<string>
}

/** `proceed`: enqueue the init; `refuse`: no terminal and no --yes; `abort`: the operator said no. */
export type RerunDecision = 'proceed' | 'refuse' | 'abort'

/**
 * A `-l` run without `--force` is a rerun: its init clears the release's whole
 * processing HASH and resets the release's counters to the rerun's own count
 * (`worker.ts`, `queue.ts`). Started while a job of the release is running, a
 * stalled locale can be claimed and built twice, and an early FINISHED deletes
 * the release's Redis keys and drains the queue. Asked on a terminal; with no
 * terminal only `--yes` lets it through. Selective `--force` keeps the other
 * locales' entries and the counters, so it is not asked.
 */
export const rerunWarning = (
  releaseName: string,
  languages: string[],
  { active, waiting }: JobCounts,
): string =>
  [
    `Are you sure? This reruns ${languages.join(', ')} of "${releaseName}".`,
    `Its init clears the release's whole processing guard and resets its counters to this rerun's count.`,
    `If any job of this release is still running, a stalled locale can be built twice,`,
    `and FINISHED can print early, delete the release's Redis keys and drain the queue: waiting locales are never built.`,
    `Run it only once no job of this release is running.`,
    `The queue has ${active} active and ${waiting} waiting job(s), of any release.`,
  ].join('\n')

/** Decides whether a run is enqueued: a `-l` rerun without `--force` or `--yes` is asked on a terminal, refused without one. */
export const confirmRerun = async (
  check: RerunCheck,
): Promise<RerunDecision> => {
  if (check.languages.length === 0 || check.force || check.yes) return 'proceed'
  if (!check.isTTY) return 'refuse'
  const warning = rerunWarning(
    check.releaseName,
    check.languages,
    await check.counts(),
  )
  const answer = await check.ask(`${warning}\nContinue? [y/N] `)
  return /^y(es)?$/i.test(answer.trim()) ? 'proceed' : 'abort'
}

/** Asks one question; Ctrl-C, Ctrl-D or the end of input answers with an empty string. */
export const askOnTerminal = async (
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<string> => {
  const rl = createInterface({ input, output })
  const closed = new Promise<string>(resolve =>
    rl.once('close', () => resolve('')),
  )
  try {
    return await Promise.race([rl.question(question).catch(() => ''), closed])
  } finally {
    rl.close()
  }
}
