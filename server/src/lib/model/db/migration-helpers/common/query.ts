/**
 * Runs one SQL statement and resolves with mysql2's result: the rows of a
 * SELECT, or the result header of a write. mysql2 does not type it, hence any.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Query = (sql: string, params?: unknown[]) => Promise<any>
