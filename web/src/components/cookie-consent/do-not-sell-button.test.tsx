import * as React from 'react'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import DoNotSellButton from './do-not-sell-button'
import { renderWithProviders } from '../../../test/render-with-providers'

describe('DoNotSellButton', () => {
  const original = process.env.COOKIE_CONTROL_API_KEY

  beforeEach(() => {
    process.env.COOKIE_CONTROL_API_KEY = 'test-key'
  })

  afterEach(() => {
    if (original === undefined) {
      delete process.env.COOKIE_CONTROL_API_KEY
    } else {
      process.env.COOKIE_CONTROL_API_KEY = original
    }
    delete window.CookieControl
  })

  it('is hidden when the banner is turned off', () => {
    delete process.env.COOKIE_CONTROL_API_KEY

    renderWithProviders(<DoNotSellButton />)

    expect(screen.queryByRole('button')).toBeNull()
  })

  it('rejects all optional cookies and opens the panel', () => {
    const open = jest.fn()
    const rejectAll = jest.fn()
    window.CookieControl = { open, rejectAll }

    renderWithProviders(<DoNotSellButton />)
    userEvent.click(screen.getByRole('button'))

    expect(open).toHaveBeenCalledTimes(1)
    expect(rejectAll).toHaveBeenCalledTimes(1)
    // Civic's panel shows the result, so no note of our own.
    expect(screen.getByRole('status').textContent).toBe('')
  })

  // Civic isn't on the page when a privacy signal is on, or when its script
  // is blocked. Google never loads without Civic, so analytics is off.
  it('says the visitor is opted out when Civic is not on the page', () => {
    renderWithProviders(<DoNotSellButton />)
    const status = screen.getByRole('status')
    expect(status.textContent).toBe('')

    userEvent.click(screen.getByRole('button'))

    expect(status.textContent).not.toBe('')
  })
})
