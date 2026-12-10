/*
 * Decides whether Google Analytics may run, following this decision rule:
 *
 *   allowed = !GPC && !DNT && cv-metrics-optout != 1
 *             && Civic's cv-cookie-consent cookie says analytics = accepted
 *
 * Any signal that says "off" wins, even over a stored "accepted". No choice
 * yet, or anything unreadable, counts as "off".
 *
 * Civic Cookie Control only shows the banner and stores the choice. This file
 * makes the decision, so the browser signals are honoured even though Civic
 * doesn't check them. Spontaneous Speech is on the same host and reads the
 * same cookies, so keep this file easy to copy there.
 */
import { getCookie } from './cookie'

// Civic's consent cookie. Civic writes it, this file only reads it.
// cookie-consent/config.ts gives it this name with Civic's ccCookie option.
// Civic's default name (below) is also used by other mozilla.org sites on
// Civic, such as foundation.mozilla.org, which save it on .mozilla.org where
// this site can read it. A name of our own means a choice made there doesn't
// apply here.
export const CONSENT_COOKIE_NAME = 'cv-cookie-consent'

// Civic's default consent cookie name, as other mozilla.org sites use it.
// Never read here. config.ts lists it as necessary so Civic doesn't delete it.
export const OTHER_SITES_CONSENT_COOKIE = 'CookieControl'

// Civic's name for the analytics category, used by cookie-consent/config.ts.
export const ANALYTICS_CATEGORY = 'analytics'

// Set to "1" by the server when a signed-in visitor turned metrics off in
// their Mozilla account (issue 5 of the epic). Absent until that ships.
export const METRICS_OPTOUT_COOKIE = 'cv-metrics-optout'

type AnalyticsChoice = 'accepted' | 'revoked'

// Not in TypeScript's built-in types yet.
type NavigatorWithGpc = Navigator & { globalPrivacyControl?: boolean }
type WindowWithDnt = Window & { doNotTrack?: string | null }

// getCookie throws on a badly encoded value. Treat that as "no cookie".
function readCookie(name: string): string | null {
  try {
    return getCookie(name)
  } catch {
    return null
  }
}

// Global Privacy Control: https://globalprivacycontrol.org
export function hasGlobalPrivacyControl(): boolean {
  return (navigator as NavigatorWithGpc).globalPrivacyControl === true
}

// Do Not Track. Older browsers report it as "yes" or on window instead.
export function hasDoNotTrack(): boolean {
  const value = navigator.doNotTrack ?? (window as WindowWithDnt).doNotTrack
  return value === '1' || value === 'yes'
}

export function hasMetricsOptOut(): boolean {
  return readCookie(METRICS_OPTOUT_COOKIE) === '1'
}

/**
 * True when the browser or the visitor's account says not to track them.
 * When this is true, the banner isn't shown and analytics never loads.
 */
export function isAnalyticsBlockedBySignal(): boolean {
  return hasGlobalPrivacyControl() || hasDoNotTrack() || hasMetricsOptOut()
}

/**
 * The analytics choice saved in Civic's cookie, or null when the visitor
 * hasn't chosen yet or the cookie can't be read. The cookie is JSON, for
 * example {"optionalCookies":{"analytics":"accepted"}, ...}.
 *
 * Civic saves the cookie a moment after a click, so read this on page load,
 * not straight after the visitor chooses (use Civic's callbacks for that).
 */
export function getStoredAnalyticsChoice(): AnalyticsChoice | null {
  const value = readCookie(CONSENT_COOKIE_NAME)
  if (!value) {
    return null
  }

  try {
    const choice = JSON.parse(value)?.optionalCookies?.[ANALYTICS_CATEGORY]
    return choice === 'accepted' || choice === 'revoked' ? choice : null
  } catch {
    return null
  }
}

/** The full decision rule: may analytics run on this page right now? */
export function isAnalyticsAllowed(): boolean {
  return (
    !isAnalyticsBlockedBySignal() && getStoredAnalyticsChoice() === 'accepted'
  )
}
