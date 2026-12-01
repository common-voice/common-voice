import { COOKIE_CONTROL_SCRIPT_URL, CookieControlConfig } from './config'
import {
  getCookieControlApiKey,
  getVisibleState,
  loadCookieControl,
  openCookieControl,
  rejectAllCookieControl,
  REJECT_CONFIRM_TIMEOUT_MS,
  updateCookieControlText,
} from './load-cookie-control'
import { getCookieControlStrings } from './strings'

// google-tags.test.ts covers loading the tags. Here only consent matters.
jest.mock('./google-tags')

const civicScripts = () =>
  document.querySelectorAll(`script[src="${COOKIE_CONTROL_SCRIPT_URL}"]`)

// Strings in a given "language": each value is `${lang}:${fluent id}`.
const stringsIn = (lang: string) =>
  getCookieControlStrings(
    { getString: (id: string) => `${lang}:${id}` },
    `/${lang}/privacy`
  )

describe('loadCookieControl', () => {
  afterEach(() => {
    civicScripts().forEach(s => s.remove())
    delete window.CookieControl
    delete (navigator as { globalPrivacyControl?: boolean })
      .globalPrivacyControl
  })

  it('does nothing without an API key', () => {
    expect(loadCookieControl('', () => stringsIn('en'))).toBe(false)
    expect(civicScripts()).toHaveLength(0)
  })

  it('does nothing when Global Privacy Control is on', () => {
    Object.defineProperty(navigator, 'globalPrivacyControl', {
      value: true,
      configurable: true,
    })

    expect(loadCookieControl('test-key', () => stringsIn('en'))).toBe(false)
    expect(civicScripts()).toHaveLength(0)
  })

  it('adds the Civic script once', () => {
    expect(loadCookieControl('test-key', () => stringsIn('en'))).toBe(true)
    expect(loadCookieControl('test-key', () => stringsIn('en'))).toBe(false)
    expect(civicScripts()).toHaveLength(1)
  })

  it('starts Civic with the config when the script loads', () => {
    const load = jest.fn()
    loadCookieControl('test-key', () => stringsIn('en'))
    window.CookieControl = { load }

    const script = civicScripts()[0] as HTMLScriptElement
    script.onload?.(new Event('load'))

    expect(load).toHaveBeenCalledTimes(1)
    expect(load.mock.calls[0][0]).toMatchObject({
      apiKey: 'test-key',
      initialState: 'notify',
    })
  })

  it('uses the language current when the script loads', () => {
    const load = jest.fn()
    let lang = 'en'
    loadCookieControl('test-key', () => stringsIn(lang))
    lang = 'fr' // the visitor switched language while the script downloaded
    window.CookieControl = { load }

    const script = civicScripts()[0] as HTMLScriptElement
    script.onload?.(new Event('load'))

    expect(load.mock.calls[0][0].text.notifyTitle).toBe(
      'fr:cookie-consent-notify-title'
    )
  })
})

describe('updateCookieControlText', () => {
  afterEach(() => {
    delete window.CookieControl
  })

  it('replaces the banner text and category labels', () => {
    const update = jest.fn()
    window.CookieControl = { update }

    updateCookieControlText(stringsIn('de'))

    const config = update.mock.calls[0][0]
    expect(config.text.accept).toBe('de:cookie-consent-accept-all')
    expect(config.optionalCookies[0].label).toBe(
      'de:cookie-consent-analytics-label'
    )
    expect(config.statement.url).toBe('/de/privacy')
  })

  it('does nothing before Civic has loaded', () => {
    expect(() => updateCookieControlText(stringsIn('de'))).not.toThrow()
  })

  it('keeps the bar closed once the visitor has chosen', () => {
    const update = jest.fn()
    window.CookieControl = { update }

    updateCookieControlText(stringsIn('de'))

    expect(update.mock.calls[0][0].initialState).toBe('closed')
  })
})

describe('getVisibleState', () => {
  const show = (id: string) => {
    const el = document.createElement('div')
    el.id = id
    document.body.appendChild(el)
    return el
  }

  it('reports what Civic is showing', () => {
    expect(getVisibleState()).toBe('closed')

    const bar = show('ccc-notify')
    expect(getVisibleState()).toBe('notify')

    const panel = show('ccc-content')
    expect(getVisibleState()).toBe('open')

    bar.remove()
    panel.remove()
  })
})

describe('openCookieControl', () => {
  let root: HTMLElement
  let opener: HTMLButtonElement
  let cornerButton: HTMLButtonElement

  // Fake Civic: open() adds the panel; closing removes it and, like Civic,
  // focuses the corner button.
  const openPanel = () => {
    const panel = document.createElement('div')
    panel.id = 'ccc-content'
    root.appendChild(panel)
  }
  const closePanel = () => {
    document.getElementById('ccc-content')?.remove()
    cornerButton.focus()
  }
  const nextTick = () => new Promise(resolve => setTimeout(resolve))

  beforeEach(() => {
    root = document.createElement('div')
    root.id = 'ccc'
    cornerButton = document.createElement('button')
    root.appendChild(cornerButton)
    opener = document.createElement('button')
    document.body.append(root, opener)
    window.CookieControl = { open: jest.fn(openPanel) }
  })

  afterEach(() => {
    root.remove()
    opener.remove()
    delete window.CookieControl
  })

  it('returns focus to the button that opened the panel', async () => {
    opener.focus()

    openCookieControl()
    await nextTick() // let the observer see the panel
    closePanel()
    await nextTick()
    await nextTick()

    expect(window.CookieControl.open).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(opener)
  })

  it('leaves focus where the visitor moved it', async () => {
    const pageInput = document.createElement('input')
    document.body.appendChild(pageInput)
    opener.focus()

    openCookieControl()
    await nextTick()
    document.getElementById('ccc-content')?.remove()
    pageInput.focus() // e.g. the visitor clicked into a form
    await nextTick()
    await nextTick()

    expect(document.activeElement).toBe(pageInput)
    pageInput.remove()
  })

  it('leaves focus alone while the panel is still open', async () => {
    opener.focus()

    openCookieControl()
    await nextTick()
    await nextTick()

    expect(document.getElementById('ccc-content')).not.toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('does nothing before Civic has loaded', () => {
    delete window.CookieControl

    expect(() => openCookieControl()).not.toThrow()
  })
})

describe('getCookieControlApiKey', () => {
  const original = process.env.COOKIE_CONTROL_API_KEY

  afterEach(() => {
    // assigning undefined to process.env would store the string "undefined"
    if (original === undefined) {
      delete process.env.COOKIE_CONTROL_API_KEY
    } else {
      process.env.COOKIE_CONTROL_API_KEY = original
    }
  })

  it('returns an empty string when not configured', () => {
    delete process.env.COOKIE_CONTROL_API_KEY

    expect(getCookieControlApiKey()).toBe('')
  })

  it('returns the configured key', () => {
    process.env.COOKIE_CONTROL_API_KEY = 'abc'

    expect(getCookieControlApiKey()).toBe('abc')
  })
})

describe('rejectAllCookieControl', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
    civicScripts().forEach(s => s.remove())
    delete window.CookieControl
    delete window.gtag
  })

  // Works like the real Civic: load() returns straight away, and Civic then
  // checks the API key with its server. Only after that does it run onAccept
  // (for a visitor who accepted earlier) and onLoad. rejectAll() does
  // nothing before then.
  function fakeCivic({ acceptedEarlier = false } = {}) {
    let config: CookieControlConfig | undefined
    let started = false
    const rejectAll = jest.fn()
    window.CookieControl = {
      load: (c: CookieControlConfig) => {
        config = c
      },
      rejectAll: () => {
        if (started) rejectAll()
      },
    }
    const civicScript = civicScripts()[0] as HTMLScriptElement
    civicScript.onload?.(new Event('load'))

    return {
      rejectAll,
      finishKeyCheck: () => {
        started = true
        if (acceptedEarlier) config?.optionalCookies[0].onAccept()
        config?.onLoad?.()
      },
      accept: () => config?.optionalCookies[0].onAccept(),
    }
  }

  const loadCivicScript = () =>
    loadCookieControl('test-key', () => stringsIn('en'))

  it('confirms, then rejects all optional cookies', () => {
    const rejectAll = jest.fn()
    const beforeReject = jest.fn()
    window.CookieControl = { rejectAll }

    rejectAllCookieControl(beforeReject)

    expect(rejectAll).toHaveBeenCalledTimes(1)
    expect(beforeReject.mock.invocationCallOrder[0]).toBeLessThan(
      rejectAll.mock.invocationCallOrder[0]
    )
  })

  it('only confirms when Civic is not coming', () => {
    const beforeReject = jest.fn()

    rejectAllCookieControl(beforeReject)

    expect(beforeReject).toHaveBeenCalledTimes(1)
  })

  it('waits until Civic has started, not just until its script loads', () => {
    const beforeReject = jest.fn()
    loadCivicScript()

    rejectAllCookieControl(beforeReject)
    const civic = fakeCivic()
    expect(beforeReject).not.toHaveBeenCalled()

    civic.finishKeyCheck()

    expect(beforeReject).toHaveBeenCalledTimes(1)
    expect(civic.rejectAll).toHaveBeenCalledTimes(1)
  })

  it('also waits when clicked during the key check', () => {
    const beforeReject = jest.fn()
    loadCivicScript()
    const civic = fakeCivic()

    rejectAllCookieControl(beforeReject)
    expect(beforeReject).not.toHaveBeenCalled()

    civic.finishKeyCheck()

    expect(beforeReject).toHaveBeenCalledTimes(1)
    expect(civic.rejectAll).toHaveBeenCalledTimes(1)
  })

  it('keeps Google off while a reject waits, then lets accepting work again', () => {
    window.gtag = jest.fn()
    loadCivicScript()

    rejectAllCookieControl(jest.fn())
    const civic = fakeCivic({ acceptedEarlier: true })
    civic.finishKeyCheck()

    expect(window.gtag).not.toHaveBeenCalled()

    civic.accept() // the visitor accepts again later on this page
    expect(window.gtag).toHaveBeenCalledWith('consent', 'update', {
      analytics_storage: 'granted',
    })
  })

  it('confirms after a timeout if Civic is slow, and still rejects later', () => {
    window.gtag = jest.fn()
    const beforeReject = jest.fn()
    loadCivicScript()
    rejectAllCookieControl(beforeReject)
    const civic = fakeCivic({ acceptedEarlier: true })

    jest.advanceTimersByTime(REJECT_CONFIRM_TIMEOUT_MS)
    expect(beforeReject).toHaveBeenCalledTimes(1)

    // A second click while still waiting is confirmed straight away.
    const secondClick = jest.fn()
    rejectAllCookieControl(secondClick)
    expect(secondClick).toHaveBeenCalledTimes(1)

    civic.finishKeyCheck()

    expect(window.gtag).not.toHaveBeenCalled()
    expect(civic.rejectAll).toHaveBeenCalledTimes(1)
    expect(beforeReject).toHaveBeenCalledTimes(1)
  })

  it('only confirms when the Civic script fails to load', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const beforeReject = jest.fn()
    loadCivicScript()

    rejectAllCookieControl(beforeReject)
    const civicScript = civicScripts()[0] as HTMLScriptElement
    civicScript.onerror?.(new Event('error'))

    expect(beforeReject).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})
