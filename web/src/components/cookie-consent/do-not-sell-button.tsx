import * as React from 'react'
import { Localized } from '@fluent/react'

import {
  safeSessionStorageGet,
  safeSessionStorageRemove,
  safeSessionStorageSet,
} from '../../utility'
import { TextButton } from '../ui/ui'
import { areGoogleTagsLoaded } from './google-tags'
import {
  getCookieControlApiKey,
  rejectAllCookieControl,
} from './load-cookie-control'

// Remembers, for this tab only, to show the note again after the reload
// that rejecting can cause. If storage is unavailable (some private
// windows), the note just isn't shown after the reload.
export const NOTICE_AFTER_RELOAD_KEY = 'cv-do-not-sell-notice'

function takeNoticeFromReload(): boolean {
  const remembered = safeSessionStorageGet(NOTICE_AFTER_RELOAD_KEY) === '1'
  safeSessionStorageRemove(NOTICE_AFTER_RELOAD_KEY)
  return remembered
}

/**
 * "Do Not Sell or Share My Personal Information" footer button, for US
 * state privacy laws. Sending visit data to Google Analytics can count as
 * "sharing" under those laws, so this turns analytics off in one click.
 *
 * A click rejects all optional cookies in Civic, then shows a short note
 * confirming the visitor is opted out. Civic closes its own panel when
 * rejecting, so it can't show the result itself.
 *
 * - If the Google tags were loaded, rejecting reloads the page to remove
 *   them. The note is remembered for this tab and shown again after it.
 * - If Civic is still loading, the reject and the note wait until it has
 *   loaded, so a visitor who accepted earlier doesn't get Google loaded
 *   after the note says they're opted out.
 * - If Civic isn't coming, analytics is already off: Google only loads
 *   when Civic reports consent. That happens when a privacy signal is on
 *   (GPC, Do Not Track or the Mozilla accounts opt-out), or when the Civic
 *   script is blocked, for example by an ad blocker. The note is shown
 *   straight away.
 *
 * Hidden without a Civic API key, like the Cookie preferences button.
 * Analytics never loads then either.
 */
const DoNotSellButton = ({ className }: { className?: string }) => {
  const [showNotice, setShowNotice] = React.useState(false)

  React.useEffect(() => {
    if (takeNoticeFromReload()) {
      setShowNotice(true)
    }
  }, [])

  if (!getCookieControlApiKey()) {
    return null
  }

  // Runs just before Civic rejects, which can be a moment after the click
  // if Civic is still loading. Checked then, because rejecting can start
  // the reload.
  const confirmOptOut = () => {
    if (areGoogleTagsLoaded()) {
      safeSessionStorageSet(NOTICE_AFTER_RELOAD_KEY, '1')
    }
    setShowNotice(true)
  }

  const handleClick = () => rejectAllCookieControl(confirmOptOut)

  return (
    <>
      <Localized id="cookie-consent-do-not-sell-link">
        <TextButton className={className} onClick={handleClick} />
      </Localized>
      {/* A status region, so screen readers read the note when it appears.
          It stays on the page (empty) so the announcement is reliable. */}
      <p role="status" className="do-not-sell-notice">
        {showNotice && (
          <Localized id="cookie-consent-do-not-sell-notice">
            <span />
          </Localized>
        )}
      </p>
    </>
  )
}

export default DoNotSellButton
