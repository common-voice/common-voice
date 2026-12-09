import { enqueueRelease, ReleaseQueue } from './enqueueRelease'

const rerunArgs = {
  type: 'delta',
  from: '2026-06-12 00:00:00',
  until: '2026-09-11 00:00:00',
  releaseName: 'cv-corpus-27.0-delta-2026-09-11',
  languages: ['rw'],
}

const setup = (answer = 'y') => {
  const queue = {
    add: jest.fn(async () => undefined),
    close: jest.fn(async () => undefined),
    getJobCounts: jest.fn(async () => ({
      active: 2,
      waiting: 3,
      delayed: 2,
      prioritized: 1,
    })),
  }
  const ask = jest.fn<Promise<string>, [string]>(async () => answer)
  const openQueue = jest.fn(() => queue as unknown as ReleaseQueue)
  return { queue, ask, openQueue }
}

describe('enqueueRelease: a -l rerun without --force', () => {
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it('refuses with no terminal and no --yes: exit 1, nothing enqueued, the queue closed', async () => {
    const { queue, ask, openQueue } = setup()

    await expect(
      enqueueRelease(rerunArgs, { openQueue, isTTY: false, ask }),
    ).resolves.toBe(1)

    expect(queue.add).not.toHaveBeenCalled()
    expect(queue.close).toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Error: a -l rerun without --force needs --yes when not run from a terminal\./,
      ),
    )
  })

  it.each(['n', '', 'yep'])(
    'aborts on %p: exit 1, nothing enqueued, the queue closed',
    async answer => {
      const { queue, ask, openQueue } = setup(answer)

      await expect(
        enqueueRelease(rerunArgs, { openQueue, isTTY: true, ask }),
      ).resolves.toBe(1)

      expect(ask).toHaveBeenCalledTimes(1)
      expect(queue.add).not.toHaveBeenCalled()
      expect(queue.close).toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith('Aborted: nothing enqueued.')
    },
  )

  it('closes the queue when counting the jobs fails', async () => {
    const { queue, ask, openQueue } = setup()
    queue.getJobCounts.mockRejectedValueOnce(new Error('ECONNREFUSED'))

    await expect(
      enqueueRelease(rerunArgs, { openQueue, isTTY: true, ask }),
    ).rejects.toThrow('ECONNREFUSED')

    expect(queue.add).not.toHaveBeenCalled()
    expect(queue.close).toHaveBeenCalled()
  })

  it('enqueues the init job after a yes, and exits 0', async () => {
    const { queue, ask, openQueue } = setup('y')

    await expect(
      enqueueRelease(rerunArgs, { openQueue, isTTY: true, ask }),
    ).resolves.toBe(0)

    expect(queue.add).toHaveBeenCalledWith(
      'init',
      expect.objectContaining({
        type: 'delta',
        languages: ['rw'],
        force: false,
      }),
    )
    expect(queue.close).toHaveBeenCalled()
  })

  it('asks with the active count and every job still to run (waiting, delayed, prioritized)', async () => {
    const { ask, openQueue } = setup('n')

    await enqueueRelease(rerunArgs, { openQueue, isTTY: true, ask })

    expect(ask).toHaveBeenCalledWith(
      expect.stringContaining('The queue has 2 active and 6 waiting job(s)'),
    )
  })

  it('enqueues with --yes and no terminal, without asking', async () => {
    const { queue, ask, openQueue } = setup()

    await expect(
      enqueueRelease(
        { ...rerunArgs, yes: true },
        { openQueue, isTTY: false, ask },
      ),
    ).resolves.toBe(0)

    expect(ask).not.toHaveBeenCalled()
    expect(queue.add).toHaveBeenCalledWith(
      'init',
      expect.objectContaining({ languages: ['rw'] }),
    )
    expect(queue.close).toHaveBeenCalled()
  })

  it.each([
    ['no -l', { languages: undefined }],
    ['selective --force', { force: true }],
  ])('enqueues without asking: %s', async (_name, over) => {
    const { queue, ask, openQueue } = setup('n')

    await expect(
      enqueueRelease(
        { ...rerunArgs, ...over },
        { openQueue, isTTY: true, ask },
      ),
    ).resolves.toBe(0)

    expect(ask).not.toHaveBeenCalled()
    expect(queue.getJobCounts).not.toHaveBeenCalled()
    expect(queue.add).toHaveBeenCalledWith('init', expect.anything())
  })
})

describe('enqueueRelease: arguments refused before the queue opens', () => {
  beforeEach(() =>
    jest.spyOn(console, 'error').mockImplementation(() => undefined),
  )
  afterEach(() => jest.restoreAllMocks())

  it.each([
    ['delta without -f', { ...rerunArgs, from: '1970-01-01 00:00:00' }],
    [
      'full without -p',
      { ...rerunArgs, type: 'full', datasheetsFile: 'd.json' },
    ],
    [
      'full without -d',
      { ...rerunArgs, type: 'full', previousReleaseName: 'cv-corpus-26.0' },
    ],
  ])('%s: exit 1, no queue opened', async (_name, args) => {
    const { ask, openQueue } = setup()

    await expect(
      enqueueRelease(args, { openQueue, isTTY: true, ask }),
    ).resolves.toBe(1)

    expect(openQueue).not.toHaveBeenCalled()
  })
})
