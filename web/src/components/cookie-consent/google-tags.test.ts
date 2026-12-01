import {
  GA4_ID,
  GTAG_SCRIPT_URL,
  GTM_SCRIPT_URL,
  loadGoogleTags,
} from './google-tags'

const googleScripts = () =>
  Array.from(
    document.querySelectorAll<HTMLScriptElement>(
      'script[src*="googletagmanager.com"]'
    )
  ).map(s => s.src)

describe('loadGoogleTags', () => {
  const gtag = jest.fn()

  beforeEach(() => {
    window.dataLayer = []
    window.gtag = gtag
  })

  afterEach(() => {
    document
      .querySelectorAll('script[src*="googletagmanager.com"]')
      .forEach(s => s.remove())
    gtag.mockReset()
    delete window.gtag
    delete window.dataLayer
    delete (navigator as { globalPrivacyControl?: boolean })
      .globalPrivacyControl
  })

  it('adds Google Tag Manager and gtag.js and configures GA4', () => {
    expect(loadGoogleTags()).toBe(true)

    expect(googleScripts()).toEqual([GTM_SCRIPT_URL, GTAG_SCRIPT_URL])
    expect(window.dataLayer).toContainEqual(
      expect.objectContaining({ event: 'gtm.js' })
    )
    expect(gtag).toHaveBeenCalledWith('js', expect.any(Date))
    expect(gtag).toHaveBeenCalledWith('config', GA4_ID)
  })

  it('adds the tags only once', () => {
    expect(loadGoogleTags()).toBe(true)
    expect(loadGoogleTags()).toBe(false)

    expect(googleScripts()).toHaveLength(2)
    expect(gtag).toHaveBeenCalledTimes(2)
  })

  it('does nothing when consent-defaults.js has not run', () => {
    delete window.gtag

    expect(loadGoogleTags()).toBe(false)
    expect(googleScripts()).toHaveLength(0)
  })

  it('does nothing when Global Privacy Control is on', () => {
    Object.defineProperty(navigator, 'globalPrivacyControl', {
      value: true,
      configurable: true,
    })

    expect(loadGoogleTags()).toBe(false)

    expect(googleScripts()).toHaveLength(0)
    expect(gtag).not.toHaveBeenCalled()
  })
})
