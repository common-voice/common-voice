import {
  CONSENT_COOKIE_NAME,
  OTHER_SITES_CONSENT_COOKIE,
} from '../../services/analytics-consent'
import {
  ANALYTICS_COOKIES,
  BANNER_COLORS,
  BRANDING,
  buildCookieControlConfig,
  buildText,
  COOKIE_CONTROL_PRODUCT,
  NECESSARY_COOKIES,
  PRIVACY_NOTICE_UPDATED,
} from './config'
import { loadGoogleTags, unloadGoogleTags } from './google-tags'
import { getCookieControlStrings } from './strings'

// google-tags.test.ts covers loading and unloading. Here we only check
// when each one runs.
jest.mock('./google-tags', () => ({
  loadGoogleTags: jest.fn(),
  unloadGoogleTags: jest.fn(),
}))
const mockLoadGoogleTags = loadGoogleTags as jest.Mock
const mockUnloadGoogleTags = unloadGoogleTags as jest.Mock

// Each string is its Fluent id, so tests can see where text came from.
const STRINGS = getCookieControlStrings(
  { getString: (id: string) => id },
  '/en/privacy'
)

describe('buildCookieControlConfig', () => {
  const gtag = jest.fn()

  beforeEach(() => {
    window.gtag = gtag
  })

  afterEach(() => {
    gtag.mockReset()
    mockLoadGoogleTags.mockReset()
    mockUnloadGoogleTags.mockReset()
    delete window.gtag
  })

  const category = (name: string) => {
    const found = buildCookieControlConfig(
      'test-key',
      STRINGS
    ).optionalCookies.find(c => c.name === name)
    if (!found) throw new Error(`missing category ${name}`)
    return found
  }

  it('passes the API key and product through', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.apiKey).toBe('test-key')
    expect(config.product).toBe(COOKIE_CONTROL_PRODUCT)
    expect(config.initialState).toBe('notify')
  })

  it('links to the privacy notice', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.statement.url).toBe('/en/privacy')
    expect(config.statement.name).toBe('cookie-consent-statement-name')
  })

  // Civic silently drops the statement unless `updated` is a real date
  // written as DD/MM/YYYY.
  it('dates the privacy notice in the format Civic needs', () => {
    const match = PRIVACY_NOTICE_UPDATED.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
    expect(match).not.toBeNull()

    const [, day, month, year] = match.map(Number)
    const date = new Date(year, month - 1, day)
    expect(date.getDate()).toBe(day)
    expect(date.getMonth()).toBe(month - 1)
  })

  it('keeps the consent cookie off other mozilla.org sites', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.subDomains).toBe(false)
  })

  it("uses its own consent cookie, not other mozilla.org sites' one", () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.ccCookie).toBe(CONSENT_COOKIE_NAME)
    expect(CONSENT_COOKIE_NAME).toBe('cv-cookie-consent')
    // Civic would otherwise delete other sites' consent cookie
    expect(config.necessaryCookies).toContain(OTHER_SITES_CONSENT_COOKIE)
  })

  it('does not send choices to Civic', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.logConsent).toBe(false)
  })

  it('keeps the consent choice for 182 days', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.consentCookieExpiry).toBe(182)
  })

  it('keeps the Mozilla accounts opt-out cookie as necessary', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.necessaryCookies).toContain('cv-metrics-optout')
  })

  it('applies the Common Voice branding without a page overlay', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.branding).toBe(BRANDING)
    expect(config.branding.backgroundColor).toBe(BANNER_COLORS.violet)
    expect(config.accessibility.overlay).toBe(false)
  })

  it('uses the localized text for the banner and categories', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.text).toBe(STRINGS.text)
    expect(category('analytics')).toMatchObject({
      label: 'cookie-consent-analytics-label',
      description: 'cookie-consent-analytics-description',
    })
  })

  it('keeps Common Voice and donation form cookies as necessary', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.necessaryCookies).toBe(NECESSARY_COOKIES)
    expect(config.necessaryCookies).toEqual(
      expect.arrayContaining([
        'mcv_session',
        'mcv_features',
        '__stripe_mid',
        'm',
        'hmt_id',
        '__cf_bm',
        '__cflb',
      ])
    )
  })

  it('has an analytics category only', () => {
    const config = buildCookieControlConfig('test-key', STRINGS)

    expect(config.optionalCookies.map(c => c.name)).toEqual(['analytics'])
    expect(category('analytics').cookies).toBe(ANALYTICS_COOKIES)
  })

  it('does not list a cookie as both necessary and optional', () => {
    expect(
      NECESSARY_COOKIES.filter(c => ANALYTICS_COOKIES.includes(c))
    ).toEqual([])
  })

  it('grants and revokes analytics storage through Consent Mode', () => {
    category('analytics').onAccept()
    expect(gtag).toHaveBeenLastCalledWith('consent', 'update', {
      analytics_storage: 'granted',
    })
    // Granted before the tags load, so they start with consent given.
    expect(gtag.mock.invocationCallOrder[0]).toBeLessThan(
      mockLoadGoogleTags.mock.invocationCallOrder[0]
    )

    category('analytics').onRevoke()
    expect(gtag).toHaveBeenLastCalledWith('consent', 'update', {
      analytics_storage: 'denied',
    })
  })

  it('loads the Google tags on accept and unloads them on revoke', () => {
    category('analytics').onRevoke()
    expect(mockLoadGoogleTags).not.toHaveBeenCalled()
    expect(mockUnloadGoogleTags).toHaveBeenCalledTimes(1)

    category('analytics').onAccept()
    expect(mockLoadGoogleTags).toHaveBeenCalledTimes(1)
    expect(mockUnloadGoogleTags).toHaveBeenCalledTimes(1)
  })

  it('grants and loads nothing while a privacy signal is on', () => {
    document.cookie = 'cv-metrics-optout=1; path=/'
    try {
      category('analytics').onAccept()
      expect(gtag).not.toHaveBeenCalled()
      expect(mockLoadGoogleTags).not.toHaveBeenCalled()
    } finally {
      document.cookie = 'cv-metrics-optout=; max-age=0; path=/'
    }

    category('analytics').onAccept()
    expect(gtag).toHaveBeenCalledWith('consent', 'update', {
      analytics_storage: 'granted',
    })
    expect(mockLoadGoogleTags).toHaveBeenCalledTimes(1)
  })

  it('does not throw when gtag is not on the page', () => {
    delete window.gtag

    expect(() => category('analytics').onAccept()).not.toThrow()
  })
})

describe('California wording', () => {
  it('uses the usual wording by default', () => {
    expect(buildCookieControlConfig('key', STRINGS).text).toBe(STRINGS.text)
  })

  it('shows "Do Not Sell or Share" to California visitors', () => {
    const text = buildText(STRINGS, true)

    expect(text.settings).toBe('cookie-consent-do-not-sell')
    expect(text.title).toBe('cookie-consent-do-not-sell')
    expect(text.accept).toBe('cookie-consent-accept-all')
    expect(text.intro).toBe('cookie-consent-panel-intro')
  })

  it('keeps the banner opt-in in California', () => {
    const config = buildCookieControlConfig('key', STRINGS, true)

    // No mode means Civic's default GDPR mode: analytics off until accepted.
    expect(config).not.toHaveProperty('mode')
    expect(config).not.toHaveProperty('ccpaConfig')
  })
})
