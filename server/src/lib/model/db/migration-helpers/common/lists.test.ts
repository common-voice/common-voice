import { idLists } from './lists'

describe('idLists', () => {
  it('sorts numbers by value, not as text, and drops repeats', () => {
    expect(idLists([10, 9, 100, 9])).toEqual([[9, 10, 100]])
  })

  it('sorts strings as stored, in lists of 1000 at most', () => {
    const ids = Array.from({ length: 1500 }, (_, i) =>
      (1499 - i).toString(16).padStart(4, '0')
    )
    const lists = idLists(ids)
    expect(lists.map(list => list.length)).toEqual([1000, 500])
    expect(lists.flat()).toEqual([...ids].sort())
  })

  it('gives no list for no id, one list for 1000, two for 1001', () => {
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
    expect(idLists([])).toEqual([])
    expect(idLists(upTo(1000)).map(list => list.length)).toEqual([1000])
    expect(idLists(upTo(1001)).map(list => list.length)).toEqual([1000, 1])
  })

  it('drops an id repeated across what would be two lists', () => {
    const ids = [...Array.from({ length: 1000 }, (_, i) => i + 1), 1]
    expect(idLists(ids).map(list => list.length)).toEqual([1000])
  })
})
