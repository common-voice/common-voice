import { PassThrough } from 'node:stream'
import { askOnTerminal, confirmRerun, RerunCheck, rerunWarning } from './confirmRerun'

const check = (over: Partial<RerunCheck> = {}) => {
  const ask = jest.fn<Promise<string>, [string]>(async () => 'y')
  const counts = jest.fn(async () => ({ active: 2, waiting: 5 }))
  return {
    ask,
    counts,
    check: {
      languages: ['de', 'rw'],
      force: false,
      yes: false,
      isTTY: true,
      releaseName: 'cv-corpus-27.0-2026-12-01',
      counts,
      ask,
      ...over,
    } as RerunCheck,
  }
}

describe('confirmRerun', () => {
  it.each([
    ['no -l', { languages: [] }],
    ['selective --force', { force: true }],
    ['--yes on a terminal', { yes: true }],
    ['--yes with no terminal', { yes: true, isTTY: false }],
  ])('proceeds without asking: %s', async (_name, over) => {
    const { check: c, ask, counts } = check(over)
    await expect(confirmRerun(c)).resolves.toBe('proceed')
    expect(ask).not.toHaveBeenCalled()
    expect(counts).not.toHaveBeenCalled()
  })

  it('refuses a -l rerun with no terminal and no --yes, without asking', async () => {
    const { check: c, ask } = check({ isTTY: false })
    await expect(confirmRerun(c)).resolves.toBe('refuse')
    expect(ask).not.toHaveBeenCalled()
  })

  it.each(['y', 'Y', 'yes', ' YES '])('proceeds on %p', async answer => {
    const { check: c, ask } = check()
    ask.mockResolvedValueOnce(answer)
    await expect(confirmRerun(c)).resolves.toBe('proceed')
  })

  it.each(['', 'n', 'no', 'yep', 'sure'])('aborts on %p', async answer => {
    const { check: c, ask } = check()
    ask.mockResolvedValueOnce(answer)
    await expect(confirmRerun(c)).resolves.toBe('abort')
  })

  it('asks with the warning, the live counts and a default of no', async () => {
    const { check: c, ask } = check()
    await confirmRerun(c)
    expect(ask).toHaveBeenCalledWith(
      `${rerunWarning(c.releaseName, c.languages, { active: 2, waiting: 5 })}\nContinue? [y/N] `,
    )
  })
})

describe('askOnTerminal', () => {
  it('returns the typed answer', async () => {
    const input = new PassThrough()
    const answer = askOnTerminal('Continue? ', input, new PassThrough())
    input.write('yes\n')
    await expect(answer).resolves.toBe('yes')
  })

  // Ctrl-D, or stdin closed: an empty answer, which confirmRerun takes as no.
  it('answers empty at the end of input instead of waiting', async () => {
    const input = new PassThrough()
    const answer = askOnTerminal('Continue? ', input, new PassThrough())
    input.end()
    await expect(answer).resolves.toBe('')
  })
})

describe('rerunWarning', () => {
  it('names the locales, the release, the risk and the queue', () => {
    expect(rerunWarning('cv-corpus-27.0-2026-12-01', ['de', 'rw'], { active: 2, waiting: 5 })).toBe(
      [
        'Are you sure? This reruns de, rw of "cv-corpus-27.0-2026-12-01".',
        "Its init clears the release's whole processing guard and resets its counters to this rerun's count.",
        'If any job of this release is still running, a stalled locale can be built twice,',
        "and FINISHED can print early, delete the release's Redis keys and drain the queue: waiting locales are never built.",
        'Run it only once no job of this release is running.',
        'The queue has 2 active and 5 waiting job(s), of any release.',
      ].join('\n'),
    )
  })
})
