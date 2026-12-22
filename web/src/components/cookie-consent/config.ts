/*
 * Civic Cookie Control configuration for the Common Voice cookie consent banner.
 * Docs: https://cookiecontrol.com/docs/v9/
 *
 * Google tags start with consent denied (web/consent/consent-defaults.js) and
 * are only added to the page after analytics is accepted (google-tags.ts). The
 * analytics category below grants or revokes Consent Mode's analytics_storage
 * when the visitor chooses.
 *
 * Spontaneous Speech is served on the same host and shares the consent cookie:
 * keep the cookie lists and category names in step with it.
 */

import {
  ANALYTICS_CATEGORY,
  CONSENT_COOKIE_NAME,
  isAnalyticsBlockedBySignal,
  METRICS_OPTOUT_COOKIE,
  OTHER_SITES_CONSENT_COOKIE,
} from '../../services/analytics-consent'
import { loadGoogleTags, unloadGoogleTags } from './google-tags'

export const COOKIE_CONTROL_SCRIPT_URL =
  'https://cc.cdn.civiccomputing.com/9/cookieControl-9.x.min.js'

export const COOKIE_CONTROL_PRODUCT = 'PRO_MULTISITE'

type ConsentState = 'granted' | 'denied'

type ConsentParams = Partial<Record<'analytics_storage', ConsentState>>

export type OptionalCookieCategory = {
  name: string
  label: string
  description: string
  cookies: string[]
  onAccept: () => void
  onRevoke: () => void
}

// Civic's `text` keys that the banner shows. The values come from Fluent
// (see strings.ts), so they follow the page language.
export type CookieControlText = {
  notifyTitle: string
  notifyDescription: string
  accept: string
  reject: string
  settings: string
  title: string
  intro: string
  acceptSettings: string
  rejectSettings: string
  necessaryTitle: string
  necessaryDescription: string
  on: string
  off: string
  closeLabel: string
  landmark: string
}

type CategoryText = {
  label: string
  description: string
}

// Civic's link to the privacy notice, shown in the preference panel as
// "{description} {name}", with the name as the link text.
export type CookieControlStatement = {
  description: string
  name: string
  url: string
  updated: string
}

/**
 * When the privacy notice last changed, as DD/MM/YYYY. This is the
 * "Effective" date at the top of common_voice_privacy_notice.md in
 * https://github.com/mozilla/legal-docs.
 *
 * Civic needs it in exactly this format. Without it, Civic silently drops
 * the privacy link, and changing the banner language then throws.
 *
 * It also decides who is asked again: visitors who made their choice
 * before this date see the banner again. So only change it when the
 * privacy notice changes and everyone should choose again.
 */
export const PRIVACY_NOTICE_UPDATED = '31/10/2025'

/** How many days Civic keeps the visitor's choice (about 6 months). */
const CONSENT_COOKIE_EXPIRY_DAYS = 182

export type CookieControlStrings = {
  text: CookieControlText
  analytics: CategoryText
  statement: CookieControlStatement
  // Shown to California visitors only (see buildText)
  doNotSell: string
}

export type CookieControlBranding = {
  fontFamily: string
  fontColor: string
  fontSizeTitle: string
  fontSizeHeaders: string
  fontSize: string
  backgroundColor: string
  acceptText: string
  acceptBackground: string
  rejectText: string
  rejectBackground: string
  toggleText: string
  toggleBackground: string
  toggleColor: string
  removeAbout: boolean
}

export type CookieControlConfig = {
  apiKey: string
  product: string
  initialState: 'open' | 'closed' | 'notify' | 'top' | 'box'
  theme: 'light' | 'dark'
  layout: 'slideout' | 'popup'
  position: 'left' | 'right'
  closeStyle: 'icon' | 'labelled' | 'button'
  settingsStyle: 'button' | 'link'
  notifyDismissButton: boolean
  toggleType: 'slider' | 'checkbox'
  logConsent: boolean
  consentCookieExpiry: number
  ccCookie: string
  subDomains: boolean
  branding: CookieControlBranding
  text: CookieControlText
  statement: CookieControlStatement
  accessibility: {
    highlightFocus: boolean
    outline: boolean
    overlay: boolean
  }
  necessaryCookies: string[]
  optionalCookies: OptionalCookieCategory[]
}

// Colours from the ICV-76 design (Figma "Cookie Control Banner on
// commonvoice.mozilla.org").
export const BANNER_COLORS = {
  violet: '#4e00d4', // banner and panel background
  gray0: '#ffffff', // text and toggle knob
  gray1000: '#161616', // button background and toggle label
  apricot: '#ff944a', // toggle track
}

export const BRANDING: CookieControlBranding = {
  fontFamily: '"Mozilla Text", "Open Sans", sans-serif',
  fontColor: BANNER_COLORS.gray0,
  fontSizeTitle: '1.125rem', // 18px
  fontSizeHeaders: '1rem', // 16px
  fontSize: '1rem', // 16px
  backgroundColor: BANNER_COLORS.violet,
  acceptText: BANNER_COLORS.gray0,
  acceptBackground: BANNER_COLORS.gray1000,
  rejectText: BANNER_COLORS.gray0,
  rejectBackground: BANNER_COLORS.gray1000,
  toggleText: BANNER_COLORS.gray1000,
  toggleBackground: BANNER_COLORS.apricot,
  toggleColor: BANNER_COLORS.gray0,
  removeAbout: false,
}

// gtag is defined by consent-defaults.js before any Google tag loads.
export function updateGoogleConsent(params: ConsentParams): void {
  if (typeof window.gtag === 'function') {
    window.gtag('consent', 'update', params)
  }
}

// Cookies the site needs to work. Civic never deletes these.
// Civic's own consent cookie (CONSENT_COOKIE_NAME) is handled by Civic itself.
export const NECESSARY_COOKIES = [
  // Common Voice
  'mcv_session', // login session (server/src/auth-router.ts)
  'connect.sid', // express-session id used during login
  'mcv_features', // feature flags (FEATURES_COOKIE in common/constants.ts)
  'mcv_dismissed_announcements', // dismissed announcement banners
  METRICS_OPTOUT_COOKIE, // Mozilla accounts "do not collect data", set at sign-in
  // Fundraise Up donation widget
  'fundraiseup_cid',
  'fundraiseup_func',
  // Stripe, used by the Fundraise Up donation form
  '__stripe_mid',
  '__stripe_sid',
  'm',
  // hCaptcha and Cloudflare, which protect the donation form from bots
  'hmt_id',
  '__cf_bm',
  '__cflb',
  // Other mozilla.org sites' Civic consent cookie. Civic deletes unlisted
  // cookies on every parent domain, .mozilla.org included, so without this a
  // visit here would erase the choice a visitor made on foundation.mozilla.org.
  OTHER_SITES_CONSENT_COOKIE,
]

export const ANALYTICS_COOKIES = [
  // Google Analytics 4
  '_ga',
  '_ga_*',
  // Legacy Universal Analytics (analytics.js)
  '_gid',
  '_gat',
  '_gat_*',
  '__utma',
  '__utmb',
  '__utmc',
  '__utmt',
  '__utmz',
  // Fundraise Up statistics
  'fundraiseup_stat',
]

// Analytics is the only optional category: the site sets no advertising
// cookies, and Google's ad signals stay denied (consent-defaults.js).
export function buildOptionalCookies(
  strings: CookieControlStrings
): OptionalCookieCategory[] {
  return [
    {
      name: ANALYTICS_CATEGORY,
      ...strings.analytics,
      cookies: ANALYTICS_COOKIES,
      onAccept: () => {
        // A privacy signal that turned on after the page loaded still wins:
        // nothing is granted or loaded.
        if (isAnalyticsBlockedBySignal()) {
          return
        }
        // Grant first, so the tags start with consent already given.
        updateGoogleConsent({ analytics_storage: 'granted' })
        loadGoogleTags()
      },
      onRevoke: () => {
        // Deny first, so Google stops collecting while the reload waits.
        updateGoogleConsent({ analytics_storage: 'denied' })
        unloadGoogleTags()
      },
    },
  ]
}

/**
 * The banner text. California visitors see "Do Not Sell or Share My
 * Personal Information" as the banner's settings link and the panel title.
 * The banner stays opt-in for them too: only the wording changes, not
 * Civic's mode. (Civic's own CCPA mode turns analytics on by default.)
 */
export function buildText(
  strings: CookieControlStrings,
  inCalifornia: boolean
): CookieControlText {
  if (!inCalifornia) {
    return strings.text
  }
  return {
    ...strings.text,
    settings: strings.doNotSell,
    title: strings.doNotSell,
  }
}

export function buildCookieControlConfig(
  apiKey: string,
  strings: CookieControlStrings,
  inCalifornia = false
): CookieControlConfig {
  return {
    apiKey,
    product: COOKIE_CONTROL_PRODUCT,
    // "notify" shows a bar at the bottom of the page until the visitor chooses.
    initialState: 'notify',
    theme: 'dark',
    // Preference panel slides in from the right, as in the design.
    layout: 'slideout',
    position: 'right',
    closeStyle: 'icon',
    settingsStyle: 'link',
    notifyDismissButton: true,
    toggleType: 'slider',
    // Civic would otherwise send every choice, Reject included, to its server.
    logConsent: false,
    consentCookieExpiry: CONSENT_COOKIE_EXPIRY_DAYS,
    // Our own cookie name, so other mozilla.org sites' choices aren't read
    // here (see CONSENT_COOKIE_NAME).
    ccCookie: CONSENT_COOKIE_NAME,
    // Save the cookie on commonvoice.mozilla.org only. Civic's default saves
    // it on .mozilla.org, where every other mozilla.org site could read it.
    // Spontaneous Speech is on the same host, so it still shares the cookie.
    subDomains: false,
    branding: BRANDING,
    text: buildText(strings, inCalifornia),
    statement: strings.statement,
    accessibility: {
      highlightFocus: true,
      outline: true,
      // The page stays usable while the bar is open (no dark overlay).
      overlay: false,
    },
    necessaryCookies: NECESSARY_COOKIES,
    optionalCookies: buildOptionalCookies(strings),
  }
}
