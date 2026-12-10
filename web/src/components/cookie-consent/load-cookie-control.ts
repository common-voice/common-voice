import { isAnalyticsBlockedBySignal } from '../../services/analytics-consent'
import {
  buildCookieControlConfig,
  buildOptionalCookies,
  COOKIE_CONTROL_SCRIPT_URL,
  CookieControlConfig,
  CookieControlStrings,
} from './config'

// Injected at build time by webpack's DefinePlugin from CV_COOKIE_CONTROL_API_KEY.
export function getCookieControlApiKey(): string {
  return process.env.COOKIE_CONTROL_API_KEY || ''
}

/**
 * Whether the banner runs on this page. It doesn't without an API key, so
 * local setups and builds without a key keep working without a banner.
 * It also doesn't when Global Privacy Control, Do Not Track or the Mozilla
 * accounts opt-out is on: analytics stays off for those visitors, so there
 * is no choice to ask them for.
 */
export function isCookieControlEnabled(
  apiKey = getCookieControlApiKey()
): boolean {
  return Boolean(apiKey) && !isAnalyticsBlockedBySignal()
}

/**
 * Loads the Civic Cookie Control script and starts the banner.
 *
 * Does nothing when the banner is turned off (see isCookieControlEnabled).
 * Safe to call more than once: the script is only added to the page the
 * first time.
 *
 * `getStrings` is called when the script has loaded, so the banner starts in
 * the page language even if it changed while the script was downloading.
 *
 * @returns true if the script was added to the page by this call.
 */
export function loadCookieControl(
  apiKey: string,
  getStrings: () => CookieControlStrings
): boolean {
  if (!isCookieControlEnabled(apiKey)) {
    return false
  }

  const alreadyAdded = document.querySelector(
    `script[src="${COOKIE_CONTROL_SCRIPT_URL}"]`
  )
  if (alreadyAdded) {
    return false
  }

  const script = document.createElement('script')
  script.src = COOKIE_CONTROL_SCRIPT_URL
  script.async = true
  // The script stays "loading" until Civic has fully started (its onLoad),
  // not just until the file has downloaded: Civic first checks the API key
  // with its server, and rejectAll() does nothing until that is done.
  script.dataset.state = 'loading'
  const markStarted = (state: 'ready' | 'failed') => {
    script.dataset.state = state
    runPendingReject()
  }
  script.onload = () => {
    if (window.CookieControl) {
      const config = buildCookieControlConfig(apiKey, getStrings())
      window.CookieControl.load({
        ...holdAcceptWhileRejectPending(config),
        onLoad: () => markStarted('ready'),
      })
    } else {
      console.warn('Cookie Control script loaded but CookieControl is missing')
      markStarted('failed')
    }
  }
  script.onerror = () => {
    console.warn('Failed to load the Cookie Control script')
    markStarted('failed')
  }
  document.body.appendChild(script)

  return true
}

function isCookieControlLoading(): boolean {
  const script = document.querySelector<HTMLScriptElement>(
    `script[src="${COOKIE_CONTROL_SCRIPT_URL}"]`
  )
  return script?.dataset.state === 'loading'
}

// How long a click waits for Civic before it is confirmed anyway.
export const REJECT_CONFIRM_TIMEOUT_MS = 5000

// A "reject all" asked for before Civic had started. `confirmed` is true
// once beforeReject has run, which the timeout can do before Civic starts.
// The reject itself still runs if Civic starts after that.
let pendingReject: { beforeReject: () => void; confirmed: boolean } | null =
  null

function confirmPendingReject(): void {
  if (pendingReject && !pendingReject.confirmed) {
    pendingReject.confirmed = true
    pendingReject.beforeReject()
  }
}

// Civic has started, or isn't going to.
function runPendingReject(): void {
  const pending = pendingReject
  pendingReject = null
  if (pending) {
    rejectAllCookieControl(
      pending.confirmed ? () => undefined : pending.beforeReject
    )
  }
}

// Civic runs onAccept while it starts, for visitors who accepted earlier.
// When a reject is waiting, that would load Google after the visitor asked
// for it off, so onAccept is skipped until the reject has run. Accepting
// later on this page works as usual.
function holdAcceptWhileRejectPending(
  config: CookieControlConfig
): CookieControlConfig {
  return {
    ...config,
    optionalCookies: config.optionalCookies.map(category => ({
      ...category,
      onAccept: () => {
        if (!pendingReject) {
          category.onAccept()
        }
      },
    })),
  }
}

/**
 * Opens Civic's preference panel so the visitor can change their choice.
 * When the panel closes, focus goes back to the element that opened it
 * (for example the footer button), so keyboard and screen-reader users
 * don't lose their place on the page.
 */
export function openCookieControl(): void {
  if (typeof window.CookieControl?.open !== 'function') {
    return
  }

  const opener = document.activeElement
  window.CookieControl.open()

  if (opener instanceof HTMLElement && opener !== document.body) {
    returnFocusWhenPanelCloses(opener)
  }
}

/**
 * Turns every optional cookie category off, as if the visitor clicked
 * "Reject All". Used by the "Do Not Sell or Share My Personal Information"
 * footer button.
 *
 * Civic closes its panel and banner when this runs, and the page reloads
 * if the Google tags were loaded (see unloadGoogleTags in google-tags.ts),
 * so the caller confirms the opt-out itself, in `beforeReject`.
 *
 * - Civic started: `beforeReject` runs, then Civic rejects.
 * - Civic still starting: both wait until it has started. Otherwise a
 *   visitor who accepted earlier would get Google loaded after all. Google
 *   stays off while they wait. If Civic hasn't started after
 *   REJECT_CONFIRM_TIMEOUT_MS (for example its key check is blocked),
 *   `beforeReject` runs anyway, and the reject follows if Civic starts.
 * - Civic not coming (a privacy signal is on, or its script was blocked or
 *   failed): analytics is already off, so only `beforeReject` runs.
 */
export function rejectAllCookieControl(beforeReject: () => void): void {
  if (isCookieControlLoading()) {
    if (pendingReject?.confirmed) {
      // Still waiting for Civic after the timeout: confirm this click too.
      beforeReject()
      return
    }
    if (!pendingReject) {
      setTimeout(confirmPendingReject, REJECT_CONFIRM_TIMEOUT_MS)
    }
    pendingReject = { beforeReject, confirmed: false }
    return
  }

  beforeReject()
  if (typeof window.CookieControl?.rejectAll === 'function') {
    window.CookieControl.rejectAll()
  }
}

// Only one panel can be open, so only one opener is watched at a time.
let panelObserver: MutationObserver | null = null

function returnFocusWhenPanelCloses(opener: HTMLElement): void {
  const root = document.getElementById('ccc')
  if (!root || root.contains(opener)) {
    return
  }

  panelObserver?.disconnect()

  let panelSeen = Boolean(document.getElementById('ccc-content'))
  const observer = new MutationObserver(() => {
    if (document.getElementById('ccc-content')) {
      panelSeen = true
      return
    }
    if (!panelSeen) {
      return
    }

    observer.disconnect()
    panelObserver = null
    // Civic moves focus to its corner button as the panel closes, so wait
    // for that before moving it back.
    setTimeout(() => {
      const active = document.activeElement
      // Leave focus alone if the visitor has already moved it to the page.
      const focusIsCivics = active === document.body || root.contains(active)
      if (opener.isConnected && focusIsCivics) {
        opener.focus()
      }
    })
  })
  observer.observe(root, { childList: true, subtree: true })
  panelObserver = observer
}

/**
 * What Civic is showing right now. Civic removes the bar and the panel from
 * the page when they close.
 */
export function getVisibleState(): 'open' | 'notify' | 'closed' {
  if (document.querySelector('#ccc-content')) return 'open'
  if (document.querySelector('#ccc-notify')) return 'notify'
  return 'closed'
}

/**
 * Re-renders the banner in a new language, keeping the visitor's choice.
 * Common Voice switches language without a page reload, so the text Civic
 * was started with has to be replaced. Does nothing before Civic has loaded.
 */
export function updateCookieControlText(strings: CookieControlStrings): void {
  if (typeof window.CookieControl?.update === 'function') {
    window.CookieControl.update({
      text: strings.text,
      statement: strings.statement,
      optionalCookies: buildOptionalCookies(strings),
      // update() re-renders from initialState, which would bring the bar back
      // after the visitor has already chosen. Keep what is on screen instead.
      initialState: getVisibleState(),
    })
  }
}
