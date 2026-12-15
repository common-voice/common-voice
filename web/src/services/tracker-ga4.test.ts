import { isAnalyticsAllowed } from './analytics-consent'
import { trackGtag } from './tracker-ga4'

// test/mock-tracker-ga.ts mocks trackGtag for every test. Use the real one here.
jest.unmock('./tracker-ga4')

jest.mock('./analytics-consent', () => ({
  isAnalyticsAllowed: jest.fn(),
}))

const mockIsAnalyticsAllowed = isAnalyticsAllowed as jest.Mock

describe('trackGtag', () => {
  const gtagMock = jest.fn()

  beforeEach(() => {
    ;(global as unknown as { gtag: jest.Mock }).gtag = gtagMock
  })

  afterEach(() => {
    gtagMock.mockReset()
    mockIsAnalyticsAllowed.mockReset()
    delete (global as unknown as { gtag?: jest.Mock }).gtag
  })

  it('sends the event when analytics is allowed', () => {
    mockIsAnalyticsAllowed.mockReturnValue(true)

    trackGtag('vote-yes', { locale: 'en' })

    expect(gtagMock).toHaveBeenCalledWith('event', 'vote-yes', {
      locale: 'en',
    })
  })

  it('does nothing when analytics is not allowed', () => {
    mockIsAnalyticsAllowed.mockReturnValue(false)

    trackGtag('vote-yes')

    expect(gtagMock).not.toHaveBeenCalled()
  })

  it("doesn't throw when gtag was never loaded", () => {
    mockIsAnalyticsAllowed.mockReturnValue(false)
    delete (global as unknown as { gtag?: jest.Mock }).gtag

    expect(() => trackGtag('vote-yes')).not.toThrow()
  })

  it("doesn't throw when analytics is allowed but gtag is missing", () => {
    mockIsAnalyticsAllowed.mockReturnValue(true)
    delete (global as unknown as { gtag?: jest.Mock }).gtag

    expect(() => trackGtag('vote-yes')).not.toThrow()
  })
})
