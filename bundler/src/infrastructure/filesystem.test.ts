import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { rewriteLines, transformLines } from './filesystem'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lines-'))
})
afterEach(() => {
  jest.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const write = (name: string, text: string) => {
  const p = path.join(dir, name)
  fs.writeFileSync(p, text)
  return p
}

describe('transformLines', () => {
  it('writes each line through the transform and leaves out the nulls', async () => {
    const src = write('in.tsv', 'h\na\nb\nc\n')
    const dst = path.join(dir, 'out.tsv')
    await transformLines(src, dst, (line, i) => (i === 0 ? line : line === 'b' ? null : line.toUpperCase()))
    expect(fs.readFileSync(dst, 'utf-8')).toBe('h\nA\nC\n')
  })

  // A failed write must not leave the source file open: one open file per
  // failed rewrite adds up over a release of hundreds of languages.
  // /proc/self/fd lists open files on Linux only (CI and WSL).
  ;(process.platform === 'linux' ? it : it.skip)('rejects on a write error and closes the source file', async () => {
    const src = write('in.tsv', `h\n${'a\n'.repeat(100_000)}`)
    // The open descriptors of this process that point at the source file (Linux).
    const openOnSrc = () =>
      fs.readdirSync('/proc/self/fd').filter(fd => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`) === src
        } catch {
          return false
        }
      }).length
    // The destination is a directory, so the write fails.
    await expect(transformLines(src, dir, line => line)).rejects.toThrow()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(openOnSrc()).toBe(0)
  })
})

describe('rewriteLines', () => {
  it('replaces the file with the transformed lines', async () => {
    const p = write('clips.tsv', 'h\nx\ny\n')
    await rewriteLines(p, (line, i) => (i === 0 ? line : `${line}!`))
    expect(fs.readFileSync(p, 'utf-8')).toBe('h\nx!\ny!\n')
    expect(fs.existsSync(`${p}.tmp`)).toBe(false)
  })

  it('leaves the file as it was and removes the temporary file when the transform throws', async () => {
    const p = write('clips.tsv', 'h\nx\n')
    await expect(
      rewriteLines(p, (line, i) => {
        if (i === 1) throw new Error('bad row')
        return line
      }),
    ).rejects.toThrow('bad row')
    expect(fs.readFileSync(p, 'utf-8')).toBe('h\nx\n')
    expect(fs.existsSync(`${p}.tmp`)).toBe(false)
  })
})
