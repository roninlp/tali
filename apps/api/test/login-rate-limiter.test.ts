import { describe, expect, it } from 'vite-plus/test'
import { Effect, Layer } from 'effect'
import {
  LOGIN_MAX_FAILURES_PER_EMAIL,
  LoginRateLimiter,
  LoginRateLimiterLive,
  REGISTRATION_MAX_PER_IP,
  RegistrationLimit,
  registrationLimitOf,
} from '../src/login-rate-limiter.js'
import { makeServiceHarness } from './harness.js'

/**
 * The login limiter (ADR-0001) over the real migration chain.
 *
 * The upsert lives behind `@tali/sql`'s fixed-window factory; these cases pin
 * the externally visible behavior the auth routes depend on: five failures
 * pass, the sixth carries a Retry-After, a success clears the window, and an
 * expired window starts a fresh count. The per-email day window bounds
 * guessing spread over many IPs, and registration has its own per-IP window.
 */

const makeHarness = (registrationLimit?: number) =>
  makeServiceHarness(
    ({ d1 }) =>
      LoginRateLimiterLive.pipe(
        Layer.provide(
          registrationLimit === undefined
            ? Layer.empty
            : Layer.succeed(RegistrationLimit, registrationLimit),
        ),
        Layer.provide(d1),
      ),
    LoginRateLimiter,
  )

const EMAIL = 'user@example.com'
const IP = '203.0.113.7'
/** The email+IP bucket's row key. */
const KEY = `${EMAIL}|${IP}`

const failuresOf = (h: ReturnType<typeof makeHarness>): number =>
  (
    h.db
      .prepare('SELECT failures FROM login_attempts WHERE key = ?')
      .get(KEY) as { readonly failures: number }
  ).failures

describe('LoginRateLimiter', () => {
  it('allows five failures and limits the sixth with a Retry-After', async () => {
    const h = makeHarness()

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const status = await h.svc(limiter => limiter.consume(EMAIL, IP))
      expect(status.limited).toBe(false)
    }

    const limited = await h.svc(limiter => limiter.consume(EMAIL, IP))
    expect(limited.limited).toBe(true)
    // Inside the 15-minute window and never the "0" the route would echo.
    expect(limited.retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(limited.retryAfterSeconds).toBeLessThanOrEqual(15 * 60)
    expect(failuresOf(h)).toBe(6)
  })

  it('clears the window so a success does not linger', async () => {
    const h = makeHarness()

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await h.svc(limiter => limiter.consume(EMAIL, IP))
    }
    await h.svc(limiter => limiter.clear(EMAIL, IP))

    const status = await h.svc(limiter => limiter.consume(EMAIL, IP))
    expect(status.limited).toBe(false)
    expect(failuresOf(h)).toBe(1)
  })

  it('resets a stale window instead of accumulating it', async () => {
    const h = makeHarness()

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await h.svc(limiter => limiter.consume(EMAIL, IP))
    }
    // Two windows out of date: the next attempt must start a fresh count.
    h.db
      .prepare('UPDATE login_attempts SET window_start = window_start - ?')
      .run(2 * 15 * 60 * 1000)

    const status = await h.svc(limiter => limiter.consume(EMAIL, IP))
    expect(status.limited).toBe(false)
    expect(failuresOf(h)).toBe(1)
  })

  it('limits one email across many IPs once the day window is spent', async () => {
    const h = makeHarness()

    // Four attempts per address stays under every email+IP window.
    for (
      let attempt = 0;
      attempt < LOGIN_MAX_FAILURES_PER_EMAIL;
      attempt += 1
    ) {
      const status = await h.svc(limiter =>
        limiter.consume(EMAIL, `198.51.100.${Math.floor(attempt / 4)}`),
      )
      expect(status.limited).toBe(false)
    }

    const limited = await h.svc(limiter =>
      limiter.consume(EMAIL, '192.0.2.200'),
    )
    expect(limited.limited).toBe(true)
    expect(limited.retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(limited.retryAfterSeconds).toBeLessThanOrEqual(24 * 60 * 60)

    // Another email from the same fresh address is unaffected.
    const other = await h.svc(limiter =>
      limiter.consume('other@example.com', '192.0.2.200'),
    )
    expect(other.limited).toBe(false)
  })

  it('does not charge the email window for an attempt the email+IP window refused', async () => {
    const h = makeHarness()

    for (let attempt = 0; attempt < 10; attempt += 1) {
      await h.svc(limiter => limiter.consume(EMAIL, IP))
    }

    const perEmail = h.db
      .prepare('SELECT failures FROM login_attempts WHERE key = ?')
      .get(`email:${EMAIL}`) as { readonly failures: number }
    expect(perEmail.failures).toBe(5)
  })

  it('allows five registrations per IP per hour and limits the sixth', async () => {
    const h = makeHarness()

    for (let attempt = 0; attempt < REGISTRATION_MAX_PER_IP; attempt += 1) {
      const status = await h.svc(limiter => limiter.consumeRegistration(IP))
      expect(status.limited).toBe(false)
    }

    const limited = await h.svc(limiter => limiter.consumeRegistration(IP))
    expect(limited.limited).toBe(true)
    expect(limited.retryAfterSeconds).toBeLessThanOrEqual(60 * 60)

    const elsewhere = await h.svc(limiter =>
      limiter.consumeRegistration('192.0.2.1'),
    )
    expect(elsewhere.limited).toBe(false)
  })

  it('takes the registration limit from config', async () => {
    const h = makeHarness(2)

    const statuses = await h.svc(limiter =>
      Effect.forEach([1, 2, 3], () => limiter.consumeRegistration(IP)),
    )
    expect(statuses.map(status => status.limited)).toEqual([false, false, true])
    expect(registrationLimitOf(undefined)).toBe(REGISTRATION_MAX_PER_IP)
    expect(registrationLimitOf('1000')).toBe(1000)
    expect(registrationLimitOf('-1')).toBe(REGISTRATION_MAX_PER_IP)
  })
})
