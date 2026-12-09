// Lists of rows or ids, one statement's worth each.

// The most ids one query gets in a list. MySQL looks a list up by primary key
// only while it fits range_optimizer_max_mem_size (8 MB by default; about
// 10,000 ids is past it). Past it, an update scans and locks every row.
export const CHUNK = 1000

/** Splits items into lists of at most 1,000. */
export const chunks = <T>(items: readonly T[]): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += CHUNK)
    out.push(items.slice(i, i + CHUNK))
  return out
}

/**
 * Splits ids into lists of at most 1,000, without repeats, in ascending order:
 * numbers by value, strings as stored (sentence ids are hex hashes, so this is
 * their index's order too). One statement locks an IN list's rows in index
 * order whatever the list's order; across the lists of one call, this order
 * makes two transactions lock the rows they share in the same order, so that
 * one waits for the other instead of deadlocking.
 */
export const idLists = <T extends number | string>(ids: readonly T[]): T[][] =>
  chunks([...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
