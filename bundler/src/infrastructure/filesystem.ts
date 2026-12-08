import * as crypto from 'node:crypto'
import { once } from 'node:events'
import * as fs from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'

import { io as IO, taskEither as TE, array as Arr } from 'fp-ts'
import { flow, pipe } from 'fp-ts/lib/function'
import * as path from 'node:path'
import { getVerbosity, logger } from './logger'

const trimSpaces = (str: string) => str.trim()
const splitOnSpace = (str: string) => str.split(' ')
const isNotEmptyString = (str: string) => str !== ''

export type LineCounts = Record<string, number>

/**
 * Creates a directory at the specified path if it does not already exist.
 *
 * @param dirPath - The path of the directory to create.
 * @returns A function that creates the directory.
 */
export const prepareDir =
  (dirPath: string): IO.IO<void> =>
  () => {
    logger.debug('FS', `Creating ${dirPath}`)
    fs.mkdirSync(dirPath, { recursive: true })
  }

/**
 * Counts the number of lines in the given filepaths.
 *
 * @remarks
 * The `wc -l` command prints a `total` value when you give it more than
 * one filepath. Since we're not interested in the `total` value, it's omitted
 * from the final result.
 *
 * @param filepaths - An array of filepaths to count lines from.
 * @returns A promise that resolves to a record of file names and their corresponding line counts.
 */
const countLinesPromise = (filepaths: string[]) =>
  new Promise<LineCounts>((resolve, reject) => {
    // Filter to only existing files to avoid wc errors
    const existingFilepaths = filepaths.filter(fp => {
      try {
        fs.accessSync(fp)
        return true
      } catch {
        return false
      }
    })

    if (existingFilepaths.length === 0) {
      resolve({})
      return
    }

    const cc = spawn('wc', ['-l', ...existingFilepaths])

    const buffers: Buffer[] = []

    cc.stdout.on('data', data => buffers.push(data))
    cc.stderr.on('data', data => {
      const msg = String(data).trimEnd()
      // In quiet mode, only log wc errors as debug to reduce noise
      if (getVerbosity() === 'quiet') {
        logger.debug('WC', msg)
      } else {
        logger.warn('WC', msg)
      }
    })

    cc.on('close', () => {
      const result = pipe(
        Buffer.concat(buffers).toString('utf-8').split('\n'),
        Arr.filter(isNotEmptyString),
        Arr.map(flow(trimSpaces, splitOnSpace)),
        Arr.reduce({}, (acc: LineCounts, [count, filepath]) => {
          return filepath === 'total'
            ? acc
            : { ...acc, ...{ [path.basename(filepath)]: Number(count) } }
        }),
      )

      resolve(result)
    })
    cc.on('error', reason => reject(reason))
  })

export type ConcatFilesOptions = {
  skipFirstLine: boolean
}

const concatFilesPromise = (
  inFilepath: string,
  outFilepath: string,
  options: { skipFirstLine: boolean } = { skipFirstLine: false },
) =>
  new Promise<void>((resolve, reject) => {
    const args = ['-n', options.skipFirstLine ? '+2' : '+1', inFilepath]
    const cc = spawn('tail', args)

    const writeStream = fs.createWriteStream(outFilepath, { flags: 'a' })

    cc.stdout.pipe(writeStream)
    cc.stderr.on('data', data => {
      const msg = String(data).trimEnd()
      if (getVerbosity() === 'quiet') {
        logger.debug('TAIL', msg)
      } else {
        logger.warn('TAIL', msg)
      }
    })

    let exitCode: number | null = null
    let writeFinished = false
    let settled = false

    const trySettle = () => {
      if (settled || exitCode === null || !writeFinished) return
      settled = true
      if (exitCode !== 0) {
        reject(new Error(`tail exited with code ${exitCode} for ${inFilepath}`))
      } else {
        resolve()
      }
    }

    cc.on('close', code => {
      exitCode = code
      trySettle()
    })

    writeStream.on('finish', () => {
      writeFinished = true
      trySettle()
    })

    writeStream.on('error', reason => {
      if (!settled) { settled = true; reject(reason) }
    })
    cc.on('error', reason => {
      if (!settled) { settled = true; reject(reason) }
    })
  })

export const calculateChecksum = (
  filepath: string,
): TE.TaskEither<Error, string> => {
  return TE.tryCatch(
    () =>
      new Promise(resolve => {
        const data = fs.createReadStream(filepath)
        const hash = crypto.createHash('sha256')

        data
          .on('data', chunk => hash.update(chunk))
          .on('close', () => resolve(hash.digest('hex')))
      }),
    reason => Error(String(reason)),
  )
}

export const getFileSize =
  (filepath: string): IO.IO<number> =>
  () => {
    const filestats = fs.statSync(filepath)
    return filestats.size
  }

export const countLines = (filepaths: string[]) =>
  TE.tryCatch(
    () => countLinesPromise(filepaths),
    reason => Error(String(reason)),
  )

export const concatFiles = (
  inFilepath: string,
  outFilepath: string,
  options?: ConcatFilesOptions,
) =>
  TE.tryCatch(
    () => concatFilesPromise(inFilepath, outFilepath, options),
    reason => Error(String(reason)),
  )

export const rmFilepath =
  (filepath: string): IO.IO<void> =>
  () =>
    fs.rmSync(filepath)

/** Writes a chunk, waiting for the stream to drain when its buffer is full. */
export const writeChunk = async (
  ws: fs.WriteStream,
  chunk: string,
): Promise<void> => {
  if (!ws.write(chunk) && !ws.destroyed) await once(ws, 'drain')
}

/**
 * Writes the lines of `src` to `dst`, each through `transform`, which returns
 * the line to write or null to leave it out (`index` counts from 0, the header
 * included). Back-pressure and errors are handled in one place: a read or write
 * error rejects, and both files are closed whether the copy ends or fails.
 */
export const transformLines = async (
  src: string,
  dst: string,
  transform: (line: string, index: number) => string | null,
): Promise<void> => {
  const input = fs.createReadStream(src, { encoding: 'utf-8' })
  const rl = createInterface({ input, crlfDelay: Infinity })
  async function* lines() {
    let index = 0
    for await (const line of rl) {
      const out = transform(line, index++)
      if (out !== null) yield out + '\n'
    }
  }
  try {
    await pipeline(lines, fs.createWriteStream(dst, { encoding: 'utf-8' }))
  } finally {
    rl.close()
    input.destroy()
  }
}

/**
 * Rewrites a file in place through `transform` (see transformLines): the lines
 * go to a temporary file that is renamed over the source once complete. On an
 * error the source is left as it was and the temporary file is removed.
 */
export const rewriteLines = async (
  filePath: string,
  transform: (line: string, index: number) => string | null,
): Promise<void> => {
  const tmpPath = filePath + '.tmp'
  try {
    await transformLines(filePath, tmpPath, transform)
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true })
    throw err
  }
  await fs.promises.rename(tmpPath, filePath)
}
