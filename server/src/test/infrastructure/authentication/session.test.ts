import { Request, Response } from 'express'
import * as jwt from 'jsonwebtoken'
import { CommonVoiceConfig, getConfig } from '../../../config-helper'
import {
  applyMetricsOptOut,
  createSessionCookieOptions,
  logout,
  revokeAccessToken,
  signSessionToken,
} from '../../../infrastructure/authentication/session'

jest.mock('../../../config-helper')

const mockGetConfig = getConfig as jest.MockedFunction<typeof getConfig>

const DAY_MS = 24 * 60 * 60 * 1000

const fakeResponse = () =>
  ({
    cookie: jest.fn(),
    clearCookie: jest.fn(),
    redirect: jest.fn(),
  } as unknown as Response & {
    cookie: jest.Mock
    clearCookie: jest.Mock
    redirect: jest.Mock
  })

describe('session', () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue({
      ENVIRONMENT: 'stage',
      JWT_KEY: 'test-key',
      PROD: true,
    } as CommonVoiceConfig)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('signSessionToken', () => {
    it('signs a token for the client that expires after 30 days', () => {
      const token = signSessionToken('client-1', false)

      const payload = jwt.decode(token) as jwt.JwtPayload
      expect(payload).toMatchObject({
        sub: 'client-1',
        iss: 'https://commonvoice.allizom.org',
        aud: 'https://commonvoice.allizom.org',
        anonymous: false,
      })
      expect(payload.exp - payload.iat).toBe(30 * 24 * 60 * 60)
      expect(() => jwt.verify(token, 'test-key')).not.toThrow()
    })

    it('marks an anonymous client', () => {
      const payload = jwt.decode(signSessionToken('client-2', true))

      expect(payload).toMatchObject({ sub: 'client-2', anonymous: true })
    })
  })

  describe('createSessionCookieOptions', () => {
    it('keeps the cookie from scripts for as long as the token lives', () => {
      expect(createSessionCookieOptions()).toEqual({
        httpOnly: true,
        secure: true,
        maxAge: 30 * DAY_MS,
      })
    })

    it('lets the cookie travel over http outside production', () => {
      mockGetConfig.mockReturnValue({ PROD: false } as CommonVoiceConfig)

      expect(createSessionCookieOptions()).toMatchObject({ secure: false })
    })
  })

  describe('applyMetricsOptOut', () => {
    it('sets the opt-out cookie when the account turned metrics off', () => {
      const response = fakeResponse()

      applyMetricsOptOut(response, false)

      expect(response.cookie).toHaveBeenCalledTimes(1)
      expect(response.cookie).toHaveBeenCalledWith('cv-metrics-optout', '1', {
        httpOnly: false,
        sameSite: 'lax',
        secure: true,
        maxAge: 182 * DAY_MS,
      })
      expect(response.clearCookie).not.toHaveBeenCalled()
    })

    it('sets the opt-out cookie over http outside production', () => {
      mockGetConfig.mockReturnValue({ PROD: false } as CommonVoiceConfig)
      const response = fakeResponse()

      applyMetricsOptOut(response, false)

      expect(response.cookie).toHaveBeenCalledWith(
        'cv-metrics-optout',
        '1',
        expect.objectContaining({ secure: false })
      )
    })

    it('clears the opt-out cookie when the account allows metrics', () => {
      const response = fakeResponse()

      applyMetricsOptOut(response, true)

      expect(response.clearCookie).toHaveBeenCalledWith('cv-metrics-optout')
      expect(response.cookie).not.toHaveBeenCalled()
    })

    it.each([[undefined], ['false'], [null], [0]])(
      'changes nothing when the setting is %p',
      metricsEnabled => {
        const response = fakeResponse()

        applyMetricsOptOut(response, metricsEnabled)
        // The same response still takes a real answer afterwards.
        applyMetricsOptOut(response, true)

        expect(response.cookie).not.toHaveBeenCalled()
        expect(response.clearCookie).toHaveBeenCalledTimes(1)
      }
    )
  })

  describe('revokeAccessToken', () => {
    it('revokes the access token once', async () => {
      const client = { revoke: jest.fn().mockResolvedValue(undefined) }

      await revokeAccessToken(client, 'secret-token')

      expect(client.revoke).toHaveBeenCalledTimes(1)
      expect(client.revoke).toHaveBeenCalledWith('secret-token', 'access_token')
    })

    it.each([
      [
        'an error',
        Object.assign(new Error('invalid_token'), {
          form: { token: 'secret-token' },
        }),
        'invalid_token',
      ],
      ['a thrown value', 'secret-token', 'unknown error'],
    ])(
      'logs %s once without the token and never rejects',
      async (_kind, failure, logged) => {
        const warn = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => undefined)
        const client = { revoke: jest.fn().mockRejectedValue(failure) }

        await expect(
          revokeAccessToken(client, 'secret-token')
        ).resolves.toBeUndefined()

        expect(client.revoke).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0]).toContain(logged)
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token')
      }
    )
  })

  describe('logout', () => {
    const fakeRequest = (destroyError?: Error) => {
      const destroy = jest.fn((callback: (err?: Error) => void) =>
        callback(destroyError)
      )
      return {
        request: { session: { destroy } } as unknown as Request,
        destroy,
      }
    }

    // The Mozilla accounts opt-out outlives the sign-in, so it is kept.
    const expectSignedOut = (response: ReturnType<typeof fakeResponse>) => {
      expect(response.clearCookie.mock.calls.map(([name]) => name)).toEqual([
        'connect.sid',
        'mcv_session',
      ])
      expect(response.redirect).toHaveBeenCalledWith('/')
    }

    it('clears the cookies only once the server session is deleted', () => {
      let finishDestroy: (err?: Error) => void = () => undefined
      const destroy = jest.fn((callback: (err?: Error) => void) => {
        finishDestroy = callback
      })
      const request = { session: { destroy } } as unknown as Request
      const response = fakeResponse()

      logout(request, response)

      expect(destroy).toHaveBeenCalledTimes(1)
      expect(response.clearCookie).not.toHaveBeenCalled()
      expect(response.redirect).not.toHaveBeenCalled()

      finishDestroy()

      expectSignedOut(response)
    })

    it('still signs out when the session cannot be deleted', () => {
      const error = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined)
      const { request } = fakeRequest(new Error('store unreachable'))
      const response = fakeResponse()

      logout(request, response)

      expectSignedOut(response)
      expect(error).toHaveBeenCalledTimes(1)
      expect(error.mock.calls[0]).toContain('store unreachable')
    })
  })
})
