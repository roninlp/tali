import { Layer, String as Str, Tracer } from 'effect'
import { HttpMiddleware, HttpRouter, HttpServerResponse } from 'effect/http'
import { RpcServer, RpcSerialization } from 'effect/rpc'
import { D1Client } from '@effect/sql-d1'
import { ApiRpcs } from '@tali/rpc'
import {
  EventRepoLive,
  HabitEntryRepoLive,
  HabitRepoLive,
  OccasionRepoLive,
  NoteRepoLive,
  NoteSearchRepoLive,
  ProjectRepoLive,
  PushSubscriptionRepoLive,
  ReminderDispatchRepoLive,
  ReminderRepoLive,
  SyncRepoLive,
  TagRepoLive,
  TaskRepoLive,
} from '@tali/sql'
import { AuthServiceLive } from './auth-service.js'
import { AuthRoutes } from './auth-routes.js'
import { BudgetServiceLive } from './budget-service.js'
import {
  CaptureConfig,
  type CaptureConfigValue,
  ExtractorLive,
  captureConfigOf,
} from './capture-extractor.js'
import { CaptureServiceLive } from './capture-service.js'
import { RegistrationLimit } from './login-rate-limiter.js'
import { CalendarRoutes } from './calendar-routes.js'
import { CalendarServiceLive } from './calendar-service.js'
import { EventServiceLive } from './event-service.js'
import { HabitServiceLive } from './habit-service.js'
import { ListServiceLive } from './list-service.js'
import { NoteSearchRoutes } from './note-search-routes.js'
import { NoteSearchServiceLive } from './note-search-service.js'
import { NoteServiceLive } from './note-service.js'
import { OccasionServiceLive } from './occasion-service.js'
import { PreferencesRoutes } from './preferences-routes.js'
import { PreferencesServiceLive } from './preferences-service.js'
import { DevReminderRoutes } from './dev-reminder-routes.js'
import { PushConfig, PushGatewayLive, type VapidConfig } from '@tali/push'
import { PushRoutes } from './push-routes.js'
import { ReminderRoutes } from './reminder-routes.js'
import { ReminderServiceLive } from './reminder-service.js'
import { ReminderSweepLive } from './reminder-sweep.js'
import { RpcHandlers } from './rpc-handlers.js'
import { SyncRoutes } from './sync.js'
import { SyncServiceLive } from './sync-service.js'
import { TaskServiceLive } from './task-service.js'
import { TodayRoutes } from './today-routes.js'
import { TodayServiceLive } from './today-service.js'

/** Mount `POST /rpc` over plain HTTP (ndjson). */
export const RpcLayer = RpcServer.layerHttp({
  group: ApiRpcs,
  path: '/rpc',
  protocol: 'http',
  // A handler defect travels in the request's own Exit, encoded with the
  // group's redacted defect schema (`@tali/rpc`). The default "fatal defect"
  // channel serializes with the stock `Schema.Defect()` and would ship the
  // database message, cause and stack straight to the browser.
  disableFatalDefects: true,
}).pipe(Layer.provide(RpcHandlers), Layer.provide(RpcSerialization.layerNdjson))

/**
 * The service layers, grouped because `Layer.provide` merges at most 20
 * layers: the app now provides more services and repositories than that.
 */
const ServiceLayers = Layer.mergeAll(
  AuthServiceLive,
  PreferencesServiceLive,
  SyncServiceLive,
  ListServiceLive,
  TaskServiceLive,
  NoteServiceLive,
  NoteSearchServiceLive,
  TodayServiceLive,
  CalendarServiceLive,
  EventServiceLive,
  HabitServiceLive,
  ReminderServiceLive,
  OccasionServiceLive,
  BudgetServiceLive,
  PushGatewayLive,
  // Capture's service needs the Extractor; wire it here because sibling
  // layers in this merge are not auto-provided. The Extractor's CaptureConfig
  // comes from the outer app layer.
  CaptureServiceLive.pipe(Layer.provide(ExtractorLive)),
)

/** The aggregate repositories (each service also provides the ones it owns). */
const RepoLayers = Layer.mergeAll(
  NoteRepoLive,
  NoteSearchRepoLive,
  ProjectRepoLive,
  TagRepoLive,
  TaskRepoLive,
  EventRepoLive,
  HabitRepoLive,
  HabitEntryRepoLive,
  OccasionRepoLive,
  ReminderRepoLive,
  ReminderDispatchRepoLive,
  PushSubscriptionRepoLive,
  // The sweep reads the ledger directly and commits its outcome batch through
  // the same sync primitives, so it needs the repo (not just the service).
  SyncRepoLive,
)

export interface AppOptions {
  /** VAPID identity for dispatch and for `GET /push/vapid`; `null` disables push. */
  readonly vapid?: VapidConfig | null
  /**
   * Register the local-only sweep trigger (`POST /dev/reminders/sweep`).
   * `alchemy dev` sets this; a deploy never does (ADR-0005 §11).
   */
  readonly devRoutes?: boolean
  /**
   * The Capture model binding. Omitted in tests and non-capture environments;
   * the feature is inert until an API key is supplied.
   */
  readonly capture?: CaptureConfigValue
  /**
   * Registrations per IP per hour. Omitted in production and tests, which
   * keep the default; `alchemy dev` raises it because local requests share
   * one IP bucket.
   */
  readonly registrationLimit?: number
  /**
   * The tracing backend. Tests omit it, so no request span is created and the
   * in-memory default tracer is left untouched.
   */
  readonly tracer?: Tracer.Tracer
}

/** Name a server span by method and route path; never the query string. */
const serverSpanName = (request: {
  readonly method: string
  readonly url: string
}): string => {
  try {
    return `${request.method} ${new URL(request.url, 'http://localhost').pathname}`
  } catch {
    return request.method
  }
}

/**
 * The one D1 `SqlClient` configuration for the fetch handler and the crons:
 * camelCase in code, snake_case in the schema.
 */
export const d1Layer = (db: D1Database) =>
  D1Client.layer({
    db,
    transformQueryNames: Str.camelToSnake,
    transformResultNames: Str.snakeToCamel,
  })

/**
 * The full HTTP application layer: RPC + plain-HTTP sync + health.
 *
 * Requires `HttpRouter` (provided by `HttpRouter.toWebHandler`/`serve`) and
 * `SqlClient` (provided by {@link d1Layer}).
 *
 * Dev routes are *conditionally registered* rather than guarded at runtime, so
 * a deployed Worker has no `/dev/reminders/sweep` route at all.
 */
export const makeAppLayer = (options: AppOptions = {}) => {
  const app = Layer.mergeAll(
    HttpRouter.add('GET', '/health', HttpServerResponse.json({ ok: true })),
    SyncRoutes,
    AuthRoutes,
    PreferencesRoutes,
    TodayRoutes,
    CalendarRoutes,
    NoteSearchRoutes,
    PushRoutes,
    ReminderRoutes,
    RpcLayer,
  )
  const routes =
    options.devRoutes === true ? Layer.merge(app, DevReminderRoutes) : app
  const traced =
    options.tracer === undefined
      ? routes
      : Layer.mergeAll(
          routes,
          // Global middleware, so every route (RPC, sync, auth, health, dev) gets
          // one server span and continues the browser's traceparent.
          HttpRouter.middleware(HttpMiddleware.tracer, { global: true }),
          Layer.succeed(HttpMiddleware.SpanNameGenerator)(serverSpanName),
          Layer.succeed(Tracer.Tracer, options.tracer),
        )

  return traced.pipe(
    // The sweep runs inside the app so the local-only dev trigger can drive a
    // tick without a second Worker or a second D1 layer.
    Layer.provide(ReminderSweepLive.pipe(Layer.provide(ServiceLayers))),
    Layer.provide(ServiceLayers),
    Layer.provide(RepoLayers),
    Layer.provide(Layer.succeed(PushConfig, options.vapid ?? null)),
    Layer.provide(
      Layer.succeed(CaptureConfig, options.capture ?? captureConfigOf({})),
    ),
    Layer.provide(
      options.registrationLimit === undefined
        ? Layer.empty
        : Layer.succeed(RegistrationLimit, options.registrationLimit),
    ),
  )
}

/** The default app (tests and non-push environments). */
export const AppLayer = makeAppLayer()
