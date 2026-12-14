import { describe, expect, it } from 'vite-plus/test'
import { env } from 'cloudflare:workers'
import {
  createHousehold,
  fromIp,
  jsonRequest,
  LOGIN_KEY,
  register,
  SESSION_COOKIE,
  sessionCookieOf,
  sessionWithHousehold,
  uniqueClientIp,
  workerFetch,
  workerFetchFrom,
} from './support.js'

/**
 * `/auth/*` and `/household*` over the real Worker.
 *
 * Service-direct tests already prove the credential and household logic. What
 * only this layer can prove is the HTTP contract: status codes, the error
 * envelope, and the session cookie the browser depends on.
 */

interface ErrorEnvelope {
  readonly error: { readonly code: string; readonly retryable?: boolean }
}

/** The cookie's `Max-Age` in seconds, or `NaN` when the attribute is absent. */
const maxAgeOf = (setCookie: string | undefined): number =>
  Number(/max-age=(\d+)/i.exec(setCookie ?? '')?.[1])

/** The stored expiry — the row the hot path used to rewrite on every request. */
const expiresAtOf = async (userId: string): Promise<string | null> => {
  const row = await env.DB.prepare(
    'SELECT expires_at FROM sessions WHERE user_id = ?',
  )
    .bind(userId)
    .first<{ readonly expires_at: string }>()
  return row?.expires_at ?? null
}

const setExpiresAt = (userId: string, expiresAt: string): Promise<unknown> =>
  env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE user_id = ?')
    .bind(expiresAt, userId)
    .run()

describe('POST /auth/register', () => {
  it('mints an HTTP-only session cookie alongside the created user', async () => {
    const response = await workerFetch(
      '/auth/register',
      fromIp(
        uniqueClientIp(),
        jsonRequest('POST', undefined, {
          email: 'cookie@example.com',
          loginKey: LOGIN_KEY,
          displayName: 'کوکی',
          timeZone: 'Asia/Tehran',
        }),
      ),
    )

    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('no-store')

    const setCookie = response.headers.getSetCookie()
    const session = setCookie.find(value =>
      value.startsWith(`${SESSION_COOKIE}=`),
    )
    expect(session).toBeDefined()
    expect(session).toMatch(/httponly/i)
    expect(session).toMatch(/samesite=lax/i)
    expect(session).toMatch(/path=\//i)
    expect(maxAgeOf(session)).toBeGreaterThan(0)

    const body = (await response.json()) as {
      readonly user: { readonly id: string; readonly displayName: string }
      readonly householdId: null
    }
    expect(body.user.displayName).toBe('کوکی')
    expect(body.householdId).toBeNull()
  })

  it('marks the session cookie Secure for an https origin but not for localhost', async () => {
    // The deployed web Worker forwards the browser's https URL, so production
    // requests carry https; a localhost request must keep working over http.
    const secure = await workerFetchFrom(
      'https://tali.example',
      '/auth/register',
      fromIp(
        uniqueClientIp(),
        jsonRequest('POST', undefined, {
          email: `secure-${crypto.randomUUID()}@example.com`,
          loginKey: LOGIN_KEY,
          displayName: 'امن',
          timeZone: 'UTC',
        }),
      ),
    )
    const secureCookie = secure.headers
      .getSetCookie()
      .find(value => value.startsWith(`${SESSION_COOKIE}=`))
    expect(secure.status).toBe(201)
    expect(secureCookie).toMatch(/;\s*secure/i)

    const local = await workerFetch(
      '/auth/register',
      fromIp(
        uniqueClientIp(),
        jsonRequest('POST', undefined, {
          email: `local-${crypto.randomUUID()}@example.com`,
          loginKey: LOGIN_KEY,
          displayName: 'محلی',
          timeZone: 'UTC',
        }),
      ),
    )
    const localCookie = local.headers
      .getSetCookie()
      .find(value => value.startsWith(`${SESSION_COOKIE}=`))
    expect(local.status).toBe(201)
    expect(localCookie).not.toMatch(/;\s*secure/i)
  })

  it('answers a duplicate email with the 409 error envelope', async () => {
    const email = 'duplicate@example.com'
    await register(email)

    const response = await workerFetch(
      '/auth/register',
      fromIp(
        uniqueClientIp(),
        jsonRequest('POST', undefined, {
          email,
          loginKey: LOGIN_KEY,
          displayName: 'دوباره',
          timeZone: 'UTC',
        }),
      ),
    )

    expect(response.status).toBe(409)
    expect(await response.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'EmailAlreadyRegistered', retryable: false },
    })
  })
})

describe('registration limit', () => {
  const registerFrom = (ip: string) =>
    workerFetch(
      '/auth/register',
      fromIp(
        ip,
        jsonRequest('POST', undefined, {
          email: `limit-${crypto.randomUUID()}@example.com`,
          loginKey: LOGIN_KEY,
          displayName: 'سقف',
          timeZone: 'UTC',
        }),
      ),
    )

  it('answers the sixth registration from one IP in an hour with the 429 envelope', async () => {
    const ip = '198.51.100.9'
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await registerFrom(ip)).status).toBe(201)
    }

    const limited = await registerFrom(ip)

    expect(limited.status).toBe(429)
    const retryAfter = Number(limited.headers.get('retry-after'))
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThanOrEqual(60 * 60)
    expect(await limited.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'RateLimited', retryable: true },
    })
    expect(sessionCookieOf(limited)).toBeUndefined()

    // Another address is unaffected.
    expect((await registerFrom('198.51.100.10')).status).toBe(201)
  })
})

describe('GET /auth/me', () => {
  it("resolves the cookie's session without writing or re-stamping a fresh one", async () => {
    const session = await register()
    const before = await expiresAtOf(session.userId)
    expect(before).not.toBeNull()

    const first = await workerFetch('/auth/me', {
      headers: { cookie: session.cookie },
    })
    const second = await workerFetch('/auth/me', {
      headers: { cookie: session.cookie },
    })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    // Regression: the old hot path extended the row (a D1 write) and re-stamped
    // the cookie on every call. A healthy session must leave both untouched.
    expect(sessionCookieOf(first)).toBeUndefined()
    expect(sessionCookieOf(second)).toBeUndefined()
    expect(await expiresAtOf(session.userId)).toBe(before)

    const body = (await second.json()) as {
      readonly user: { readonly id: string }
      readonly householdId: null
    }
    expect(body.user.id).toBe(session.userId)
    expect(body.householdId).toBeNull()
  })

  it('does not extend a session that is not close to expiry', async () => {
    const session = await register()
    // 20 days left: well above the 7-day renewal threshold, and a fixed value
    // so the old per-request `extend` would be visible no matter how fast the
    // two calls run.
    const pinned = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString()
    await setExpiresAt(session.userId, pinned)

    await workerFetch('/auth/me', { headers: { cookie: session.cookie } })
    const second = await workerFetch('/auth/me', {
      headers: { cookie: session.cookie },
    })

    expect(second.status).toBe(200)
    expect(await expiresAtOf(session.userId)).toBe(pinned)
    expect(sessionCookieOf(second)).toBeUndefined()
  })

  it('slides the row and re-stamps the cookie when the session is close to expiry', async () => {
    const session = await register()
    await setExpiresAt(
      session.userId,
      new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    )

    const response = await workerFetch('/auth/me', {
      headers: { cookie: session.cookie },
    })
    expect(response.status).toBe(200)

    const renewedAt = await expiresAtOf(session.userId)
    if (renewedAt === null) throw new Error('session row disappeared')
    expect(Date.parse(renewedAt)).toBeGreaterThan(
      Date.now() + 29 * 24 * 60 * 60 * 1000,
    )

    const setCookie = response.headers
      .getSetCookie()
      .find(value => value.startsWith(`${SESSION_COOKIE}=`))
    expect(setCookie).toBeDefined()
    // Same token (no rotation), full TTL again.
    expect(sessionCookieOf(response)).toBe(session.cookie)
    expect(maxAgeOf(setCookie)).toBe(30 * 24 * 60 * 60)
  })

  it('rejects and deletes an expired session', async () => {
    const session = await register()
    await setExpiresAt(
      session.userId,
      new Date(Date.now() - 60 * 1000).toISOString(),
    )

    const response = await workerFetch('/auth/me', {
      headers: { cookie: session.cookie },
    })

    expect(response.status).toBe(401)
    expect(await response.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'Unauthorized' },
    })
    expect(await expiresAtOf(session.userId)).toBeNull()
  })

  it('rejects a malformed expiry instead of accepting it forever', async () => {
    const session = await register()
    await setExpiresAt(session.userId, 'not-a-date')

    const response = await workerFetch('/auth/me', {
      headers: { cookie: session.cookie },
    })

    expect(response.status).toBe(401)
    expect(await expiresAtOf(session.userId)).toBeNull()
  })

  it('is 401 without a session cookie', async () => {
    const response = await workerFetch('/auth/me')
    expect(response.status).toBe(401)
    expect(await response.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'Unauthorized' },
    })
  })
})

describe('POST /auth/login', () => {
  it('mints a session cookie for the right login key', async () => {
    const registered = await register()
    const response = await workerFetch(
      '/auth/login',
      jsonRequest('POST', undefined, {
        email: registered.email,
        loginKey: LOGIN_KEY,
      }),
    )

    expect(response.status).toBe(200)
    const header = response.headers
      .getSetCookie()
      .find(value => value.startsWith(`${SESSION_COOKIE}=`))
    expect(maxAgeOf(header)).toBeGreaterThan(0)
    const cookie = sessionCookieOf(response)
    if (cookie === undefined)
      throw new Error('login did not mint a session cookie')
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=`))

    const me = await workerFetch('/auth/me', { headers: { cookie } })
    expect(me.status).toBe(200)
    expect(
      ((await me.json()) as { readonly user: { readonly id: string } }).user.id,
    ).toBe(registered.userId)
  })

  it('rejects a wrong login key without leaking which field failed', async () => {
    const session = await register()
    const response = await workerFetch(
      '/auth/login',
      jsonRequest('POST', undefined, {
        email: session.email,
        loginKey: 'b'.repeat(43),
      }),
    )

    expect(response.status).toBe(401)
    expect(await response.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'InvalidCredentials' },
    })
  })
})

describe('POST /auth/login per-email limit', () => {
  it('refuses an email whose day window is spent, from a fresh IP, with the same 429', async () => {
    const registered = await register()
    const dayMs = 24 * 60 * 60 * 1000
    // Fifty attempts from other addresses already landed today.
    await env.DB.prepare(
      'INSERT INTO login_attempts (key, window_start, failures) VALUES (?, ?, ?)',
    )
      .bind(
        `email:${registered.email}`,
        Math.floor(Date.now() / dayMs) * dayMs,
        50,
      )
      .run()

    const response = await workerFetch(
      '/auth/login',
      fromIp(
        '203.0.113.99',
        jsonRequest('POST', undefined, {
          email: registered.email,
          loginKey: LOGIN_KEY,
        }),
      ),
    )

    // Even the right key: the limiter answers before any comparison, with the
    // envelope the email+IP window uses.
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).not.toBeNull()
    expect(await response.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'RateLimited', retryable: true },
    })
  })
})

describe('POST /auth/change-password', () => {
  const NEW_LOGIN_KEY = 'c'.repeat(43)

  const loginWith = (email: string, loginKey: string) =>
    workerFetch(
      '/auth/login',
      jsonRequest('POST', undefined, { email, loginKey }),
    )

  const meStatus = async (cookie: string): Promise<number> =>
    (await workerFetch('/auth/me', { headers: { cookie } })).status

  it('swaps the login key, revokes the other sessions and keeps the caller signed in', async () => {
    const caller = await register()
    const other = sessionCookieOf(await loginWith(caller.email, LOGIN_KEY))
    if (other === undefined) throw new Error('second login minted no cookie')
    expect(await meStatus(other)).toBe(200)

    const response = await workerFetch(
      '/auth/change-password',
      jsonRequest('POST', caller.cookie, {
        currentLoginKey: LOGIN_KEY,
        newLoginKey: NEW_LOGIN_KEY,
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    // The caller's own session survives; the other device is signed out.
    expect(await meStatus(caller.cookie)).toBe(200)
    expect(await meStatus(other)).toBe(401)
    // Only the new key logs in now.
    expect((await loginWith(caller.email, LOGIN_KEY)).status).toBe(401)
    expect((await loginWith(caller.email, NEW_LOGIN_KEY)).status).toBe(200)
  })

  it('keeps the key and every session when the current key is wrong', async () => {
    const caller = await register()
    const other = sessionCookieOf(await loginWith(caller.email, LOGIN_KEY))
    if (other === undefined) throw new Error('second login minted no cookie')

    const response = await workerFetch(
      '/auth/change-password',
      jsonRequest('POST', caller.cookie, {
        currentLoginKey: 'b'.repeat(43),
        newLoginKey: NEW_LOGIN_KEY,
      }),
    )

    expect(response.status).toBe(401)
    expect(await response.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'InvalidCredentials' },
    })
    expect(await meStatus(other)).toBe(200)
    expect((await loginWith(caller.email, LOGIN_KEY)).status).toBe(200)
  })

  it('is 401 without a session', async () => {
    const response = await workerFetch(
      '/auth/change-password',
      jsonRequest('POST', undefined, {
        currentLoginKey: LOGIN_KEY,
        newLoginKey: NEW_LOGIN_KEY,
      }),
    )
    expect(response.status).toBe(401)
  })
})

describe('POST /auth/logout', () => {
  it('expires the session cookie', async () => {
    const session = await register()
    const response = await workerFetch('/auth/logout', {
      method: 'POST',
      headers: { cookie: session.cookie },
    })

    expect(response.status).toBe(200)
    const expired = response.headers
      .getSetCookie()
      .find(value => value.startsWith(`${SESSION_COOKIE}=`))
    expect(expired).toMatch(/max-age=0/i)

    // The clearing cookie carries the same attributes as the one it replaces,
    // including `Secure` when the request is https.
    const secure = await workerFetchFrom(
      'https://tali.example',
      '/auth/logout',
      {
        method: 'POST',
        headers: { cookie: session.cookie },
      },
    )
    const expiredSecure = secure.headers
      .getSetCookie()
      .find(value => value.startsWith(`${SESSION_COOKIE}=`))
    expect(expiredSecure).toMatch(/max-age=0/i)
    expect(expiredSecure).toMatch(/;\s*secure/i)
  })
})

describe('household routes', () => {
  it('creates a household and lets a second account join by invite', async () => {
    const owner = await register('owner@example.com')
    const household = await createHousehold(owner, 'خانهٔ ما')
    expect(household.inviteCode.length).toBeGreaterThan(0)

    const partner = await register('partner@example.com')
    const join = await workerFetch(
      '/household/join',
      jsonRequest('POST', partner.cookie, { inviteCode: household.inviteCode }),
    )

    expect(join.status).toBe(200)
    const body = (await join.json()) as {
      readonly household: { readonly id: string }
    }
    expect(body.household.id).toBe(household.id)

    // A fresh session is already at full TTL, so the join does not re-stamp it.
    expect(sessionCookieOf(join)).toBeUndefined()
  })

  it('renews the row and the cookie together when a mutation runs near expiry', async () => {
    const owner = await register()
    const household = await createHousehold(owner, 'خانهٔ نزدیک انقضا')
    const partner = await register()
    await setExpiresAt(
      partner.userId,
      new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    )

    const join = await workerFetch(
      '/household/join',
      jsonRequest('POST', partner.cookie, { inviteCode: household.inviteCode }),
    )

    expect(join.status).toBe(200)
    const renewedAt = await expiresAtOf(partner.userId)
    if (renewedAt === null) throw new Error('session row disappeared')
    expect(Date.parse(renewedAt)).toBeGreaterThan(
      Date.now() + 29 * 24 * 60 * 60 * 1000,
    )
    // The response must carry the same token with a fresh 30-day max-age.
    expect(sessionCookieOf(join)).toBe(partner.cookie)
  })

  it('rejects an unknown invite code with the InviteInvalid envelope', async () => {
    const stranger = await register('stranger@example.com')
    const response = await workerFetch(
      '/household/join',
      jsonRequest('POST', stranger.cookie, { inviteCode: 'not-a-real-invite' }),
    )

    expect(response.status).toBe(404)
    expect(await response.json<ErrorEnvelope>()).toMatchObject({
      error: { code: 'InviteInvalid' },
    })
  })

  it('refuses a household create without a session', async () => {
    const response = await workerFetch('/household', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'بی‌صاحب' }),
    })
    expect(response.status).toBe(401)
  })

  it('reports the household on the session context', async () => {
    const { session, household } = await sessionWithHousehold()

    const response = await workerFetch('/auth/me', {
      headers: { cookie: session.cookie },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      readonly householdId: string | null
    }
    expect(body.householdId).toBe(household.id)
  })
})
