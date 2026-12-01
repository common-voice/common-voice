import * as React from 'react'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import DoNotSellButton, { NOTICE_AFTER_RELOAD_KEY } from './do-not-sell-button'
import { areGoogleTagsLoaded } from './google-tags'
import { renderWithProviders } from '../../../test/render-with-providers'

// google-tags.test.ts covers the real check. Here each test picks the answer.
jest.mock('./google-tags', () => ({ areGoogleTagsLoaded: jest.fn() }))
const mockAreGoogleTagsLoaded = areGoogleTagsLoaded as jest.Mock

describe('DoNotSellButton', () => {
  const original = process.env.COOKIE_CONTROL_API_KEY

  beforeEach(() => {
    process.env.COOKIE_CONTROL_API_KEY = 'test-key'
    mockAreGoogleTagsLoaded.mockReturnValue(false)
  })

  afterEach(() => {
    if (original === undefined) {
      delete process.env.COOKIE_CONTROL_API_KEY
    } else {
      process.env.COOKIE_CONTROL_API_KEY = original
    }
    delete window.CookieControl
    sessionStorage.clear()
    mockAreGoogleTagsLoaded.mockReset()
  })

  const notice = () => screen.getByRole('status').textContent

  it('is hidden when the banner is turned off', () => {
    delete process.env.COOKIE_CONTROL_API_KEY

    renderWithProviders(<DoNotSellButton />)

    expect(screen.queryByRole('button')).toBeNull()
  })

  it('rejects all optional cookies and confirms with a note', () => {
    const rejectAll = jest.fn()
    window.CookieControl = { rejectAll }

    renderWithProviders(<DoNotSellButton />)
    expect(notice()).toBe('')

    userEvent.click(screen.getByRole('button'))

    expect(rejectAll).toHaveBeenCalledTimes(1)
    expect(notice()).not.toBe('')
  })

  // Civic isn't on the page when a privacy signal is on, or when its script
  // is blocked. Google never loads without Civic, so analytics is off.
  it('confirms with a note when Civic is not on the page', () => {
    renderWithProviders(<DoNotSellButton />)

    userEvent.click(screen.getByRole('button'))

    expect(notice()).not.toBe('')
  })

  describe('when rejecting reloads the page', () => {
    beforeEach(() => {
      mockAreGoogleTagsLoaded.mockReturnValue(true)
    })

    it('remembers the note before rejecting', () => {
      const rejectAll = jest.fn(() => {
        expect(sessionStorage.getItem(NOTICE_AFTER_RELOAD_KEY)).toBe('1')
      })
      window.CookieControl = { rejectAll }

      renderWithProviders(<DoNotSellButton />)
      userEvent.click(screen.getByRole('button'))

      expect(rejectAll).toHaveBeenCalledTimes(1)
    })

    it('shows the note once after the reload', () => {
      sessionStorage.setItem(NOTICE_AFTER_RELOAD_KEY, '1')

      renderWithProviders(<DoNotSellButton />)

      expect(notice()).not.toBe('')
      expect(sessionStorage.getItem(NOTICE_AFTER_RELOAD_KEY)).toBeNull()
    })
  })

  it('does not remember the note when no reload will happen', () => {
    window.CookieControl = { rejectAll: jest.fn() }

    renderWithProviders(<DoNotSellButton />)
    userEvent.click(screen.getByRole('button'))

    expect(sessionStorage.getItem(NOTICE_AFTER_RELOAD_KEY)).toBeNull()
  })
})
