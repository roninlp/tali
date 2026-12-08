import { describe, expect, it } from 'vite-plus/test'
import {
  fromIp,
  jsonRequest,
  sessionWithHousehold,
  uniqueClientIp,
  WEB_ORIGIN,
  workerFetch,
  workerFetchFrom,
} from './support.js'

/**
 * CSRF defence in depth beside `SameSite=Lax`: a state-changing request whose
 * `Origin` names another host and is not on the CORS allowlist is refused at
 * the Worker edge, before any route runs. Requests without an `Origin`
 * (server-to-server, curl, the cron) pass.
 */

const CROSS_SITE = 'https://evil.example'

const registerInit = (): RequestInit =>
  fromIp(
    uniqueClientIp(),
    jsonRequest('POST', undefined, {
      email: `csrf-${crypto.randomUUID()}@example.com`,
      loginKey: 'a'.repeat(43),
      displayName: 'سی‌اس‌آراف',
      timeZone: 'UTC',
    }),
  )

const withOrigin = (init: RequestInit, origin: string): RequestInit => ({
  ...init,
  headers: { ...(init.headers as Record<string, string>), origin },
})

describe('Origin check on state-changing requests', () => {
  it('refuses a cross-site POST to every route family with the error envelope', async () => {
    const { session } = await sessionWithHousehold()
    const writes: ReadonlyArray<readonly [string, RequestInit]> = [
      ['/auth/register', registerInit()],
      ['/auth/logout', jsonRequest('POST', session.cookie)],
      [
        '/rpc',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/ndjson',
            cookie: session.cookie,
          },
          body: '',
        },
      ],
      ['/sync/push', jsonRequest('POST', session.cookie, { mutations: [] })],
    ]

    for (const [path, init] of writes) {
      const response = await workerFetch(path, withOrigin(init, CROSS_SITE))
      expect(response.status, path).toBe(403)
      expect(await response.json(), path).toMatchObject({
        error: { code: 'Forbidden', retryable: false },
      })
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
    }
  })

  it('refuses an opaque `null` origin', async () => {
    const response = await workerFetch(
      '/auth/register',
      withOrigin(registerInit(), 'null'),
    )
    expect(response.status).toBe(403)
  })

  it('serves a same-origin write, as the deployed web Worker forwards it', async () => {
    // The web Worker keeps the browser URL's host when it forwards `/api/*`
    // over the service binding, so Origin and request host agree.
    const origin = 'https://tali.test'
    const response = await workerFetchFrom(
      origin,
      '/auth/register',
      withOrigin(registerInit(), origin),
    )
    expect(response.status).toBe(201)
  })

  it('serves a write from the allowed dev origin', async () => {
    const response = await workerFetch(
      '/auth/register',
      withOrigin(registerInit(), WEB_ORIGIN),
    )
    expect(response.status).toBe(201)
    expect(response.headers.get('access-control-allow-origin')).toBe(WEB_ORIGIN)
  })

  it('serves a write without an Origin header', async () => {
    const response = await workerFetch('/auth/register', registerInit())
    expect(response.status).toBe(201)
  })

  it('leaves reads alone', async () => {
    const response = await workerFetch('/health', {
      headers: { origin: CROSS_SITE },
    })
    expect(response.status).toBe(200)
  })
})
