import * as fs from 'fs'
import * as path from 'path'

import { PRIVACY_NOTICE_UPDATED } from './config'
import { getCookieControlStrings } from './strings'

const FTL_PATH = path.join(
  __dirname,
  '../../../locales/common-voice/en/cookie-consent.ftl'
)

describe('getCookieControlStrings', () => {
  it('maps Fluent ids to Civic text keys', () => {
    const strings = getCookieControlStrings(
      { getString: (id: string) => id },
      '/en/privacy'
    )

    expect(strings.text.notifyTitle).toBe('cookie-consent-notify-title')
    expect(strings.text.accept).toBe('cookie-consent-accept-all')
    // Both "Reject All" buttons share one string
    expect(strings.text.reject).toBe('cookie-consent-reject-all')
    expect(strings.text.rejectSettings).toBe('cookie-consent-reject-all')
    expect(strings.analytics.label).toBe('cookie-consent-analytics-label')
  })

  it('links the statement to the privacy notice in the page language', () => {
    const strings = getCookieControlStrings(
      { getString: (id: string) => id },
      '/de/privacy'
    )

    expect(strings.statement).toEqual({
      description: 'cookie-consent-statement-description',
      name: 'cookie-consent-statement-name',
      url: '/de/privacy',
      updated: PRIVACY_NOTICE_UPDATED,
    })
  })

  it('maps the California (CCPA) text', () => {
    const strings = getCookieControlStrings(
      { getString: (id: string) => id },
      '/en/privacy'
    )

    expect(strings.ccpa).toEqual({
      title: 'cookie-consent-ccpa-title',
      description: 'cookie-consent-ccpa-description',
      name: 'cookie-consent-ccpa-more-info',
    })
  })

  it('only uses ids defined in the English .ftl file', () => {
    const defined = new Set(
      fs
        .readFileSync(FTL_PATH, 'utf8')
        .split('\n')
        .map(line => line.match(/^([a-z-]+) =/)?.[1])
        .filter(Boolean)
    )
    const used: string[] = []
    getCookieControlStrings(
      {
        getString: (id: string) => {
          used.push(id)
          return id
        },
      },
      '/en/privacy'
    )

    expect(used.filter(id => !defined.has(id))).toEqual([])
  })
})
