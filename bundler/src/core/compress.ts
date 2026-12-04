import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform, TransformCallback } from 'node:stream'

import * as tar from 'tar'

import { io as IO, readerTaskEither as RTE, taskEither as TE } from 'fp-ts'
import { pipe } from 'fp-ts/lib/function'

import { streamUploadToBucket } from '../infrastructure/storage'
import { getDatasetBundlerBucketName, STREAM_COMPRESS_CLIP_THRESHOLD, isAllowedInRelease } from '../config'
import { AppEnv, ReleaseType } from '../types'
import { logger } from '../infrastructure/logger'

// -- Disk-space-based streaming decision --------------------------------------

/**
 * Require this much free space beyond the measured data size.
 * Covers filesystem overhead, concurrent locale work, and safety margin.
 */
const DISK_SLACK_BYTES = 10 * 1024 * 1024 * 1024 // 10 GB

/**
 * Measures the actual size of a directory tree in bytes using `du -sb`.
 * Returns 0 on any failure (missing dir, timeout, etc.).
 */
const getDirSizeBytes = (dirPath: string): number => {
  try {
    const output = execFileSync('du', ['-sb', dirPath], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
    })
    return parseInt(output.split('\t')[0], 10) || 0
  } catch {
    return 0
  }
}

/**
 * Decides whether to stream the tarball directly to GCS or write it locally.
 *
 * The tarball is approximately the same size as the locale data already on
 * disk (MP3 doesn't compress with gzip). Instead of estimating from clip
 * count (unreliable -- clip durations vary across locales), we measure the
 * actual data and compare against free disk space.
 *
 * Decision order:
 *  1. Clip count >= STREAM_COMPRESS_CLIP_THRESHOLD -> always stream (hard ceiling)
 *  2. Measure locale data on disk via `du -sb`
 *  3. Check free disk space >= measured data + 10 GB slack
 *  4. On any failure (du/statfs) -> stream to be safe
 */
export const shouldStreamToGCS = (
  clipCount: number,
  releaseDirPath: string,
  locale: string,
): boolean => {
  // Hard ceiling: always stream very large locales (skip the du measurement)
  if (clipCount >= STREAM_COMPRESS_CLIP_THRESHOLD) return true

  try {
    const localeDir = path.join(releaseDirPath, locale)
    const dataSizeBytes = getDirSizeBytes(localeDir)

    if (dataSizeBytes === 0) {
      // Directory missing or empty -- can't measure, stream to be safe
      logger.warn('COMPRESS', `[${locale}] Could not measure data size, falling back to streaming`)
      return true
    }

    const stats = fs.statfsSync(releaseDirPath)
    const freeBytes = stats.bavail * stats.bsize
    const needed = dataSizeBytes + DISK_SLACK_BYTES

    const dataSizeGB = (dataSizeBytes / 1_073_741_824).toFixed(1)
    const freeGB = (freeBytes / 1_073_741_824).toFixed(1)

    if (freeBytes < needed) {
      logger.info(
        'COMPRESS',
        `[${locale}] Disk check: ${freeGB} GB free, ` +
          `need ${(needed / 1_073_741_824).toFixed(1)} GB ` +
          `(${dataSizeGB} GB data + ` +
          `${(DISK_SLACK_BYTES / 1_073_741_824).toFixed(0)} GB slack) -> stream to GCS`,
      )
      return true
    }

    logger.info(
      'COMPRESS',
      `[${locale}] Disk check: ${freeGB} GB free, ` +
        `${dataSizeGB} GB data -> local file`,
    )
    return false
  } catch {
    logger.warn('COMPRESS', `[${locale}] Disk check failed, falling back to streaming`)
    return true
  }
}

export const sanitizeLicenseName = (license: string): string => {
  // Replace spaces and special characters with underscores for safe filenames
  return license.replace(/[\s/\\:*?"<>|]/g, '_')
}

export const generateTarFilename = (
  locale: string,
  releaseName: string,
  license?: string,
): string => {
  if (license) {
    const sanitizedLicense = sanitizeLicenseName(license)
    return `${releaseName}-${locale}-${sanitizedLicense}.tar.gz`
  }
  return `${releaseName}-${locale}.tar.gz`
}

// -- Compression result -------------------------------------------------------

export type CompressResult = {
  tarballFilepath: string // local path (empty string when streamed to GCS)
  uploadPath: string // GCS path
  size: number // bytes
  checksum: string // SHA-256 hex
  streamed: boolean // true = already uploaded to GCS, no local file
}

/**
 * Creates a CompressResult for a tarball that exists on local disk.
 * Size and checksum will be computed from the file by statsPipeline.
 */
export const compressResultFromLocalTar = (
  tarballFilepath: string,
): CompressResult => ({
  tarballFilepath,
  uploadPath: '',
  size: 0,
  checksum: '',
  streamed: false,
})

// -- Gzip level ---------------------------------------------------------------

/**
 * Decides gzip compression level based on clip count, not release type.
 *
 * MP3 audio is already compressed -- higher gzip levels waste CPU for <1% gain:
 *   Level 1: ~15 min for en (2.5M clips), archive ~96.4% of raw
 *   Level 6: ~53 min for en,              archive ~95.8% of raw  (3.5x slower)
 *
 * Small archives (< 10k clips) are fine at level 6 -- the text metadata
 * dominates and compresses well, and the absolute time is negligible.
 * Large archives are dominated by MP3 bytes, so level 1 is the right tradeoff.
 */
const CLIP_COUNT_COMPRESSION_THRESHOLD = 10_000

export const decideCompressionLevel = (clipCount: number): number =>
  clipCount >= CLIP_COUNT_COMPRESSION_THRESHOLD ? 1 : 6

// -- Metrics transform --------------------------------------------------------

/**
 * Pass-through Transform that counts bytes and computes a SHA-256 hash
 * inline as data flows through. Zero-copy -- chunks are forwarded unchanged.
 */
class MetricsTransform extends Transform {
  size = 0
  private readonly hash = crypto.createHash('sha256')

  _transform(chunk: Buffer, _encoding: BufferEncoding, cb: TransformCallback) {
    this.size += chunk.length
    this.hash.update(chunk)
    cb(null, chunk)
  }

  get checksum(): string {
    return this.hash.digest('hex')
  }
}

// -- Paths to include ---------------------------------------------------------

export const pathsFilter =
  (releaseType: ReleaseType) =>
  (filepath: string): boolean => {
    const filename = path.basename(filepath)
    const isDelta = releaseType === 'delta'
    return isAllowedInRelease(filename, isDelta)
  }

const getPathsToAddToTarball =
  (
    locale: string,
    releaseDirPath: string,
    releaseType: ReleaseType,
  ): IO.IO<string[]> =>
  () => {
    const dir = path.join(releaseDirPath, locale)
    let paths: string[] = []
    try {
      paths = fs.readdirSync(dir, {
        encoding: 'utf-8',
        recursive: false,
      })
    } catch (err) {
      logger.warn('COMPRESS', `Directory for tarball does not exist or is empty: ${dir}`)
      return []
    }
    // Paths are relative to releaseDirPath (used as tar cwd).
    // The tar prefix option prepends releaseName, so the archive entry
    // becomes: releaseName/locale/file --flat regardless of whether the
    // working directory includes a license subdirectory like CC1/.
    const filterFilesForRelease = pathsFilter(releaseType)
    return paths
      .filter(filterFilesForRelease)
      .map((pathS: string) => path.join(locale, pathS))
  }

/**
 * Streams a .tar.gz of `paths` (relative to `cwd`) as a Node.js Readable.
 *
 * tar 8 returns a web ReadableStream, so it is wrapped with Readable.fromWeb();
 * its errors arrive as ordinary 'error' events. `strict` makes a path that
 * cannot be added (e.g. ENOENT) fail the stream, as tar 7 did: without it,
 * tar 8 only warns and leaves the file out of the archive.
 */
export const createTarStream = (
  paths: string[],
  cwd: string,
  prefix: string,
  gzip: true | { level: number },
): Readable => Readable.fromWeb(tar.create({ gzip, cwd, prefix, strict: true }, paths))

// -- Local compress (small/medium locales) ------------------------------------

const compressToLocalFile = async (
  outFilepath: string,
  pathsToCompress: string[],
  cwd: string,
  prefix: string,
  gzipLevel: number,
): Promise<{ size: number; checksum: string }> => {
  const metrics = new MetricsTransform()
  const readStream = createTarStream(pathsToCompress, cwd, prefix, { level: gzipLevel })
  await pipeline(readStream, metrics, fs.createWriteStream(outFilepath))
  return { size: metrics.size, checksum: metrics.checksum }
}

// -- GCS streaming compress (large locales) -----------------------------------

const uploadToDatasetBucket = streamUploadToBucket(getDatasetBundlerBucketName())

/**
 * Compresses paths into a .tar.gz and streams it directly to GCS.
 * The tarball never lands on local disk. MetricsTransform computes
 * size and SHA-256 checksum inline as data flows through.
 */
const compressAndStreamToGCS = async (
  locale: string,
  gcsPath: string,
  pathsToCompress: string[],
  cwd: string,
  prefix: string,
  gzipLevel: number,
): Promise<{ size: number; checksum: string }> => {
  const metrics = new MetricsTransform()
  const readStream = createTarStream(pathsToCompress, cwd, prefix, { level: gzipLevel })

  // Pipe through metrics, then upload the resulting Readable to GCS.
  // Forward tar errors to metrics so streamUpload's source-error handler
  // can reject the upload promise (pipe() alone doesn't propagate errors).
  const metricsReadable = readStream.pipe(metrics)
  readStream.on('error', (err) => metricsReadable.destroy(err as Error))

  logger.info('COMPRESS', `[${locale}] Streaming tarball to GCS: ${gcsPath}`)
  const uploadResult = await uploadToDatasetBucket(gcsPath)(metricsReadable)()
  if (uploadResult._tag === 'Left') {
    throw uploadResult.left
  }
  return { size: metrics.size, checksum: metrics.checksum }
}

// -- Unified pipeline ---------------------------------------------------------

export const compressPipeline = (
  locale: string,
  releaseName: string,
  releaseDirPath: string,
  releaseTarballDir: string,
  releaseType: ReleaseType,
  license?: string,
  clipCount?: number,
  gcsDir?: string,
): TE.TaskEither<Error, CompressResult> => {
  const effectiveClipCount = clipCount ?? 0
  const gzipLevel = decideCompressionLevel(effectiveClipCount)
  const useStreaming = shouldStreamToGCS(effectiveClipCount, releaseDirPath, locale)

  const tarballFilename = generateTarFilename(locale, releaseName, license)
  const gcsUploadPath = `${gcsDir ?? releaseName}/${tarballFilename}`

  logger.info(
    'COMPRESS',
    `[${locale}] Start compress (gzip level ${gzipLevel}, ~${effectiveClipCount.toLocaleString()} clips, ${useStreaming ? 'stream-to-GCS' : 'local file'})`,
  )

  return pipe(
    TE.Do,
    TE.let(
      'paths',
      getPathsToAddToTarball(locale, releaseDirPath, releaseType),
    ),
    TE.chainFirst(({ paths }) => {
      if (!paths || paths.length === 0) {
        return TE.left(
          new Error(
            `No files found to compress for locale ${locale}, skipping tarball creation.`,
          ),
        )
      }
      return TE.right(undefined)
    }),
    TE.chain(({ paths }) =>
      TE.tryCatch(
        async (): Promise<CompressResult> => {
          if (useStreaming) {
            const { size, checksum } = await compressAndStreamToGCS(
              locale,
              gcsUploadPath,
              paths,
              releaseDirPath,
              releaseName,
              gzipLevel,
            )
            const sizeGB = (size / 1_073_741_824).toFixed(1)
            logger.info(
              'COMPRESS',
              `[${locale}] Stream-to-GCS done: ${sizeGB} GB, sha256=${checksum.slice(0, 16)}...`,
            )
            return {
              tarballFilepath: '',
              uploadPath: gcsUploadPath,
              size,
              checksum,
              streamed: true,
            }
          } else {
            const localPath = path.join(releaseTarballDir, tarballFilename)
            fs.mkdirSync(releaseTarballDir, { recursive: true })
            const { size, checksum } = await compressToLocalFile(
              localPath,
              paths,
              releaseDirPath,
              releaseName,
              gzipLevel,
            )
            const sizeMB = (size / 1_048_576).toFixed(0)
            logger.info(
              'COMPRESS',
              `[${locale}] Local compress done: ${sizeMB} MB, sha256=${checksum.slice(0, 16)}...`,
            )
            return {
              tarballFilepath: localPath,
              uploadPath: gcsUploadPath,
              size,
              checksum,
              streamed: false,
            }
          }
        },
        reason => {
          const errMsg = String(reason)
          logger.info(
            'COMPRESS',
            `[${locale}] FAILED: ${useStreaming ? 'stream-to-GCS' : 'local'}: ${errMsg}`,
          )
          return Error(errMsg)
        },
      ),
    ),
  )
}

export const runCompress = (): RTE.ReaderTaskEither<AppEnv, Error, CompressResult> =>
  pipe(
    RTE.ask<AppEnv>(),
    RTE.chainTaskEitherK(
      ({
        locale,
        releaseName,
        releaseDirPath,
        releaseTarballsDirPath,
        type,
        license,
        expectedClipCount,
      }) =>
        compressPipeline(
          locale,
          releaseName,
          releaseDirPath,
          releaseTarballsDirPath,
          type,
          license,
          expectedClipCount,
        ),
    ),
  )
