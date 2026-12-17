import { COOKIE_CONTROL_SCRIPT_URL } from './config'
import {
  getCookieControlApiKey,
  getVisibleState,
  loadCookieControl,
  openCookieControl,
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

// Civic's geoTest calls back with withinCCPA true for California only.
function loadWithLocation(response: { withinCCPA?: boolean } | false) {
  const load = jest.fn()
  const geoTest = jest.fn((_product, _key, callback) => callback(response))
  loadCookieControl('test-key', () => stringsIn('en'))
  window.CookieControl = { load, geoTest }

  const script = civicScripts()[0] as HTMLScriptElement
  script.onload?.(new Event('load'))
  script.remove()

  return { load, geoTest }
}

describe('California wording', () => {
  afterEach(() => {
    // Back to the usual wording, so later tests start from it.
    loadWithLocation({ withinCCPA: false })
    delete window.CookieControl
  })

  it('asks Civic where the visitor is', () => {
    const { geoTest } = loadWithLocation({ withinCCPA: false })

    expect(geoTest).toHaveBeenCalledWith(
      'PRO_MULTISITE',
      'test-key',
      expect.any(Function)
    )
  })

  it('shows "Do Not Sell or Share" to California visitors', () => {
    const { load } = loadWithLocation({ withinCCPA: true })

    const config = load.mock.calls[0][0]
    expect(config.text.settings).toBe('en:cookie-consent-do-not-sell')
    expect(config).not.toHaveProperty('mode')
  })

  it('uses the usual wording everywhere else', () => {
    const { load } = loadWithLocation({ withinCCPA: false })

    expect(load.mock.calls[0][0].text.settings).toBe(
      'en:cookie-consent-settings'
    )
  })

  it('uses the usual wording when the location check fails', () => {
    const { load } = loadWithLocation(false)

    expect(load.mock.calls[0][0].text.settings).toBe(
      'en:cookie-consent-settings'
    )
  })

  it('keeps the California wording when the language changes', () => {
    loadWithLocation({ withinCCPA: true })
    const update = jest.fn()
    window.CookieControl = { update }

    updateCookieControlText(stringsIn('de'))

    expect(update.mock.calls[0][0].text.title).toBe(
      'de:cookie-consent-do-not-sell'
    )
  })
})

describe('updateCookieControlText', () => {
  beforeEach(() => {
    // The banner has started (outside California).
    loadWithLocation({ withinCCPA: false })
  })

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
    delete window.CookieControl
    expect(() => updateCookieControlText(stringsIn('de'))).not.toThrow()
  })

  it('waits while Civic is still locating the visitor', () => {
    jest.isolateModules(() => {
      // A fresh copy of the module, where the banner hasn't started yet
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fresh = require('./load-cookie-control')
      const update = jest.fn()
      window.CookieControl = { update }

      fresh.updateCookieControlText(stringsIn('de'))

      expect(update).not.toHaveBeenCalled()
    })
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
