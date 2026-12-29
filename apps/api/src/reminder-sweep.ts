import { Context, Effect, Layer } from 'effect'
import { SqlError } from 'effect/sql'
import {
  DEFAULT_NOTIFICATION_SNOOZE_MINUTES,
  REMINDER_KIND_LABELS,
  type LocalDate,
  type PushOutcome,
  type ReminderDispatch,
  type ReminderDispatchId,
  type ReminderId,
  type UserId,
  normalizeInstant,
} from '@tali/domain'
import {
  SWEEP_HORIZON_MS,
  SWEEP_MAX_ATTEMPTS,
} from '@tali/domain/reminder-policy'
import type { PushSubscription } from '@tali/domain'
import { PushSubscriptionRepo, ReminderDispatchRepo, SyncRepo } from '@tali/sql'
import { pushTopic, pushTtlSeconds } from '@tali/push'
import { PushGateway } from '@tali/push'
import { OccasionService } from './occasion-service.js'
import { ReminderService, type ReminderServiceApi } from './reminder-service.js'

/**
 * The per-minute reminder sweep (ticket #61; ADR-0005).
 *
 * The sweep is a **catch-up query, not a scheduler**: each tick
 *
 * 0. materialises due occasion advance reminders (#59/#74's production trigger),
 * 1. claims a page of live reminders whose `fire_at <= scheduledTime` in one batch
 *    (policy at claim, inside `ReminderService.claimMany` — quiet hours and the
 *    medication tier are never re-evaluated here), then
 * 2. delivers a bounded group and queues eligible overflow by ID, and
 * 3. publishes the outcomes in one batch.
 *
 * The ledger row is the mutex: the claim INSERT + `fire_at` CAS is one atomic
 * batch, so overlapping, repeated or late ticks converge on one row. The
 * outcome cannot share that batch (D1 `batch()` cannot branch on an earlier
 * statement) — a crash between push and outcome leaves `pending`, and the next
 * tick retries it. That is at-most-one *claim*, not at-most-once delivery:
 * `Topic` + the service worker `tag` coalesce the rare duplicate.
 *
 * Each invocation has a fixed device budget. The cron sends the first group
 * directly and publishes the remaining ids in bounded groups. Queue delivery
 * always re-reads the ledger. A failed publish leaves ordinary owed rows.
 */
export const SWEEP_MAX_DISPATCHES = 100
export const SWEEP_MAX_FETCHES = 10

/** No user content, endpoints or keys leave the database in a queue message. */
export interface DeliveryBatch {
  readonly tick: string
  readonly dispatchIds: ReadonlyArray<string>
}

export type PublishDeliveries = (
  batches: ReadonlyArray<DeliveryBatch>,
) => Promise<void>

/**
 * Occasion creation uses the normal service write path and a separate
 * budget. The indexed projection leaves unfinished work due for the next tick.
 */
export const SWEEP_MAX_OCCASION_CREATES = 1
/**
 * Days of slack before/after the tick's UTC date for the materialise window.
 *
 * The back window is a week so a multi-day outage (or the first deploy of this
 * ticket) still materialises the missed advance reminders: they are created with
 * a past `fire_at`, claimed on the next tick and expired into the inbox instead
 * of never existing (ADR-0005 §4/§7 — never silently dropped). The forward day
 * covers zones ahead of UTC. The window costs the same two reads either way.
 */
const OCCASION_WINDOW_BACK_DAYS = 7
const OCCASION_WINDOW_FORWARD_DAYS = 1

const DAY_MS = 24 * 60 * 60 * 1000

const shiftDay = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10)

/**
 * The local-date window whose advance reminders this tick must materialise.
 *
 * `#59`/`#74` leaves the production trigger to this ticket: the sweep is the
 * only thing that runs when no browser is open, so it must create the advance
 * reminder rows before claiming them. The window is anchored on the tick's
 * nominal instant and padded both ways: forward for time zones ahead of UTC (a
 * reminder due "today" can already be yesterday in UTC), and backwards so a
 * multi-day outage still materialises the missed reminder and lands it in the
 * inbox instead of never creating it (ADR-0005 §4/§7 — never silently dropped).
 */
export const occasionWindow = (
  now: string,
): { readonly from: LocalDate; readonly to: LocalDate } => {
  const today = new Date(now).toISOString().slice(0, 10)
  return {
    from: shiftDay(today, -OCCASION_WINDOW_BACK_DAYS) as LocalDate,
    to: shiftDay(today, OCCASION_WINDOW_FORWARD_DAYS) as LocalDate,
  }
}

export interface SweepResult {
  /** Fires this tick claimed (the unique ledger key is the mutex). */
  readonly claimed: number
  /** Dispatches this tick attempted to push. */
  readonly pushed: number
  readonly accepted: number
  readonly failed: number
  readonly expired: number
  /** Dead endpoints removed after `404`/`410`. */
  readonly subscriptionsDeleted: number
}

export interface ReminderSweepApi {
  /**
   * One tick at `now`.
   *
   * `now` is the tick's **nominal** clock (`controller.scheduledTime` in
   * production, an explicit instant in tests and the dev trigger), never
   * `Date.now()`: two invocations for the same minute compute the same
   * window, so a duplicate is a no-op rather than a second dispatch.
   */
  readonly sweep: (
    now: string,
    publish?: PublishDeliveries,
  ) => Effect.Effect<SweepResult>
  readonly deliver: (
    batch: DeliveryBatch,
    now: string,
  ) => Effect.Effect<SweepResult>
  /**
   * Enforce the `change_feed` retention window from a maintenance tick. The
   * sweep already owns a `SyncRepo`, so the fallback does not need a second D1
   * layer; the caller decides whether a failure fails the tick.
   */
  readonly pruneFeed: (cutoff: string) => Effect.Effect<void, SqlError.SqlError>
}

interface OutcomeWrite {
  readonly dispatchId: ReminderDispatchId
  readonly pushOutcome: PushOutcome
  readonly attempts: number
  readonly lastAttemptAt: string | null
}

const emptyResult = (): {
  claimed: number
  pushed: number
  accepted: number
  failed: number
  expired: number
  subscriptionsDeleted: number
} => ({
  claimed: 0,
  pushed: 0,
  accepted: 0,
  failed: 0,
  expired: 0,
  subscriptionsDeleted: 0,
})

const isPastHorizon = (now: string, deliverAt: string): boolean =>
  Date.parse(now) - Date.parse(deliverAt) > SWEEP_HORIZON_MS

/**
 * The notification body is a pointer plus the reminder's own words; the full
 * state is re-synced on app open, and the inbox is the recovery path (#4 §7).
 *
 * `id` is the **dispatch id**: one fire is one row and one answer, so the
 * service worker can post the action back without guessing which occurrence
 * it was showing.
 */
export const reminderPushPayload = (input: {
  readonly dispatch: ReminderDispatch
  readonly title: string
  readonly note: string | null
  readonly kind: keyof typeof REMINDER_KIND_LABELS
  readonly tier: 'normal' | 'critical'
}): string =>
  JSON.stringify({
    type: 'reminder',
    id: input.dispatch.id,
    reminderId: input.dispatch.reminderId,
    title: input.title,
    body: input.note ?? REMINDER_KIND_LABELS[input.kind],
    tier: input.tier,
    url: '/reminders',
    actions: [
      { action: 'done', title: 'انجام شد' },
      {
        action: 'snooze',
        title: 'بعداً',
        minutes: DEFAULT_NOTIFICATION_SNOOZE_MINUTES,
      },
    ],
  })

export class ReminderSweep extends Context.Service<ReminderSweep>()(
  'ReminderSweep',
  {
    make: Effect.gen(function* () {
      const reminders: ReminderServiceApi = yield* ReminderService
      const dispatches = yield* ReminderDispatchRepo
      const subscriptions = yield* PushSubscriptionRepo
      const gateway = yield* PushGateway
      const sync = yield* SyncRepo
      const occasions = yield* OccasionService

      const sweep = (
        nowInput: string,
        publish?: PublishDeliveries,
      ): Effect.Effect<SweepResult> =>
        Effect.gen(function* () {
          const now = normalizeInstant(nowInput)
          const limit = publish ? SWEEP_MAX_DISPATCHES : SWEEP_MAX_FETCHES

          // 0. Turn due occasion advance reminders into real reminder rows before
          //    claiming. #59 materialises only when the UI asks; the sweep is the
          //    production trigger #74 left to this ticket, and it is the only
          //    writer when no browser is open. No viewer: the service scopes by
          //    household and inherits each occasion's own/shared visibility.
          //    Idempotent by (link, fire instant), so a repeated tick creates
          //    nothing; a failure here must not cost the tick its claims.
          yield* occasions
            .materialiseDue({
              range: occasionWindow(now),
              limit: SWEEP_MAX_OCCASION_CREATES,
            })
            .pipe(
              Effect.catchCause(() =>
                Effect.sync(() => {
                  console.error(
                    JSON.stringify({
                      event: 'occasion.discovery.failed',
                      at: now,
                    }),
                  )
                }),
              ),
            )

          // One atomic claim page. Policy stays in ReminderService.
          const due = yield* dispatches
            .listDueFires({
              now,
              limit,
            })
            .pipe(Effect.orDie)
          const claimed = yield* reminders
            .claimMany({
              fires: due.map(fire => ({
                reminderId: fire.reminderId as ReminderId,
                scheduledFor: fire.fireAt,
                ownerId: fire.ownerId as UserId,
                ownerTimeZone: fire.ownerTimeZone,
                tier: fire.tier,
                repeat: fire.repeat,
                timeZone: fire.timeZone,
                silencedUntil: fire.silencedUntil,
              })),
              now,
            })
            .pipe(Effect.orDie)
          const sent = yield* sendPage(now, {
            publish,
            limit,
            dueCount: due.length,
          })
          return { ...sent, claimed }
        })

      const deliver = (batch: DeliveryBatch, nowInput: string) => {
        const now = normalizeInstant(nowInput)
        const age = Date.parse(now) - Date.parse(batch.tick)
        // The next minute owns the retry decision. A delayed or replayed
        // message must never spend a later minute's attempts.
        if (
          !Number.isFinite(age) ||
          age < 0 ||
          age >= 60_000 ||
          batch.dispatchIds.length === 0 ||
          batch.dispatchIds.length > SWEEP_MAX_FETCHES
        )
          return Effect.succeed(emptyResult())
        return sendPage(now, {
          limit: batch.dispatchIds.length,
          dispatchIds: batch.dispatchIds,
          dueCount: 0,
        })
      }

      const sendPage = (
        now: string,
        options: {
          readonly limit: number
          readonly dispatchIds?: ReadonlyArray<string>
          readonly publish?: PublishDeliveries | undefined
          readonly dueCount: number
        },
      ): Effect.Effect<SweepResult> =>
        Effect.gen(function* () {
          const result = emptyResult()
          const { limit, dispatchIds, publish, dueCount } = options
          const owed = yield* dispatches
            .listOwed({ now, limit, dispatchIds })
            .pipe(Effect.orDie)

          const owners: ReadonlyArray<UserId> = [
            ...new Set(owed.map(row => row.dispatch.userId as UserId)),
          ]
          const devices =
            owners.length === 0
              ? []
              : yield* subscriptions.listByUsers(owners).pipe(Effect.orDie)
          const byOwner = new Map<string, Array<PushSubscription>>()
          for (const device of devices) {
            const list = byOwner.get(device.userId) ?? []
            list.push(device)
            byOwner.set(device.userId, list)
          }

          const outcomes: Array<OutcomeWrite> = []
          const deadSubscriptions: Array<string> = []
          const planned: Array<{
            readonly row: (typeof owed)[number]
            readonly targets: ReadonlyArray<PushSubscription>
            readonly tier: 'normal' | 'critical'
          }> = []
          let fetchBudget = SWEEP_MAX_FETCHES
          const overflow: Array<{ tick: string; dispatchIds: Array<string> }> =
            []
          let remaining = 0

          // 2a. Decide what this tick can deliver inside the fetch cap. Rows that
          //     are past the horizon, out of attempts, or have no device are
          //     expired into the inbox here; everything else is planned.
          for (const row of owed) {
            const dispatch = row.dispatch

            // Lateness is measured from `deliver_at`, not `scheduled_for`: a
            // quiet-hours hold is on time when its 07:00 tick carries it. A row
            // left over at the attempt budget (e.g. after a crash between push and
            // outcome) is closed here rather than retried.
            if (
              isPastHorizon(now, dispatch.deliverAt) ||
              dispatch.attempts >= SWEEP_MAX_ATTEMPTS
            ) {
              result.expired += 1
              outcomes.push({
                dispatchId: dispatch.id,
                pushOutcome: 'expired',
                attempts: dispatch.attempts,
                lastAttemptAt: dispatch.lastAttemptAt,
              })
              continue
            }

            // Newest devices only, at most a whole tick's budget (rows are read
            // oldest first). Registration already caps a user at
            // `MAX_PUSH_SUBSCRIPTIONS_PER_USER`; this bound is what guarantees
            // progress even for rows written before that cap.
            const targets = (byOwner.get(dispatch.userId) ?? []).slice(
              -SWEEP_MAX_FETCHES,
            )
            if (targets.length === 0) {
              // Nobody to push to (no subscription, or all just failed): the
              // ledger row is the inbox path, never a silent drop.
              result.expired += 1
              outcomes.push({
                dispatchId: dispatch.id,
                pushOutcome: 'expired',
                attempts: dispatch.attempts,
                lastAttemptAt: dispatch.lastAttemptAt,
              })
              continue
            }
            // Keep each owner's devices together. A changed subscription
            // count in a consumer may defer a row until the next cron.
            if (fetchBudget < targets.length) {
              if (publish) {
                if (remaining < targets.length) {
                  overflow.push({ tick: now, dispatchIds: [] })
                  remaining = SWEEP_MAX_FETCHES
                }
                overflow[overflow.length - 1]!.dispatchIds.push(dispatch.id)
                remaining -= targets.length
              }
              continue
            }
            fetchBudget -= targets.length
            planned.push({
              row,
              targets,
              tier: row.tier === 'critical' ? 'critical' : 'normal',
            })
          }

          let queued = 0
          if (publish && overflow.length > 0) {
            const published = yield* Effect.tryPromise(() =>
              publish(overflow),
            ).pipe(Effect.result)
            if (published._tag === 'Success') {
              queued = overflow.reduce(
                (n, batch) => n + batch.dispatchIds.length,
                0,
              )
            } else {
              console.error(
                JSON.stringify({
                  event: 'reminder.enqueue.failed',
                  at: now,
                  batches: overflow.length,
                }),
              )
            }
          }

          // 2b. Last look at the row's own state before the network (ADR-0005 §3):
          //     the owed read is a snapshot, and the owner may have answered since.
          //     One conditional UPDATE for every planned dispatch — it increments
          //     the attempt only while the row is unanswered and retryable and
          //     returns the ids that may send, so the answered-mid-tick race is
          //     closed to the single in-flight POST. The outcome write is gated
          //     the same way, so an answer that lands during the fetch can never be
          //     overwritten.
          const allowed = new Set(
            planned.length === 0
              ? []
              : yield* dispatches
                  .takeAttempts({
                    dispatchIds: planned.map(entry => entry.row.dispatch.id),
                    now,
                  })
                  .pipe(Effect.orDie),
          )

          // The global fetch cap was reserved above. Parallelize independent
          // dispatches but keep each device fan-out serial.
          yield* Effect.forEach(
            planned,
            ({ row, targets, tier }) =>
              Effect.gen(function* () {
                const dispatch = row.dispatch
                if (!allowed.has(dispatch.id)) return

                const payload = reminderPushPayload({
                  dispatch,
                  title: row.title,
                  note: row.note,
                  kind: row.kind,
                  tier,
                })
                const topic = yield* Effect.promise(() =>
                  pushTopic(dispatch.id),
                )
                const ttlSeconds = pushTtlSeconds({
                  now,
                  horizonEnd: new Date(
                    Date.parse(dispatch.deliverAt) + SWEEP_HORIZON_MS,
                  ).toISOString(),
                })
                const attempts = dispatch.attempts + 1

                let accepted = false
                let transient = false
                let unconfigured = false
                let attempted = false

                for (const device of targets) {
                  attempted = true
                  const sent = yield* gateway.send({
                    subscription: device,
                    payload,
                    now,
                    ttlSeconds,
                    urgency: tier === 'critical' ? 'high' : 'normal',
                    topic,
                  })
                  switch (sent._tag) {
                    case 'accepted':
                      accepted = true
                      break
                    case 'gone':
                      deadSubscriptions.push(device.id)
                      break
                    case 'transient':
                      transient = true
                      break
                    case 'permanent':
                      break
                    case 'unconfigured':
                      unconfigured = true
                      break
                  }
                }

                const pushOutcome: PushOutcome = accepted
                  ? 'accepted'
                  : transient && !unconfigured && attempts < SWEEP_MAX_ATTEMPTS
                    ? 'failed'
                    : 'expired'

                result.pushed += attempted ? 1 : 0
                if (pushOutcome === 'accepted') result.accepted += 1
                else if (pushOutcome === 'failed') result.failed += 1
                else result.expired += 1

                outcomes.push({
                  dispatchId: dispatch.id,
                  pushOutcome,
                  attempts,
                  lastAttemptAt: now,
                })
              }),
            { concurrency: 4, discard: true },
          )

          // 3. One outcome batch: publish every result and drop dead endpoints.
          const uniqueDead = [...new Set(deadSubscriptions)]
          result.subscriptionsDeleted = uniqueDead.length
          yield* sync
            .commit([
              ...(outcomes.length
                ? [dispatches.outcomesStatement(outcomes)]
                : []),
              ...(uniqueDead.length === 0
                ? []
                : [subscriptions.deleteManyStatement(uniqueDead)]),
            ])
            .pipe(Effect.orDie)

          const late = (tier: 'normal' | 'critical') => {
            const ages = owed
              .filter(row => row.tier === tier)
              .map(row => Date.parse(now) - Date.parse(row.dispatch.deliverAt))
            return {
              oldestMs: Math.max(0, ...ages),
              missed: ages.filter(age => age > SWEEP_HORIZON_MS).length,
            }
          }
          if (owed.length > 0 || dueCount > 0) {
            console.log(
              JSON.stringify({
                event: 'reminder.backlog',
                at: now,
                claimPageFull: dueCount === limit,
                deliveryPageFull: !dispatchIds && owed.length === limit,
                queued,
                deferred: owed.length - outcomes.length - queued,
                normal: late('normal'),
                critical: late('critical'),
              }),
            )
          }
          return result
        })

      const pruneFeed = (
        cutoff: string,
      ): Effect.Effect<void, SqlError.SqlError> => sync.prune(cutoff)

      return { sweep, deliver, pruneFeed }
    }),
  },
) {}

export const ReminderSweepLive = Layer.effect(ReminderSweep, ReminderSweep.make)
