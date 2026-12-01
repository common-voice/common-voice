/*
 * Loads Google Tag Manager and Google Analytics 4 (gtag.js), but only after
 * the visitor accepts analytics in the cookie banner. Until then no Google
 * script is on the page at all ("hard blocking"), so nothing can reach
 * Google before consent, even if Consent Mode were misconfigured.
 *
 * These used to be inline scripts in index_template.html, allowed through
 * the Content Security Policy by sha256 hashes. Scripts added from here are
 * allowed by the *.googletagmanager.com host in server/src/csp-header-value.ts
 * instead, so changing this file needs no hash updates.
 */
import {
  getStoredAnalyticsChoice,
  isAnalyticsBlockedBySignal,
} from '../../services/analytics-consent'

export const GTM_ID = 'GTM-T4DZBR7'
export const GA4_ID = 'G-DZ7RGQV8G2'

export const GTM_SCRIPT_URL = `https://www.googletagmanager.com/gtm.js?id=${GTM_ID}`
export const GTAG_SCRIPT_URL = `https://www.googletagmanager.com/gtag/js?id=${GA4_ID}`

// How often to check Civic's cookie before reloading, and for how long.
const COOKIE_CHECK_INTERVAL_MS = 100
const COOKIE_CHECK_TIMEOUT_MS = 3000

function areGoogleTagsLoaded(): boolean {
  return Boolean(document.querySelector(`script[src="${GTM_SCRIPT_URL}"]`))
}

function addScript(src: string): void {
  const script = document.createElement('script')
  script.src = src
  script.async = true
  document.head.appendChild(script)
}

/**
 * Adds the Google tags to the page. Called from the analytics category's
 * onAccept, which Civic runs when the visitor accepts and again on every
 * page load after that.
 *
 * Does nothing when a privacy signal is on (Civic doesn't load then, but
 * this is checked again so the rule holds wherever this is called from),
 * or when the tags are already on the page.
 *
 * window.dataLayer and window.gtag come from consent-defaults.js. Commands
 * queued there (the Consent Mode defaults and the "granted" update) run in
 * order once the tags load. If gtag is missing, that file didn't run, so
 * the "denied" defaults aren't set either. The tags aren't loaded then.
 *
 * @returns true if the tags were added by this call.
 */
export function loadGoogleTags(): boolean {
  if (isAnalyticsBlockedBySignal() || typeof window.gtag !== 'function') {
    return false
  }

  if (areGoogleTagsLoaded()) {
    return false
  }

  // The same start event GTM's standard snippet sends.
  window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' })
  addScript(GTM_SCRIPT_URL)

  addScript(GTAG_SCRIPT_URL)
  window.gtag('js', new Date())
  window.gtag('config', GA4_ID)

  return true
}

/**
 * Removes the Google tags after the visitor revokes analytics. A script
 * can't be taken back out of a running page, so this reloads the page,
 * which then starts without them. Called from the analytics category's
 * onRevoke.
 *
 * Civic also runs onRevoke on every page load for visitors who said no.
 * The tags aren't on the page then, so this does nothing, which is what
 * stops it from reloading over and over.
 *
 * Civic saves its cookie a moment after the click. Reloading before that
 * would load the tags again, so this waits until the cookie no longer says
 * "accepted" (up to COOKIE_CHECK_TIMEOUT_MS) and then reloads.
 *
 * @param reload replaced in tests, which can't reload the page.
 * @returns true if a reload was scheduled by this call.
 */
export function unloadGoogleTags(
  reload: () => void = () => window.location.reload()
): boolean {
  if (!areGoogleTagsLoaded()) {
    return false
  }

  const giveUpAt = Date.now() + COOKIE_CHECK_TIMEOUT_MS
  const reloadOnceSaved = () => {
    const stillAccepted = getStoredAnalyticsChoice() === 'accepted'
    if (stillAccepted && Date.now() < giveUpAt) {
      setTimeout(reloadOnceSaved, COOKIE_CHECK_INTERVAL_MS)
      return
    }
    reload()
  }
  reloadOnceSaved()

  return true
}
