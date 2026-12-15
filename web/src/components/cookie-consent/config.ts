/*
 * Civic Cookie Control configuration for the Common Voice cookie consent banner.
 * Docs: https://cookiecontrol.com/docs/v9/
 *
 * Mirrors the Mozilla Foundation setup (foundation.mozilla.org PR #16161):
 * Google tags start with consent denied (see web/consent/consent-defaults.js)
 * and the optional categories below grant or revoke it through Google Consent
 * Mode when the visitor makes a choice. On top of that, the Google tags
 * themselves are only added to the page after analytics is accepted
 * (see google-tags.ts).
 *
 * Keep the cookie lists and category names in sync with Spontaneous Speech,
 * which is served on the same domain and shares the consent cookie.
 */

import {
  ANALYTICS_CATEGORY,
  CONSENT_COOKIE_NAME,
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
  cornerButton: string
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

// Text for Civic's CCPA mode, which California visitors get (see
// load-cookie-control.ts). Same approach as foundation.mozilla.org.
export type CcpaText = {
  title: string
  description: string
  name: string
}

export type CookieControlStrings = {
  text: CookieControlText
  analytics: CategoryText
  statement: CookieControlStatement
  ccpa: CcpaText
}

// Civic's ccpaConfig. Civic quietly falls back to GDPR mode if any field is
// missing.
export type CookieControlCcpaConfig = {
  name: string
  description: string
  url: string
  rejectButton: string
  updated: string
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
  ccCookie: string
  subDomains: boolean
  mode: 'gdpr' | 'ccpa'
  ccpaConfig?: CookieControlCcpaConfig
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
// commonvoice.mozilla.org"). Common Voice has no matching CSS variables yet.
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
  // Fundraise Up donation widget, same as foundation.mozilla.org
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
  // Google's NID (set by Google Pay in the donation form) is left out on
  // purpose: it isn't necessary, and as a google.com cookie Civic can't
  // remove it. foundation.mozilla.org doesn't list it either.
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
  // Fundraise Up statistics, same as foundation.mozilla.org
  'fundraiseup_stat',
]

// There is no marketing category: a Civic scan of the site found no
// advertising cookies. Google's ad signals stay denied (consent-defaults.js).
export function buildOptionalCookies(
  strings: CookieControlStrings
): OptionalCookieCategory[] {
  return [
    {
      name: ANALYTICS_CATEGORY,
      ...strings.analytics,
      cookies: ANALYTICS_COOKIES,
      onAccept: () => {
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
 * The banner text. In CCPA mode the panel is titled "Do Not Sell or Share
 * My Personal Information" and the intro is left out, as on
 * foundation.mozilla.org: Civic shows the CCPA description instead.
 */
export function buildText(
  strings: CookieControlStrings,
  withinCcpa: boolean
): CookieControlText {
  if (!withinCcpa) {
    return strings.text
  }
  return {
    ...strings.text,
    title: strings.ccpa.title,
    settings: strings.ccpa.title,
    intro: '',
  }
}

// Links to the same privacy notice as the GDPR panel.
export function buildCcpaConfig(
  strings: CookieControlStrings
): CookieControlCcpaConfig {
  return {
    name: strings.ccpa.name,
    description: strings.ccpa.description,
    url: strings.statement.url,
    rejectButton: strings.text.reject,
    updated: PRIVACY_NOTICE_UPDATED,
  }
}

/**
 * @param withinCcpa true for California visitors. They get Civic's CCPA
 *   mode: analytics is on until they opt out. Everyone else gets GDPR mode:
 *   analytics is off until they accept.
 */
export function buildCookieControlConfig(
  apiKey: string,
  strings: CookieControlStrings,
  withinCcpa = false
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
    logConsent: true,
    // Our own cookie name, so other mozilla.org sites' choices aren't read
    // here (see CONSENT_COOKIE_NAME).
    ccCookie: CONSENT_COOKIE_NAME,
    // Save the cookie on commonvoice.mozilla.org only. Civic's default saves
    // it on .mozilla.org, where every other mozilla.org site could read it.
    // Spontaneous Speech is on the same host, so it still shares the cookie.
    subDomains: false,
    mode: withinCcpa ? 'ccpa' : 'gdpr',
    ...(withinCcpa && { ccpaConfig: buildCcpaConfig(strings) }),
    branding: BRANDING,
    text: buildText(strings, withinCcpa),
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
