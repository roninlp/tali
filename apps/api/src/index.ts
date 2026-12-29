import { Layer } from 'effect'
import { HttpRouter } from 'effect/http'
import { CRON } from '@tali/config'
import { d1Layer, makeAppLayer } from './http-layer.js'
import { makeCloudflareTracer } from './cloudflare-tracer.js'
import { captureConfigOf } from './capture-extractor.js'
import { runD1Backup, verifyD1Backup } from './d1-backup.js'
import { vapidConfigOf } from '@tali/push'
import type { DeliveryBatch } from './reminder-sweep.js'
import {
  runReminderDelivery,
  runReminderSweep,
} from './reminder-sweep-runner.js'
import { runTrashPurge } from './trash-purge-runner.js'
import { registrationLimitOf } from './login-rate-limiter.js'

/**
 * Cloudflare Worker entrypoint.
 *
 * Builds one D1 layer per request (D1 has no connection pool — the binding is
 * cheap) and serves the Effect HTTP app (RPC + auth + sync) as a Web fetch
 * handler. The layer maps snake_case columns ↔ camelCase model fields so
 * `SqlModel` repositories and hand-written `SELECT *` queries agree on names.
 *
 * Cross-origin dev: the web app runs on :3001 and this Worker on :8787, so the
 * response carries CORS headers with credentials (the session cookie). That
 * allowlist is *only* active when the Worker itself is serving a local request
 * (or `WEB_ORIGIN` names an explicit origin); a deployed Worker never echoes a
 * localhost origin. In production the Worker is reverse-proxied on the web
 * origin and CORS is inert.
 */
interface Env {
  DB: D1Database
  REMINDER_DELIVERIES?: Queue<DeliveryBatch>
  /** Explicit web origin allowed to call the API cross-origin. Overrides the dev fallback. */
  WEB_ORIGIN?: string
  /** VAPID identity (RFC 8292). The private key is a secret binding. */
  VAPID_PRIVATE_KEY?: string
  VAPID_PUBLIC_KEY?: string
  VAPID_SUBJECT?: string
  /** `1` only when the stack was started by `alchemy dev` (#61's sweep trigger). */
  DEV_ROUTES?: string
  /** Durable backup target (R2); declared in `infra/alchemy.run.ts` (#85). */
  BACKUP_BUCKET?: R2Bucket
  /** Logical database name recorded in each backup manifest. */
  BACKUP_DATABASE_NAME?: string
  /** Nightly backup retention window in days, as an Alchemy var binding. */
  BACKUP_RETENTION_DAYS?: string
  /** Capture model credentials (ADR-0012 §7). A secret binding. */
  OPENCODE_API_KEY?: string
  /** The OpenCode Go OpenAI-compatible root; defaults in code. */
  CAPTURE_BASE_URL?: string
  /** The paid model id the Worker uses; defaults in code. */
  CAPTURE_MODEL?: string
  /** Global Dissect runs per UTC day across all users; defaults in code. */
  CAPTURE_DAILY_BUDGET?: string
  /** Registrations per IP per hour; only `alchemy dev` sets it. */
  REGISTRATION_MAX_PER_HOUR?: string
}

/**
 * Cron expressions declared on this Worker in `infra/alchemy.run.ts`.
 *
 * Both sides import them from `@tali/config`, because `scheduled()` receives
 * only the fired expression string: the reminder sweep is every minute
 * (ADR-0005). Hourly cleanup, nightly backup and independent verification
 * each have a separate invocation budget.
 *
 * They stay module-local on purpose: `alchemy dev` registers a Worker's named
 * exports as entrypoints, and any non-handler export makes workerd refuse to
 * start it ("Incorrect type for map entry"). Tests read them from
 * `@tali/config` instead.
 */
const PURGE_CRON = CRON.purge
const BACKUP_CRON = CRON.backup

/** The Vite dev server's origin. `127.0.0.1` is deliberately absent: it is a
 * different site from `localhost` for cookies (`SameSite=Lax`), so a page
 * served there could never send the session anyway. */
const DEV_ORIGIN = 'http://localhost:3001'

/** Is this Worker itself serving a local dev request? */
const isLocalRequest = (request: Request): boolean => {
  const hostname = new URL(request.url).hostname
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

const allowedOrigin = (request: Request, env: Env): string | undefined => {
  const origin = request.headers.get('Origin')
  if (origin === null) return undefined
  const allowed =
    env.WEB_ORIGIN !== undefined
      ? [env.WEB_ORIGIN]
      : isLocalRequest(request)
        ? [DEV_ORIGIN]
        : []
  return allowed.includes(origin) ? origin : undefined
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * CSRF defence in depth beside `SameSite=Lax`, for every route (`/rpc` and
 * `/sync` included): a write whose `Origin` names another host and is not on
 * the CORS allowlist is refused. In production the web Worker forwards
 * `/api/*` with the browser's own URL, so a same-origin write passes on the
 * host match; in dev the allowlist admits the Vite origin. A request without
 * an `Origin` (server-to-server, curl, the cron) passes.
 */
const isCrossSiteWrite = (
  request: Request,
  allowed: string | undefined,
): boolean => {
  const origin = request.headers.get('Origin')
  if (origin === null || allowed !== undefined) return false
  if (!STATE_CHANGING_METHODS.has(request.method)) return false
  // An opaque `null` origin does not parse, so it never matches.
  return URL.parse(origin)?.host !== new URL(request.url).host
}

/** The shared error envelope (`http-envelope.ts`), outside the router. */
const crossSiteRefusal = (): Response =>
  Response.json(
    {
      error: {
        code: 'Forbidden',
        message: 'Cross-site request refused',
        retryable: false,
        details: {},
      },
    },
    { status: 403, headers: { 'cache-control': 'no-store' } },
  )

const corsHeaders = (origin: string): Record<string, string> => ({
  'access-control-allow-origin': origin,
  'access-control-allow-credentials': 'true',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  // Effect's HTTP client adds B3/trace propagation headers to requests, and the
  // RPC transport posts ndjson; both must pass the browser's preflight.
  // `if-none-match` is not a CORS-safelisted request header, so a cross-origin
  // `/today` revalidation carrying the stored ETag needs it allowed explicitly.
  'access-control-allow-headers':
    'content-type, authorization, traceparent, b3, if-none-match',
  // `etag` is not a CORS-safelisted response header either: without this the
  // browser hands `fetch` a null ETag on the :3001 → :8787 dev split and the
  // dashboard silently never revalidates (200 every time, no 304).
  'access-control-expose-headers': 'etag',
  'access-control-max-age': '600',
})

const preflightResponse = (origin: string): Response => {
  const headers = new Headers(corsHeaders(origin))
  headers.append('vary', 'origin')
  return new Response(null, { status: 204, headers })
}

const withCors = (response: Response, origin: string): Response => {
  // Clone so the (possibly streaming) body survives; `Set-Cookie` is kept.
  const out = new Response(response.body, response)
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    out.headers.set(key, value)
  }
  out.headers.append('vary', 'origin')
  return out
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    // Built before the first await so it captures this invocation's Cloudflare
    // trace context; see `cloudflare-tracer.ts`.
    const tracer = await makeCloudflareTracer()
    const origin = allowedOrigin(request, env)

    // Browser preflight: answer before the router sees it.
    if (
      request.method === 'OPTIONS' &&
      request.headers.has('access-control-request-method')
    ) {
      return origin === undefined
        ? new Response(null, { status: 403 })
        : preflightResponse(origin)
    }

    if (isCrossSiteWrite(request, origin)) return crossSiteRefusal()

    const app = makeAppLayer({
      vapid: vapidConfigOf(env),
      // `alchemy dev` sets this; a deployed Worker has no such binding, so the
      // local sweep trigger is not registered at all (ADR-0005 §11).
      devRoutes: env.DEV_ROUTES === '1',
      // A missing key leaves the feature inert with a typed error at call
      // time; it never prevents the Worker (or its layer) from building.
      capture: captureConfigOf(env),
      registrationLimit: registrationLimitOf(env.REGISTRATION_MAX_PER_HOUR),
      tracer,
    }).pipe(Layer.provide(d1Layer(env.DB)))
    const { handler, dispose } = HttpRouter.toWebHandler(app, {
      disableLogger: true,
    })
    try {
      const response = await handler(request)
      return origin === undefined ? response : withCors(response, origin)
    } finally {
      await dispose()
    }
  },

  async queue(batch: MessageBatch<DeliveryBatch>, env: Env): Promise<void> {
    // Infrastructure sets batchSize=1. Preserve the fetch budget if the
    // consumer is temporarily misconfigured during a deployment.
    const [message, ...extra] = batch.messages
    for (const other of extra) other.retry()
    if (!message) return
    const now = new Date().toISOString()
    const result = await runReminderDelivery(env, message.body, now)
    console.log(
      JSON.stringify({ event: 'reminder.delivery', at: now, ...result }),
    )
    message.ack()
  },

  /**
   * Scheduled entry point.
   *
   * Four cron expressions share this Worker:
   *
   * - `* * * * *` — the reminder sweep (ticket #61; ADR-0005). The clock is
   *   `controller.scheduledTime`, the nominal minute boundary, never
   *   `Date.now()`: two invocations for the same minute compute the same
   *   window and converge on the same claim. The sweep is a catch-up query, so
   *   a late, skipped or repeated tick loses nothing.
   * - `17 * * * *` — the trash purge (ticket #85): hard-delete tombstones older
   *   than the 30-day retention window together with their feed/search rows.
   * - `47 3 * * *` — the nightly D1 backup (ticket #85): dump to R2 and apply
   *   the retention window. It is a separate invocation from the purge so each
   *   job stays inside D1's per-invocation query ceiling.
   *
   * - `23 4 * * *` — verify the R2 bytes against today's manifest.
   *
   * Purge and backup opt out of immediate retries. Verification failures
   * reject the scheduled event so monitoring can detect a missed backup.
   */
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const now = new Date(controller.scheduledTime).toISOString()

    if (controller.cron === PURGE_CRON) {
      controller.noRetry()
      ctx.waitUntil(
        runTrashPurge(env, now)
          .then(result => {
            console.log(JSON.stringify({ event: 'trash.purge', ...result }))
          })
          .catch((error: unknown) => {
            console.error(
              JSON.stringify({
                event: 'trash.purge.failed',
                at: now,
                message: error instanceof Error ? error.message : String(error),
              }),
            )
          }),
      )
      return
    }

    if (controller.cron === CRON.verifyBackup) {
      ctx.waitUntil(
        verifyD1Backup(env, now).then(
          result =>
            console.log(
              JSON.stringify({ event: 'd1.backup.verified', ...result }),
            ),
          (error: unknown) => {
            console.error(
              JSON.stringify({
                event: 'd1.backup.verification_failed',
                at: now,
                reason: error instanceof Error ? error.message : 'unknown',
              }),
            )
            throw error
          },
        ),
      )
      return
    }

    if (controller.cron === BACKUP_CRON) {
      controller.noRetry()
      ctx.waitUntil(
        runD1Backup(env, now)
          .then(result => {
            console.log(JSON.stringify({ event: 'd1.backup', ...result }))
          })
          .catch((error: unknown) => {
            console.error(
              JSON.stringify({
                event: 'd1.backup.failed',
                at: now,
                message: error instanceof Error ? error.message : String(error),
              }),
            )
          }),
      )
      return
    }

    // Every other trigger (including an `undefined` cron from a local
    // invocation) keeps the pre-#85 reminder behaviour.
    ctx.waitUntil(
      runReminderSweep(env, now)
        .then(result => {
          console.log(
            JSON.stringify({ event: 'reminder.sweep', at: now, ...result }),
          )
        })
        .catch((error: unknown) => {
          console.error(
            JSON.stringify({
              event: 'reminder.sweep.failed',
              at: now,
              message: error instanceof Error ? error.message : String(error),
            }),
          )
        }),
    )
  },
}
