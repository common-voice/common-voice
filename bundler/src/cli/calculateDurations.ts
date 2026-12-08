/* eslint-disable @typescript-eslint/no-explicit-any */
import { program } from 'commander'
import { pipe } from 'fp-ts/function'
import * as TE from 'fp-ts/TaskEither'
import * as T from 'fp-ts/Task'
import { query } from '../infrastructure/database'
import { Readable } from 'node:stream'
import {
  getMetadataFromFile,
  streamDownloadFileFromBucket,
} from '../infrastructure/storage'
import { getClipsBucketName, MIN_AUDIO_SIZE_BYTES } from '../config'
import { logger } from '../infrastructure/logger'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mp3Duration = require('mp3-duration')

type Clip = { id: number; path: string; duration: number }
const BATCH_SIZE = 100
// Paged by id: a clip that keeps duration 0 (damaged, failed) is not read again.
const findClipsWithoutDurationQuery = `
  SELECT id, path, duration FROM clips WHERE duration = 0 AND id > ? ORDER BY id LIMIT ?
`
const findClipsWithoutDuration = (afterId: number, limit: number) =>
  query<Clip>(findClipsWithoutDurationQuery, [afterId, limit])

const findTotalClipsWithoutDurationQuery = `
  SELECT COUNT(*) as num_of_clips FROM clips WHERE duration = 0
`

const findTotalClipsCountWithoutDuration = pipe(
  query<{ num_of_clips: number }>(findTotalClipsWithoutDurationQuery, []),
  TE.map(arr => arr.shift()?.num_of_clips || 0),
)

const updateClipDurationQuery = `
  UPDATE clips SET duration = ? WHERE id = ?
`

/** The number of rows the UPDATE matched: 1, or 0 when the clip is gone. */
const updateClipDuration = (id: number, duration: number) =>
  pipe(
    query(updateClipDurationQuery, [duration, id]),
    TE.map(res => (res as unknown as { affectedRows: number }).affectedRows),
  )

const nextClips = async (afterId: number, count: number) =>
  pipe(
    findClipsWithoutDuration(afterId, count),
    TE.match(
      err => {
        logger.error('DURATIONS', String(err))
        return [] as Clip[]
      },
      res => res,
    ),
  )()

const calculateDurations = async (options: any) => {
  const requested = parseInt(options.total, 10)
  const MAX = Number.isNaN(requested) ? 1000 : Math.max(0, requested)
  const total = await pipe(
    findTotalClipsCountWithoutDuration,
    TE.getOrElse(() => T.of(0)),
  )()
  const damagedClips: string[] = []
  logger.info(
    'DURATIONS',
    `${total} clips without duration found. Processing up to ${MAX}`,
  )

  let progress = 0
  let lastId = 0
  let batch = await nextClips(lastId, Math.min(BATCH_SIZE, MAX))

  while (batch.length > 0) {
    lastId = batch[batch.length - 1].id
    await Promise.all(
      batch.map(async audio => {
        logger.debug('DURATIONS', `Processing ${audio.path}`)
        let durationMs = 0
        try {
          const fileSize = await pipe(
            getMetadataFromFile(getClipsBucketName())(audio.path),
            TE.map(metadata => Number(metadata.size)),
            TE.getOrElse(() => T.of(0)),
          )()

          // The server serves a clip from MIN_AUDIO_SIZE_BYTES up.
          if (fileSize < MIN_AUDIO_SIZE_BYTES) {
            damagedClips.push(audio.path)
          } else {
            const stream = streamDownloadFileFromBucket(getClipsBucketName())(
              audio.path,
            )
            const buffer = await gatherBuffer(stream)
            durationMs = (await mp3Duration(buffer)) * 1000
            const updated = await updateClipDuration(audio.id, durationMs)()
            if (updated._tag === 'Left' || updated.right !== 1) {
              logger.warn(
                'DURATIONS',
                `Duration of ${audio.path} not stored: ${updated._tag === 'Left' ? String(updated.left) : 'no row matched'}`,
              )
            }
          }
        } catch (err) {
          damagedClips.push(audio.path)
          logger.warn('DURATIONS', `Failed ${audio.path}: ${String(err)}`)
        }

        return {
          ...audio,
          durationMs,
        }
      }),
    )
    progress += batch.length
    logger.info('DURATIONS', `Progress: ${progress}/${Math.min(MAX, total)}`)
    if (progress >= MAX) break
    batch = await nextClips(lastId, Math.min(BATCH_SIZE, MAX - progress))

    await sleep(1000)
  }
  logger.info('DURATIONS', `Damaged clips (${damagedClips.length}):\n${damagedClips.join('\n')}`)
}

function gatherBuffer(stream: Readable): Promise<Buffer> {
  return new Promise((res, rej) => {
    const chunks: any = []
    stream.on('data', data => chunks.push(data))
    stream.on('close', () => {
      res(Buffer.concat(chunks))
    })
    stream.on('error', err => rej(err))
  })
}

const sleep = (ms: number) => {
  return new Promise(resolve => setTimeout(resolve, ms))
}

program
  .name('calculateDurations.js')
  .option(
    '-t, --total <number>',
    'the total number of clips that should be processed (default 1000)',
  )
  .description('calculate duration for clips')
  .action(calculateDurations)

program.parse()
