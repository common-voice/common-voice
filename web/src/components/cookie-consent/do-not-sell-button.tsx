import * as React from 'react'
import { Localized } from '@fluent/react'

import { TextButton } from '../ui/ui'
import {
  getCookieControlApiKey,
  rejectAllAndOpenCookieControl,
} from './load-cookie-control'

/**
 * "Do Not Sell or Share My Personal Information" footer button, for US
 * state privacy laws. Sending visit data to Google Analytics can count as
 * "sharing" under those laws, so this turns analytics off.
 *
 * - Usually it rejects all optional cookies in Civic and opens the panel,
 *   so the visitor sees analytics switched off.
 * - When Civic isn't on the page, analytics is already off: Google only
 *   loads when Civic reports consent. That happens when a privacy signal is
 *   on (GPC, Do Not Track or the Mozilla accounts opt-out), or when the
 *   Civic script is blocked, for example by an ad blocker. The button then
 *   shows a short note saying the visitor is opted out.
 *
 * Hidden without a Civic API key, like the Cookie preferences button.
 * Analytics never loads then either.
 */
const DoNotSellButton = ({ className }: { className?: string }) => {
  const [showNotice, setShowNotice] = React.useState(false)

  if (!getCookieControlApiKey()) {
    return null
  }

  const handleClick = () => {
    if (!rejectAllAndOpenCookieControl()) {
      setShowNotice(true)
    }
  }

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
