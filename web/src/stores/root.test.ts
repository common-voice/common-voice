import { Flags } from './flags'

describe('root store, saving the user to storage', () => {
  const realLocalStorage = window.localStorage

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: realLocalStorage,
    })
    jest.restoreAllMocks()
  })

  it('still notifies every listener when the storage write fails', async () => {
    // Reads work, but writing the user throws, as on a full storage quota.
    const quotaError = new Error('QuotaExceededError')
    const failingStorage = new Proxy(
      {
        getItem: (): string | null => null,
        removeItem: (): void => undefined,
      },
      {
        set: () => {
          throw quotaError
        },
      }
    )
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: failingStorage,
    })
    const consoleError = jest.spyOn(console, 'error').mockImplementation()

    // The store is built when its module loads, so load it after the stub.
    jest.resetModules()
    const { default: store } = await import('./root')
    const listener = jest.fn()
    store.subscribe(listener)

    const flags: Flags.State = {
      messageOverwrites: {},
      showAccountConversionModal: true,
    }
    expect(() => store.dispatch(Flags.actions.set(flags))).not.toThrow()

    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getState().flags.showAccountConversionModal).toBe(true)
    expect(consoleError).toHaveBeenCalledWith(
      'failed saving user to storage',
      quotaError
    )
  })
})
