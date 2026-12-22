describe('consent-defaults.js', () => {
  afterEach(() => {
    delete window.gtag
    delete window.dataLayer
  })

  it('denies every kind of storage by default', () => {
    jest.isolateModules(() => {
      require('../../../consent/consent-defaults.js')
    })

    expect(typeof window.gtag).toBe('function')
    expect(window.dataLayer).toHaveLength(1)
    const [command, action, params] = Array.from(
      window.dataLayer[0] as ArrayLike<unknown>
    )
    expect(command).toBe('consent')
    expect(action).toBe('default')
    expect(params).toEqual({
      ad_storage: 'denied',
      analytics_storage: 'denied',
      functionality_storage: 'denied',
      personalization_storage: 'denied',
      security_storage: 'denied',
      ad_personalization: 'denied',
      ad_user_data: 'denied',
    })
  })
})
