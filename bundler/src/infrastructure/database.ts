import * as mysql from 'mysql2'
import { taskEither as TE } from 'fp-ts'
import { getDbConfig } from '../config'

const DB_CONFIG: mysql.ConnectionOptions = getDbConfig()

/**
 * Runs one query and resolves with what mysql2 returns: for a SELECT its rows
 * (an array, empty when no row matches); for an INSERT or UPDATE the result
 * header, which the caller casts.
 */
export const query = <Row>(
  query: string,
  params: Array<any>,
): TE.TaskEither<Error, Row[]> => {
  return TE.tryCatch(
    () =>
      new Promise((resolve, reject) => {
        const conn = mysql.createConnection(DB_CONFIG)

        conn.query(query, params, function (err, results) {
          if (err) reject(err)
          resolve(results as Row[])
        })

        conn.end()
      }),
    err => {
      return err instanceof Error
        ? err
        : new Error(`Error running query:  ${query}`)
    },
  )
}
/**
 * Create a query that returns the results as they come in a stream.
 * Really useful for large queries.
 *
 * @remarks
 * We have to pass the connection so the caller can close the
 * connection once the processing is done.
 */
export const streamingQuery = (query: string, params: Array<any>) => {
  const conn = mysql.createConnection(DB_CONFIG)

  return {
    conn: conn,
    stream: conn.query(query, params).stream({ highWaterMark: 10 }),
  }
}
