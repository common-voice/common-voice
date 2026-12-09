import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

jest.mock('node:child_process', () => ({ spawn: jest.fn() }))

import { spawn } from 'node:child_process'
import { corporaCreatorPipeline } from './corporaCreator'
import { applyVerbosity, logger } from './logger'
import { Verbosity } from '../config'

// A create-corpora process that writes `stderr`, then ends with `code` or `signal`.
const fakeProcess = (code: number | null, signal: string | null, stderr: string | Buffer[] = '') => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: undefined,
  })
  const chunks = typeof stderr === 'string' ? (stderr ? [stderr] : []) : stderr
  const writeNext = (i: number) => {
    if (i === chunks.length) return setImmediate(() => child.emit('close', code, signal))
    child.stderr.write(chunks[i])
    setImmediate(() => writeNext(i + 1))
  }
  setImmediate(() => writeNext(0))
  return child
}

const run = () => corporaCreatorPipeline('de', '/tmp/release')()

describe.each<Verbosity>(['normal', 'verbose'])('corporaCreatorPipeline (%s)', verbosity => {
  beforeEach(() => {
    applyVerbosity(verbosity)
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      jest.spyOn(logger, level).mockImplementation(() => undefined)
    }
  })
  afterEach(() => jest.restoreAllMocks())
  afterAll(() => applyVerbosity('normal'))

  it('succeeds when create-corpora exits 0', async () => {
    ;(spawn as jest.Mock).mockReturnValue(fakeProcess(0, null))
    expect((await run())._tag).toBe('Right')
  })

  // A failed split leaves every bucket empty: the language fails, it does not ship.
  it('fails with the last stderr line when create-corpora exits non-zero', async () => {
    ;(spawn as jest.Mock).mockReturnValue(
      fakeProcess(1, null, 'Traceback (most recent call last):\nValueError: empty sentence\n'),
    )
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') {
      expect(result.left.message).toBe('create-corpora exited with code 1: ValueError: empty sentence')
    }
  })

  // The Python error is at the end of stderr, however much comes before it.
  it('keeps the last stderr line when stderr is longer than 64 KB', async () => {
    const filler = `${'x'.repeat(99)}\n`.repeat(1000)
    ;(spawn as jest.Mock).mockReturnValue(
      fakeProcess(1, null, `first line\n${filler}ValueError: the real cause\n`),
    )
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') {
      expect(result.left.message).toBe('create-corpora exited with code 1: ValueError: the real cause')
    }
  })

  // Past 64 KB the kept text starts inside a line; that fragment is not a line of its own.
  it('drops the cut start of the kept stderr rather than report it as the last line', async () => {
    ;(spawn as jest.Mock).mockReturnValue(fakeProcess(1, null, `ValueError: early\n${'y'.repeat(70_000)}\n`))
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') {
      expect(result.left.message).toBe('create-corpora exited with code 1')
    }
  })

  // Progress output ends its lines with '\r': the cut fragment ends at the first one.
  it('keeps the last stderr line after more than 64 KB of carriage-return progress', async () => {
    ;(spawn as jest.Mock).mockReturnValue(
      fakeProcess(1, null, `${'progress\r'.repeat(10_000)}ValueError: the real cause\n`),
    )
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') {
      expect(result.left.message).toBe('create-corpora exited with code 1: ValueError: the real cause')
    }
  })

  it('keeps a character whole when stderr splits it across two chunks', async () => {
    const line = Buffer.from('ValueError: caf\u00e9\n')
    const cut = line.indexOf(0xa9) // the second byte of the two-byte e-acute
    ;(spawn as jest.Mock).mockReturnValue(fakeProcess(1, null, [line.subarray(0, cut), line.subarray(cut)]))
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') {
      expect(result.left.message).toBe('create-corpora exited with code 1: ValueError: caf\u00e9')
    }
  })

  it('fails when create-corpora is killed by a signal', async () => {
    ;(spawn as jest.Mock).mockReturnValue(fakeProcess(null, 'SIGKILL'))
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') {
      expect(result.left.message).toBe('create-corpora exited with code null signal SIGKILL')
    }
  })
})
