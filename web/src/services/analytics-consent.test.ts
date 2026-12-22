import {
  CONSENT_COOKIE_NAME,
  OTHER_SITES_CONSENT_COOKIE,
  getStoredAnalyticsChoice,
  hasDoNotTrack,
  hasGlobalPrivacyControl,
  isAnalyticsAllowed,
  isAnalyticsBlockedBySignal,
} from './analytics-consent'

// What Civic saves after a choice (trimmed: the real cookie has more fields).
// `name` is the cookie name, ours unless a test says otherwise.
const civicCookie = (analytics: string, name = CONSENT_COOKIE_NAME) =>
  `${name}=${JSON.stringify({
    necessaryCookies: ['mcv_session'],
    optionalCookies: { analytics },
    interactedWith: true,
  })}`

// Browser signals set by a test, removed again after each test.
const stubbed: Array<[object, string]> = []

function stub(target: object, key: string, value: unknown) {
  Object.defineProperty(target, key, { value, configurable: true })
  stubbed.push([target, key])
}

const turnOnGpc = () => stub(navigator, 'globalPrivacyControl', true)
const turnOnDnt = (value = '1') => stub(navigator, 'doNotTrack', value)

function clearCookies() {
  document.cookie.split('; ').forEach(cookie => {
    const name = cookie.split('=')[0]
    if (name) {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
    }
  })
}

describe('analytics consent', () => {
  afterEach(() => {
    clearCookies()
    stubbed.splice(0).forEach(([target, key]) => {
      delete (target as Record<string, unknown>)[key]
    })
  })

  describe('getStoredAnalyticsChoice', () => {
    it('is null before the visitor chooses', () => {
      expect(getStoredAnalyticsChoice()).toBeNull()
    })

    it('reads "accepted" and "revoked" from Civic’s cookie', () => {
      document.cookie = civicCookie('accepted')
      expect(getStoredAnalyticsChoice()).toBe('accepted')

      document.cookie = civicCookie('revoked')
      expect(getStoredAnalyticsChoice()).toBe('revoked')
    })

    it('is null when the cookie is not valid JSON', () => {
      document.cookie = `${CONSENT_COOKIE_NAME}=not-json`
      expect(getStoredAnalyticsChoice()).toBeNull()
    })

    it('is null when the cookie is badly encoded', () => {
      document.cookie = `${CONSENT_COOKIE_NAME}=%E0`
      expect(getStoredAnalyticsChoice()).toBeNull()
    })

    it('is null for an unexpected value', () => {
      document.cookie = civicCookie('maybe')
      expect(getStoredAnalyticsChoice()).toBeNull()
    })

    // foundation.mozilla.org also uses Civic, with the default cookie name,
    // saved on .mozilla.org.
    it('ignores the choice another mozilla.org site saved', () => {
      document.cookie = civicCookie('accepted', OTHER_SITES_CONSENT_COOKIE)
      expect(getStoredAnalyticsChoice()).toBeNull()
      expect(isAnalyticsAllowed()).toBe(false)

      document.cookie = civicCookie('revoked')
      expect(getStoredAnalyticsChoice()).toBe('revoked')
    })
  })

  describe('signals', () => {
    it('is not blocked when no signal is on', () => {
      expect(isAnalyticsBlockedBySignal()).toBe(false)
    })

    it('detects Global Privacy Control', () => {
      turnOnGpc()
      expect(hasGlobalPrivacyControl()).toBe(true)
      expect(isAnalyticsBlockedBySignal()).toBe(true)
    })

    it('detects Do Not Track in its different forms', () => {
      turnOnDnt('1')
      expect(hasDoNotTrack()).toBe(true)

      turnOnDnt('yes')
      expect(hasDoNotTrack()).toBe(true)

      turnOnDnt('0')
      expect(hasDoNotTrack()).toBe(false)
    })

    it('detects Do Not Track on window in older browsers', () => {
      stub(navigator, 'doNotTrack', undefined)
      stub(window, 'doNotTrack', '1')
      expect(hasDoNotTrack()).toBe(true)
    })

    it('detects the Mozilla accounts metrics opt-out', () => {
      document.cookie = 'cv-metrics-optout=1'
      expect(isAnalyticsBlockedBySignal()).toBe(true)
    })
  })

  describe('isAnalyticsAllowed (the decision rule)', () => {
    it('blocks when no choice has been made', () => {
      expect(isAnalyticsAllowed()).toBe(false)
    })

    it('blocks when the visitor said no', () => {
      document.cookie = civicCookie('revoked')
      expect(isAnalyticsAllowed()).toBe(false)
    })

    it('allows when the visitor said yes and no signal blocks', () => {
      document.cookie = civicCookie('accepted')
      expect(isAnalyticsAllowed()).toBe(true)
    })

    it('blocks a stored "yes" when GPC is on', () => {
      document.cookie = civicCookie('accepted')
      turnOnGpc()
      expect(isAnalyticsAllowed()).toBe(false)
    })

    it('blocks a stored "yes" when Do Not Track is on', () => {
      document.cookie = civicCookie('accepted')
      turnOnDnt()
      expect(isAnalyticsAllowed()).toBe(false)
    })

    it('blocks a stored "yes" when the visitor opted out in their account', () => {
      document.cookie = civicCookie('accepted')
      document.cookie = 'cv-metrics-optout=1'
      expect(isAnalyticsAllowed()).toBe(false)
    })

    it('blocks without throwing when the cookie is unreadable', () => {
      document.cookie = `${CONSENT_COOKIE_NAME}={broken`
      expect(() => isAnalyticsAllowed()).not.toThrow()
      expect(isAnalyticsAllowed()).toBe(false)
    })
  })
})
