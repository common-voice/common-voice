import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

jest.mock('node:child_process', () => ({ spawn: jest.fn() }))

import { spawn } from 'node:child_process'
import { corporaCreatorPipeline } from './corporaCreator'
import { applyVerbosity, logger } from './logger'
import { Verbosity } from '../config'

// A create-corpora process that writes `stderr` and then ends with `code` or `signal`.
const fakeProcess = (code: number | null, signal: string | null, stderr = '') => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: undefined,
  })
  setImmediate(() => {
    if (stderr) child.stderr.write(stderr)
    setImmediate(() => child.emit('close', code, signal))
  })
  return child
}

const run = () => corporaCreatorPipeline('de', '/tmp/release')()

describe.each<Verbosity>(['normal', 'verbose'])('corporaCreatorPipeline (%s)', verbosity => {
  beforeEach(() => applyVerbosity(verbosity))
  afterAll(() => applyVerbosity('normal'))

  it('succeeds when create-corpora exits 0', async () => {
    ;(spawn as jest.Mock).mockReturnValue(fakeProcess(0, null))
    expect((await run())._tag).toBe('Right')
  })

  // A failed split leaves every bucket empty; the language must fail, not ship.
  it('fails the language when create-corpora exits non-zero', async () => {
    ;(spawn as jest.Mock).mockReturnValue(
      fakeProcess(1, null, 'Traceback (most recent call last):\nValueError: empty sentence\n'),
    )
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') expect(result.left.message).toMatch(/exited with code 1/)
  })

  // The Python error is the last line of stderr, however much precedes it.
  it('puts the last stderr line in the failure when stderr is longer than 64 KB', async () => {
    const filler = `${'x'.repeat(99)}\n`.repeat(1000)
    ;(spawn as jest.Mock).mockReturnValue(
      fakeProcess(1, null, `first line\n${filler}${filler}ValueError: the real cause\n`),
    )
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') {
      expect(result.left.message).toMatch(/exited with code 1: ValueError: the real cause$/)
    }
  })

  it('fails the language when create-corpora is killed', async () => {
    ;(spawn as jest.Mock).mockReturnValue(fakeProcess(null, 'SIGKILL'))
    const result = await run()
    expect(result._tag).toBe('Left')
    if (result._tag === 'Left') expect(result.left.message).toMatch(/SIGKILL/)
  })

  // create-corpora reads a TSV and writes TSVs: it gets the variables it runs
  // with, never the bundler's database or cloud credentials.
  it('passes create-corpora its runtime variables and no other', async () => {
    const saved = { ...process.env }
    process.env.DB_PASSWORD = 'secret'
    process.env.GOOGLE_APPLICATION_CREDENTIALS = '/keys/sa.json'
    process.env.PYTHONUNBUFFERED = '1'
    process.env.PATH = '/opt/venv/bin:/usr/bin'
    process.env.HOME = '/home/app'
    process.env.LANG = 'C.UTF-8'
    try {
      ;(spawn as jest.Mock).mockReturnValue(fakeProcess(0, null))
      await run()
      const env = (spawn as jest.Mock).mock.calls.at(-1)[2].env
      expect(env.PATH).toBe('/opt/venv/bin:/usr/bin')
      expect(env.HOME).toBe('/home/app')
      expect(env.LANG).toBe('C.UTF-8')
      expect(env.PYTHONUNBUFFERED).toBe('1')
      expect(env.DB_PASSWORD).toBeUndefined()
      expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key]
      }
      Object.assign(process.env, saved)
    }
  })
})

describe('corporaCreatorPipeline stderr summary (normal)', () => {
  beforeEach(() => applyVerbosity('normal'))
  afterEach(() => jest.restoreAllMocks())

  // Only the last 64 KB of stderr are kept, so its first line is usually cut:
  // the summary names the cut and starts at the first whole line.
  it('starts the logged stderr at its first whole line when stderr was cut', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const filler = `${'x'.repeat(99)}\n`.repeat(1000)
    ;(spawn as jest.Mock).mockReturnValue(
      fakeProcess(1, null, `first line\n${'y'.repeat(50)}\n${filler}ValueError: the real cause\n`),
    )
    await run()
    const first = String(warn.mock.calls[0][1])
    expect(first).toBe(`[de] (cut) ${'x'.repeat(99)}`)
  })

  it('logs the first stderr line as it is when stderr was not cut', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    ;(spawn as jest.Mock).mockReturnValue(
      fakeProcess(1, null, 'Traceback (most recent call last):\nValueError: empty sentence\n'),
    )
    await run()
    expect(String(warn.mock.calls[0][1])).toBe('[de] Traceback (most recent call last):')
  })
})
