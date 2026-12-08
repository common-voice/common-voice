// CLIP_DOWNLOAD_CONCURRENCY is read from the environment when the module loads.
const concurrencyFor = (value: string | undefined): number => {
  const saved = process.env.CLIP_DOWNLOAD_CONCURRENCY
  if (value === undefined) delete process.env.CLIP_DOWNLOAD_CONCURRENCY
  else process.env.CLIP_DOWNLOAD_CONCURRENCY = value
  let result = NaN
  try {
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      result = require('./constants').CLIP_DOWNLOAD_CONCURRENCY
    })
  } finally {
    if (saved === undefined) delete process.env.CLIP_DOWNLOAD_CONCURRENCY
    else process.env.CLIP_DOWNLOAD_CONCURRENCY = saved
  }
  return result
}

describe('CLIP_DOWNLOAD_CONCURRENCY', () => {
  it('is 64 when the variable is unset or not a number', () => {
    expect(concurrencyFor(undefined)).toBe(64)
    expect(concurrencyFor('many')).toBe(64)
  })

  it('takes a set value, at least 1 and at most 128', () => {
    expect(concurrencyFor('8')).toBe(8)
    expect(concurrencyFor('0')).toBe(1)
    expect(concurrencyFor('500')).toBe(128)
  })
})
