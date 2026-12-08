// Manual Jest mock for infrastructure/redis.
// Usage: jest.mock('../infrastructure/redis')
//
// All methods are jest.fn() stubs with sensible defaults.
// Tests can override per-method: mockRedis.rpush.mockResolvedValueOnce(...)

const stubs = {
  rpush:   jest.fn(async () => 1),
  expire:  jest.fn(async () => 1),
  incr:    jest.fn(async () => 1),
  incrby:  jest.fn(async () => 1),
  get:     jest.fn(async () => null as string | null),
  set:     jest.fn(async () => 'OK'),
  exists:  jest.fn(async () => 1),
  lrange:  jest.fn(async () => [] as string[]),
  sadd:    jest.fn(async () => 1),
  srem:    jest.fn(async () => 1),
  sismember: jest.fn(async () => 0),
  smembers:  jest.fn(async () => [] as string[]),
  del:     jest.fn(async () => 1),
  hsetnx:  jest.fn(async () => 1),
  hget:    jest.fn(async () => null as string | null),
  hset:    jest.fn(async () => 1),
  hdel:    jest.fn(async () => 1),
  hkeys:   jest.fn(async () => [] as string[]),
  hlen:    jest.fn(async () => 1),
  hgetall: jest.fn(async () => ({}) as Record<string, string>),
  hvals:   jest.fn(async () => [] as string[]),
  decr:    jest.fn(async () => 1),
}

type Command = keyof typeof stubs

/**
 * MULTI: queues the commands and, on exec, runs each through the stub of the
 * same name, so a test sees them as plain calls. `queued` lists what one
 * MULTI held, in order.
 */
const makeMulti = () => {
  const queued: [Command, unknown[]][] = []
  const chain = {
    queued,
    exec: async (): Promise<[null, unknown][]> => {
      const replies: [null, unknown][] = []
      for (const [command, args] of queued) {
        const stub = stubs[command] as unknown as (...a: unknown[]) => Promise<unknown>
        replies.push([null, await stub(...args)])
      }
      return replies
    },
  } as Record<string, unknown> & { queued: typeof queued }
  for (const command of Object.keys(stubs) as Command[]) {
    chain[command] = (...args: unknown[]) => {
      queued.push([command, args])
      return chain
    }
  }
  return chain
}

export const redisClient = {
  ...stubs,
  multi: jest.fn(makeMulti),
}
