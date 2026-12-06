import { Context, Effect, Layer, Option, Predicate, Result } from 'effect'
import {
  CAPTURE_DEDUPE_WINDOW_MS,
  CAPTURE_MAX_DRAFTS,
  CAPTURE_MAX_TEXT_LENGTH,
  type Capture,
  type CaptureCommitFailure,
  type CommitCaptureInput,
  type CaptureCommitResult,
  type CaptureCreatedRow,
  type CaptureCreateInput,
  type CaptureDraft,
  type CaptureId,
  type CaptureServiceError,
  CaptureEmpty,
  CaptureNotFound,
  CaptureRateLimited,
  CaptureTooLong,
  type DeleteCaptureInput,
  DraftIncomplete,
  type DissectCaptureInput,
  ModelTimeout,
  type HouseholdId,
  type ListCapturesInput,
  type UserId,
  type WeekStart,
  captureDedupeKey,
  normalizeCaptureText,
  toCreateInput,
  uuidV7,
} from '@tali/domain'
import { CaptureRepo, CaptureRepoLive } from '@tali/sql'
import {
  CaptureRateLimiter,
  CaptureRateLimiterLive,
} from './capture-rate-limiter.js'
import { CAPTURE_TIMEOUT_SECONDS, Extractor } from './capture-extractor.js'
import { EventService, EventServiceLive } from './event-service.js'
import { HabitService, HabitServiceLive } from './habit-service.js'
import { NoteService, NoteServiceLive } from './note-service.js'
import { ReminderService, ReminderServiceLive } from './reminder-service.js'
import { TaskService, TaskServiceLive } from './task-service.js'

/**
 * `CaptureService` — the Dissect/commit orchestration (ticket #101; ADR-0012).
 *
 * ## Dissect
 *
 * Normalize → dedupe → rate limit → insert a `pending` row (re-checking the
 * dedupe atomically) → run the Extractor → mark `parsed` or `failed`. A model failure is recorded on the row (the
 * text is never lost) rather than thrown away; a too-long, empty or
 * rate-limited request is a typed failure before a row exists.
 *
 * ## Commit
 *
 * Read the owner's row → block unanswered Needs Input → validate every draft
 * against its real create schema (nothing is written on failure) → apply the
 * drafts in order through the existing services, each with a deterministic
 * `clientMutationId`. A mid-way failure reports the rows that landed and the
 * index that stopped; a retry replays the same keys, so `applied_mutations`
 * dedupes the earlier rows.
 */

/** The model budget plus a margin for the D1 writes around it. */
const STALE_PENDING_MS = (CAPTURE_TIMEOUT_SECONDS + 60) * 1000

/** The viewer a Capture call runs as; owner-only, but it needs the household. */
export interface CaptureViewer {
  readonly userId: UserId
  readonly householdId: HouseholdId
  readonly timeZone: string
  readonly weekStart: WeekStart
}

export interface CaptureServiceApi {
  readonly dissect: (
    viewer: CaptureViewer,
    input: DissectCaptureInput,
    now?: string,
  ) => Effect.Effect<Capture, CaptureServiceError>
  readonly commit: (
    viewer: CaptureViewer,
    input: CommitCaptureInput,
    now?: string,
  ) => Effect.Effect<CaptureCommitResult, CaptureServiceError>
  readonly list: (
    viewer: CaptureViewer,
    input: ListCapturesInput,
  ) => Effect.Effect<ReadonlyArray<Capture>, CaptureServiceError>
  /** Drop one owned history row (the UI offers it on failed entries). */
  readonly remove: (
    viewer: CaptureViewer,
    input: DeleteCaptureInput,
  ) => Effect.Effect<Capture, CaptureServiceError>
}

export class CaptureService extends Context.Service<CaptureService>()(
  'CaptureService',
  {
    make: Effect.gen(function* () {
      const captures = yield* CaptureRepo
      const limiter = yield* CaptureRateLimiter
      const extractor = yield* Extractor
      const tasks = yield* TaskService
      const events = yield* EventService
      const notes = yield* NoteService
      const habits = yield* HabitService
      const reminders = yield* ReminderService

      const readOwned = (
        viewer: CaptureViewer,
        id: CaptureId,
      ): Effect.Effect<Capture, CaptureServiceError> =>
        Effect.gen(function* () {
          const found = yield* captures.findById(id).pipe(Effect.orDie)
          // Another owner's row is indistinguishable from a missing one.
          // Deliberately not `row-scope`: a capture is owner-only and is never
          // checked against the household or a visibility flag.
          if (Option.isNone(found) || found.value.ownerId !== viewer.userId) {
            return yield* new CaptureNotFound({ id })
          }
          return found.value
        })

      const failureMessage = (error: CaptureServiceError): string =>
        error._tag === 'ModelUnavailable'
          ? error.message
          : error._tag === 'ModelTimeout'
            ? 'مدل در ۶۰ ثانیه پاسخ نداد'
            : error._tag

      const dissect = (
        viewer: CaptureViewer,
        input: DissectCaptureInput,
        now: string = new Date().toISOString(),
      ): Effect.Effect<Capture, CaptureServiceError> =>
        Effect.gen(function* () {
          const text = normalizeCaptureText(input.text)
          if (text === '') {
            return yield* new CaptureEmpty()
          }
          if (text.length > CAPTURE_MAX_TEXT_LENGTH) {
            return yield* new CaptureTooLong({
              length: text.length,
              max: CAPTURE_MAX_TEXT_LENGTH,
            })
          }

          // Dedupe before the limiter: an accidental double-submit must not
          // spend a slot or a model run (ADR-0012 §9).
          const dedupeKey = captureDedupeKey(text)
          const since = new Date(
            Date.parse(now) - CAPTURE_DEDUPE_WINDOW_MS,
          ).toISOString()
          const findDuplicate = captures
            .findRecentByDedupe({ ownerId: viewer.userId, dedupeKey, since })
            .pipe(
              Effect.orDie,
              Effect.tap(found =>
                Option.isSome(found)
                  ? Effect.annotateCurrentSpan({
                      'capture.id': found.value.id,
                      'capture.chars': text.length,
                      'capture.outcome': 'deduplicated',
                    })
                  : Effect.void,
              ),
            )
          const existing = yield* findDuplicate
          if (Option.isSome(existing)) {
            return existing.value
          }

          const limit = yield* limiter.consume(viewer.userId)
          if (limit.limited) {
            return yield* new CaptureRateLimited({
              retryAfterSeconds: limit.retryAfterSeconds,
            })
          }

          const pending: Capture = {
            id: uuidV7() as CaptureId,
            ownerId: viewer.userId,
            text,
            status: 'pending',
            drafts: [],
            createdIds: [],
            error: null,
            createdAt: now,
            committedAt: null,
          }
          // The check above and this write are separate statements, so two
          // identical submissions can both pass it. The insert re-checks the
          // dedupe in the same statement: only one of them inserts, and the
          // other returns that row instead of running the model again.
          const inserted = yield* captures
            .insertUnlessDuplicate(pending, dedupeKey, since)
            .pipe(Effect.orDie)
          if (Option.isNone(inserted)) {
            const winner = yield* findDuplicate
            if (Option.isSome(winner)) {
              return winner.value
            }
            // The concurrent run has already failed in between; a failed run
            // is retried, exactly as the dedupe above would let it.
            yield* captures.insert(pending, dedupeKey).pipe(Effect.orDie)
          }
          yield* Effect.annotateCurrentSpan({
            'capture.id': pending.id,
            'capture.chars': text.length,
          })

          const result = yield* extractor
            .dissect({
              userId: viewer.userId,
              captureId: pending.id,
              text,
              now,
              timeZone: viewer.timeZone,
              weekStart: viewer.weekStart,
            })
            .pipe(Effect.result)

          if (Result.isFailure(result)) {
            yield* Effect.annotateCurrentSpan({
              'capture.outcome': 'failed',
              'capture.error_tag': result.failure._tag,
              'capture.proposal_count': 0,
            })
            const failed = yield* captures
              .setStatus({
                id: pending.id,
                status: 'failed',
                drafts: [],
                createdIds: [],
                error: failureMessage(result.failure),
                committedAt: null,
              })
              .pipe(Effect.orDie)
            return Option.getOrElse(failed, (): Capture => ({
              ...pending,
              status: 'failed',
              error: failureMessage(result.failure),
            }))
          }

          yield* Effect.annotateCurrentSpan({
            'capture.outcome': 'ok',
            'capture.proposal_count': result.success.length,
          })
          const parsed = yield* captures
            .setStatus({
              id: pending.id,
              status: 'parsed',
              drafts: result.success,
              createdIds: [],
              error: null,
              committedAt: null,
            })
            .pipe(Effect.orDie)
          return Option.getOrElse(parsed, (): Capture => ({
            ...pending,
            status: 'parsed',
            drafts: result.success,
          }))
        }).pipe(Effect.withSpan('capture.dissect'))

      const sha256Hex = async (value: string): Promise<string> => {
        const digest = await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(value),
        )
        return Array.from(new Uint8Array(digest), byte =>
          byte.toString(16).padStart(2, '0'),
        ).join('')
      }

      /**
       * `f(captureId, draftIndex, draftHash)` (ADR-0012 §5). A retry of the
       * same reviewed draft produces the same key, so the create service's
       * `applied_mutations` row makes it a no-op.
       */
      const mutationIdFor = (
        captureId: CaptureId,
        draftIndex: number,
        draft: CaptureDraft,
      ): Effect.Effect<string> =>
        Effect.promise(async () => {
          const hash = await sha256Hex(JSON.stringify(draft))
          return `capture:${captureId}:${draftIndex}:${hash.slice(0, 32)}`
        })

      const createdRow = (
        row: {
          readonly id: string
          readonly title: string
        },
        type: CaptureCreatedRow['type'],
      ): CaptureCreatedRow => ({
        type,
        id: row.id,
        title: row.title,
      })

      const applyCreate = (
        viewer: CaptureViewer,
        create: CaptureCreateInput,
        now: string,
      ): Effect.Effect<CaptureCreatedRow, unknown> => {
        switch (create._tag) {
          case 'task':
            return tasks
              .create(viewer, create.input, now)
              .pipe(Effect.map(row => createdRow(row, 'task')))
          case 'event':
            return events
              .create(viewer, create.input, now)
              .pipe(Effect.map(row => createdRow(row, 'event')))
          case 'note':
            return notes
              .create(viewer, create.input, now)
              .pipe(Effect.map(row => createdRow(row, 'note')))
          case 'habit':
            return habits
              .create(viewer, create.input, now)
              .pipe(Effect.map(row => createdRow(row, 'habit')))
          case 'reminder':
            return reminders
              .create(viewer, create.input, now)
              .pipe(Effect.map(row => createdRow(row, 'reminder')))
        }
      }

      const errorLabel = (error: unknown): string => {
        const tag = Predicate.isObject(error) ? error._tag : undefined
        if (typeof tag === 'string') return tag
        return error instanceof Error ? error.message : 'unknown'
      }

      const commit = (
        viewer: CaptureViewer,
        input: CommitCaptureInput,
        now: string = new Date().toISOString(),
      ): Effect.Effect<CaptureCommitResult, CaptureServiceError> =>
        Effect.gen(function* () {
          const capture = yield* readOwned(viewer, input.captureId)
          const drafts = input.drafts.slice(0, CAPTURE_MAX_DRAFTS)
          yield* Effect.annotateCurrentSpan({
            'capture.id': capture.id,
            'capture.proposal_count': drafts.length,
          })
          if (capture.status === 'committed') {
            yield* Effect.annotateCurrentSpan({
              'capture.outcome': 'already_committed',
              'capture.commit.created_count': capture.createdIds.length,
            })
            return {
              capture,
              created: capture.createdIds,
              failure: null,
              remaining: 0,
            }
          }

          // A visible card with an unanswered Needs Input blocks the commit
          // before any validation or write (ADR-0012 §4).
          const unanswered = drafts.findIndex(draft => draft.missing.length > 0)
          if (unanswered >= 0) {
            return yield* new DraftIncomplete({
              draftIndex: unanswered,
              fields: drafts[unanswered]!.missing.map(entry => entry.field),
            })
          }

          // Validate every card first: one bad card fails the request and
          // nothing is written (ADR-0012 §5).
          const prepared = yield* Effect.forEach(
            drafts,
            (draft, draftIndex) =>
              Effect.gen(function* () {
                const clientMutationId = yield* mutationIdFor(
                  capture.id,
                  draftIndex,
                  draft,
                )
                const create = yield* toCreateInput(draft, {
                  draftIndex,
                  clientMutationId,
                  timeZone: viewer.timeZone,
                })
                return { draftIndex, create }
              }),
            { concurrency: 1 },
          )

          // Persist the reviewed drafts so a reload resumes the same cards. The
          // status stays `parsed` until every draft has landed.
          yield* captures
            .setStatus({
              id: capture.id,
              status: 'parsed',
              drafts,
              createdIds: capture.createdIds,
              error: null,
              committedAt: null,
            })
            .pipe(Effect.orDie)

          const created: Array<CaptureCreatedRow> = [...capture.createdIds]
          let failure: CaptureCommitFailure | null = null
          let remaining = 0

          for (const item of prepared) {
            if (failure !== null) continue
            const outcome = yield* applyCreate(viewer, item.create, now).pipe(
              Effect.result,
            )
            if (Result.isFailure(outcome)) {
              failure = {
                draftIndex: item.draftIndex,
                error: errorLabel(outcome.failure),
              }
              continue
            }
            if (!created.some(row => row.id === outcome.success.id)) {
              created.push(outcome.success)
            }
          }
          if (failure !== null) {
            remaining = prepared.length - failure.draftIndex
          }

          yield* Effect.annotateCurrentSpan({
            'capture.outcome': failure === null ? 'ok' : 'partial',
            'capture.commit.created_count': created.length,
            'capture.commit.remaining_count': remaining,
          })

          const status = failure === null ? 'committed' : 'parsed'
          const updated = yield* captures
            .setStatus({
              id: capture.id,
              status,
              drafts,
              createdIds: created,
              error: failure?.error ?? null,
              committedAt: failure === null ? now : null,
            })
            .pipe(Effect.orDie)

          return {
            capture: Option.getOrElse(updated, (): Capture => ({
              ...capture,
              status,
              drafts,
              createdIds: created,
              error: failure?.error ?? null,
              committedAt: failure === null ? now : null,
            })),
            created,
            failure,
            remaining,
          } satisfies CaptureCommitResult
        }).pipe(
          Effect.tapError(error =>
            Effect.annotateCurrentSpan({
              'capture.outcome': 'failed',
              'capture.error_tag': error._tag,
            }),
          ),
          Effect.withSpan('capture.commit'),
        )

      /**
       * A run settles its row before the model budget ends, unless the
       * isolate died mid-call; then nothing ever will. Past the budget plus a
       * margin, history reports such a row as the timeout it effectively was.
       */
      const settled = (capture: Capture, now: number): Capture =>
        capture.status === 'pending' &&
        now - Date.parse(capture.createdAt) > STALE_PENDING_MS
          ? {
              ...capture,
              status: 'failed',
              error: failureMessage(
                new ModelTimeout({ seconds: CAPTURE_TIMEOUT_SECONDS }),
              ),
            }
          : capture

      const list = (
        viewer: CaptureViewer,
        input: ListCapturesInput,
      ): Effect.Effect<ReadonlyArray<Capture>, CaptureServiceError> =>
        captures
          .listByOwner({ ownerId: viewer.userId, limit: input.limit ?? 20 })
          .pipe(
            Effect.map(rows => rows.map(row => settled(row, Date.now()))),
            Effect.orDie,
          )

      /**
       * Remove one owned history row. Another owner's row is indistinguishable
       * from a missing one, exactly like `readOwned`.
       */
      const remove = (
        viewer: CaptureViewer,
        input: DeleteCaptureInput,
      ): Effect.Effect<Capture, CaptureServiceError> =>
        Effect.gen(function* () {
          const capture = yield* readOwned(viewer, input.captureId)
          const removed = yield* captures
            .remove({ id: capture.id, ownerId: viewer.userId })
            .pipe(Effect.orDie)
          if (!removed) {
            return yield* new CaptureNotFound({ id: input.captureId })
          }
          return capture
        })

      return { dissect, commit, list, remove }
    }),
  },
) {}

export const CaptureServiceLive = Layer.effect(
  CaptureService,
  CaptureService.make,
).pipe(
  Layer.provide(CaptureRepoLive),
  Layer.provide(CaptureRateLimiterLive),
  Layer.provide(TaskServiceLive),
  Layer.provide(EventServiceLive),
  Layer.provide(NoteServiceLive),
  Layer.provide(HabitServiceLive),
  Layer.provide(ReminderServiceLive),
)
