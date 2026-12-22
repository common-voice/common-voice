import { CONSENT_COOKIE_NAME } from '../../services/analytics-consent'
import {
  GA4_ID,
  GTAG_SCRIPT_URL,
  loadGoogleTags,
  unloadGoogleTags,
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

  it('adds only gtag.js and configures GA4', () => {
    expect(loadGoogleTags()).toBe(true)

    expect(googleScripts()).toEqual([GTAG_SCRIPT_URL])
    expect(window.dataLayer).not.toContainEqual(
      expect.objectContaining({ event: 'gtm.js' })
    )
    expect(gtag).toHaveBeenCalledWith('js', expect.any(Date))
    // jsdom's page is on localhost
    expect(gtag).toHaveBeenCalledWith('config', GA4_ID, {
      cookie_domain: 'localhost',
    })
  })

  it('adds the tags only once', () => {
    expect(loadGoogleTags()).toBe(true)
    expect(loadGoogleTags()).toBe(false)

    expect(googleScripts()).toHaveLength(1)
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

describe('unloadGoogleTags', () => {
  const reload = jest.fn()

  const saveChoice = (analytics: string) => {
    document.cookie = `${CONSENT_COOKIE_NAME}=${JSON.stringify({
      optionalCookies: { analytics },
    })}`
  }

  beforeEach(() => {
    jest.useFakeTimers()
    // As consent-defaults.js leaves them on the page.
    window.dataLayer = []
    window.gtag = jest.fn()
  })

  // Civic's preference panel sits inside its #ccc container, and is on the
  // page only while it is open.
  const openPanel = () => {
    const root = document.createElement('div')
    root.id = 'ccc'
    const panel = document.createElement('div')
    panel.id = 'ccc-content'
    root.appendChild(panel)
    document.body.appendChild(root)
  }
  const closePanel = async () => {
    document.getElementById('ccc-content')?.remove()
    // Let the MutationObserver see the change.
    await Promise.resolve()
  }

  afterEach(() => {
    delete (navigator as { globalPrivacyControl?: boolean })
      .globalPrivacyControl
    // loadGoogleTags clears a reload left pending by a test.
    loadGoogleTags()
    document.getElementById('ccc')?.remove()
    jest.useRealTimers()
    reload.mockReset()
    document
      .querySelectorAll('script[src*="googletagmanager.com"]')
      .forEach(s => s.remove())
    document.cookie = `${CONSENT_COOKIE_NAME}=; expires=Thu, 01 Jan 1970 00:00:00 GMT`
    delete window.gtag
    delete window.dataLayer
    delete window[GA4_DISABLE_FLAG]
  })

  const GA4_DISABLE_FLAG = `ga-disable-${GA4_ID}`

  it('switches GA4 off straight away, before the reload', () => {
    loadGoogleTags()
    openPanel()
    saveChoice('revoked')

    unloadGoogleTags(reload)

    expect(reload).not.toHaveBeenCalled()
    expect(window[GA4_DISABLE_FLAG]).toBe(true)
  })

  it('turns GA4 back on if analytics is accepted again', () => {
    loadGoogleTags()
    openPanel()
    unloadGoogleTags(reload)

    // onAccept runs loadGoogleTags again.
    loadGoogleTags()

    expect(window[GA4_DISABLE_FLAG]).toBe(false)
  })

  it('leaves GA4 alone when the tags were never loaded', () => {
    unloadGoogleTags(reload)

    expect(window[GA4_DISABLE_FLAG]).toBeUndefined()
  })

  it('does not reload when the tags were never loaded', () => {
    // Civic runs onRevoke on every page load for visitors who said no.
    saveChoice('revoked')

    expect(unloadGoogleTags(reload)).toBe(false)
    jest.runAllTimers()
    expect(reload).not.toHaveBeenCalled()
  })

  it('reloads straight away when the choice is already saved', () => {
    loadGoogleTags()
    saveChoice('revoked')

    expect(unloadGoogleTags(reload)).toBe(true)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('waits for Civic to save the new choice before reloading', () => {
    loadGoogleTags()
    saveChoice('accepted')

    unloadGoogleTags(reload)
    jest.advanceTimersByTime(500)
    expect(reload).not.toHaveBeenCalled()

    saveChoice('revoked')
    jest.advanceTimersByTime(100)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads anyway if the choice is never saved', () => {
    loadGoogleTags()
    saveChoice('accepted')

    unloadGoogleTags(reload)
    jest.advanceTimersByTime(2900)
    expect(reload).not.toHaveBeenCalled()

    jest.advanceTimersByTime(200)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('waits until the preference panel closes before reloading', async () => {
    loadGoogleTags()
    openPanel()
    saveChoice('revoked')

    expect(unloadGoogleTags(reload)).toBe(true)
    jest.runAllTimers()
    expect(reload).not.toHaveBeenCalled()

    await closePanel()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('does not reload if analytics is turned back on before the panel closes', async () => {
    loadGoogleTags()
    openPanel()
    saveChoice('revoked')
    unloadGoogleTags(reload)

    // onAccept runs loadGoogleTags again.
    loadGoogleTags()
    saveChoice('accepted')
    await closePanel()
    jest.runAllTimers()

    expect(reload).not.toHaveBeenCalled()
  })

  it('keeps GA4 off and still reloads if analytics is accepted again while a privacy signal is on', async () => {
    loadGoogleTags()
    openPanel()
    saveChoice('revoked')
    unloadGoogleTags(reload)

    // A signal that came on after the tags loaded. GPC stands in for any of
    // them, such as the Mozilla accounts opt-out set by a sign-in in another tab.
    Object.defineProperty(navigator, 'globalPrivacyControl', {
      value: true,
      configurable: true,
    })
    // onAccept runs loadGoogleTags again.
    expect(loadGoogleTags()).toBe(false)
    expect(window[GA4_DISABLE_FLAG]).toBe(true)

    await closePanel()
    jest.runAllTimers()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads once when the toggle is switched off more than once', async () => {
    loadGoogleTags()
    openPanel()
    saveChoice('revoked')

    unloadGoogleTags(reload)
    unloadGoogleTags(reload)
    await closePanel()

    expect(reload).toHaveBeenCalledTimes(1)
  })
})
