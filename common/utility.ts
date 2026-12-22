export function pick<T, K extends keyof T>(obj: T, keys: K[]) {
  return keys.reduce((acc, val) => {
    return (acc[val] = obj[val]), acc
  }, {} as Pick<T, K>)
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1']

/**
 * Where to send a visitor after sign-in: `target` as an absolute URL when it
 * resolves to `origin`, a path on this site included; null for anything else,
 * so a link cannot send people to another site or run a javascript: URL.
 * On a local machine any local port is kept too, because the Spontaneous
 * Speech dev server sends its sign-ins from its own port.
 */
export function sameOriginRedirect(
  target: unknown,
  origin: string
): string | null {
  if (typeof target !== 'string' || target === '') {
    return null
  }
  try {
    // Resolved the way the browser resolves it, so "//host", "/\host" and
    // stripped tabs land on their real origin before it is compared.
    const url = new URL(target, origin)
    if (url.origin === origin) {
      return url.href
    }
    const isLocal = (u: URL) =>
      LOCAL_HOSTS.includes(u.hostname) &&
      (u.protocol === 'http:' || u.protocol === 'https:')
    return isLocal(new URL(origin)) && isLocal(url) ? url.href : null
  } catch {
    return null
  }
}
