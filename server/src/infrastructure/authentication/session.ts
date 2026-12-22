import { METRICS_OPTOUT_COOKIE } from 'common'
import { CookieOptions, Request, Response } from 'express'
import * as jwt from 'jsonwebtoken'
import { BaseClient } from 'openid-client'
import { getConfig } from '../../config-helper'
import { COMMON_VOICE_DOMAIN_MAP } from './authentication'

const DAY_IN_SECONDS = 24 * 60 * 60

/** How long a session token lives, in seconds (30 days). */
const SESSION_TOKEN_TTL = 30 * DAY_IN_SECONDS

/** Max age of the session cookies in milliseconds: the token's lifetime. */
export const COOKIE_MAX_AGE_30_DAYS = SESSION_TOKEN_TTL * 1000

/** Max age of the metrics opt-out cookie in milliseconds (about 6 months). */
const METRICS_OPTOUT_MAX_AGE = 182 * DAY_IN_SECONDS * 1000

/** The claims of an mcv_session token for one client. */
function createJwtPayload(
  clientId: string,
  anonymous: boolean
): { sub: string; iss: string; aud: string; anonymous: boolean } {
  const { ENVIRONMENT } = getConfig()
  return {
    iss: COMMON_VOICE_DOMAIN_MAP[ENVIRONMENT],
    aud: COMMON_VOICE_DOMAIN_MAP[ENVIRONMENT],
    sub: clientId,
    anonymous,
  }
}

/** Signs an mcv_session token that expires after SESSION_TOKEN_TTL. */
export function signSessionToken(clientId: string, anonymous: boolean): string {
  return jwt.sign(createJwtPayload(clientId, anonymous), getConfig().JWT_KEY, {
    expiresIn: SESSION_TOKEN_TTL,
  })
}

/** Cookie options for mcv_session: out of reach of scripts, as long as the token. */
export function createSessionCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: getConfig().PROD,
    maxAge: COOKIE_MAX_AGE_30_DAYS,
  }
}

/**
 * Follows the "metricsEnabled" setting of the visitor's Mozilla account:
 * false sets the cookie that turns analytics off in the web app, true clears
 * it. Any other value, a missing one included, changes nothing.
 */
export function applyMetricsOptOut(
  response: Response,
  metricsEnabled: unknown
): void {
  if (metricsEnabled === false) {
    response.cookie(METRICS_OPTOUT_COOKIE, '1', {
      // The web app reads it, so scripts must see it.
      httpOnly: false,
      sameSite: 'lax',
      secure: getConfig().PROD,
      maxAge: METRICS_OPTOUT_MAX_AGE,
    })
  } else if (metricsEnabled === true) {
    response.clearCookie(METRICS_OPTOUT_COOKIE)
  }
}

/**
 * Revokes a Mozilla accounts access token once it is no longer needed.
 * Never rejects: a failure is logged, without the token, and sign-in goes on.
 */
export async function revokeAccessToken(
  client: Pick<BaseClient, 'revoke'>,
  accessToken: string
): Promise<void> {
  try {
    await client.revoke(accessToken, 'access_token')
  } catch (err) {
    console.warn(
      '[auth] token revoke failed:',
      err instanceof Error ? err.message : 'unknown error'
    )
  }
}

/**
 * Signs the visitor out: deletes the server session, then clears the session
 * cookies and goes to the home page, also when the delete fails. The metrics
 * opt-out cookie stays: it follows the Mozilla account, not the sign-in.
 */
export function logout(request: Request, response: Response): void {
  request.session.destroy(err => {
    if (err) {
      console.error(
        '[auth] session destroy failed:',
        err instanceof Error ? err.message : err
      )
    }
    response.clearCookie('connect.sid')
    response.clearCookie('mcv_session')
    response.redirect('/')
  })
}
