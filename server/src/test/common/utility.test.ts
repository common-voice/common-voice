import { sameOriginRedirect } from 'common'

const ORIGIN = 'https://commonvoice.mozilla.org'

describe('sameOriginRedirect', () => {
  it.each([
    ['/en/dashboard', `${ORIGIN}/en/dashboard`],
    ['/en/login-success?challenge=x', `${ORIGIN}/en/login-success?challenge=x`],
    [
      `${ORIGIN}/spontaneous-speech/beta/question`,
      `${ORIGIN}/spontaneous-speech/beta/question`,
    ],
  ])('keeps %p on this site', (target, expected) => {
    expect(sameOriginRedirect(target, ORIGIN)).toBe(expected)
  })

  it.each([
    ['another site', 'https://evil.example/'],
    ['the same host over http', 'http://commonvoice.mozilla.org/en'],
    ['a look-alike host', 'https://commonvoice.mozilla.org.evil.example/'],
    ['a protocol-relative URL', '//evil.example/'],
    ['a backslash path', '/\\evil.example/'],
    ['a path with a tab the browser strips', '/\t/evil.example/'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['an empty string', ''],
    ['a repeated query parameter', ['/en', '/fr']],
    ['no value', undefined],
  ])('refuses %s', (_kind, target) => {
    expect(sameOriginRedirect(target, ORIGIN)).toBeNull()
  })
})
