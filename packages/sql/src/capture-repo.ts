import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  Capture,
  type CaptureId,
  type CaptureStatus,
  CaptureCreatedRow,
  CaptureDraft,
  type UserId,
} from '@tali/domain'

/**
 * D1-backed repository for the `capture` log (ticket #101; ADR-0012 §6).
 *
 * Capture is server-of-record and outside sync: these are plain
 * select/insert/update statements, with no `SyncRepo`, no version CAS, no feed
 * entry and no `applied_mutations` row. That is the structural guarantee that
 * a Dissect cannot write a row into the household's world.
 *
 * `drafts` and `created_ids` are JSON text; the aggregate is the boundary, so
 * a malformed row is a hard defect rather than a half-typed object.
 */

const CAPTURE_COLUMNS =
  `id, owner_id AS ownerId, text, status, drafts, created_ids AS createdIds, ` +
  `error, created_at AS createdAt, committed_at AS committedAt`

interface CaptureRow {
  readonly id: string
  readonly ownerId: string
  readonly text: string
  readonly status: string
  readonly drafts: string
  readonly createdIds: string
  readonly error: string | null
  readonly createdAt: string
  readonly committedAt: string | null
}

const asDrafts = Schema.decodeOption(
  Schema.fromJsonString(Schema.Array(CaptureDraft)),
)

const asCreatedRows = Schema.decodeOption(
  Schema.fromJsonString(Schema.Array(CaptureCreatedRow)),
)

const toCapture = (row: CaptureRow): Capture =>
  Schema.decodeUnknownSync(Capture)({
    ...row,
    drafts: Option.getOrThrow(asDrafts(row.drafts)),
    createdIds: Option.getOrThrow(asCreatedRows(row.createdIds)),
  })

const encodeJson = (value: unknown): string => JSON.stringify(value)

export class CaptureRepo extends Context.Service<CaptureRepo>()('CaptureRepo', {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const findById = (id: CaptureId) =>
      Effect.map(
        sql<CaptureRow>`SELECT ${sql.literal(CAPTURE_COLUMNS)} FROM capture WHERE id = ${id}`,
        rows => Option.map(Option.fromUndefinedOr(rows[0]), toCapture),
      )

    /** History: one owner's captures, newest first. */
    const listByOwner = (input: {
      readonly ownerId: UserId
      readonly limit: number
    }) =>
      Effect.map(
        sql<CaptureRow>`
          SELECT ${sql.literal(CAPTURE_COLUMNS)} FROM capture
          WHERE owner_id = ${input.ownerId}
          ORDER BY created_at DESC, id DESC
          LIMIT ${input.limit}
        `,
        rows => rows.map(toCapture),
      )

    /**
     * The 60-second identical-text dedupe. A failed capture is excluded: a
     * retry of a failed run must actually run again, while a pending, parsed
     * or committed one is returned as-is (a pending row is a run already in
     * flight, so a double-submit must not pay for a second one).
     */
    const findRecentByDedupe = (input: {
      readonly ownerId: UserId
      readonly dedupeKey: string
      readonly since: string
    }) =>
      Effect.map(
        sql<CaptureRow>`
          SELECT ${sql.literal(CAPTURE_COLUMNS)} FROM capture
          WHERE owner_id = ${input.ownerId}
            AND dedupe_key = ${input.dedupeKey}
            -- A failed row is not worth returning: a retry must run again.
            AND status IN ('pending', 'parsed', 'committed')
            AND created_at >= ${input.since}
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `,
        rows => Option.map(Option.fromUndefinedOr(rows[0]), toCapture),
      )

    const insert = (capture: Capture, dedupeKey: string) =>
      Effect.map(
        sql<CaptureRow>`
          INSERT INTO capture
            (id, owner_id, text, status, drafts, created_ids, error, dedupe_key,
             created_at, committed_at)
          VALUES
            (${capture.id}, ${capture.ownerId}, ${capture.text}, ${capture.status},
             ${encodeJson(capture.drafts)}, ${encodeJson(capture.createdIds)},
             ${capture.error}, ${dedupeKey}, ${capture.createdAt}, ${capture.committedAt})
          RETURNING ${sql.literal(CAPTURE_COLUMNS)}
        `,
        rows => toCapture(rows[0]!),
      )

    /**
     * Insert `capture` unless an identical text (same owner and dedupe key)
     * was already submitted since `since` and has not failed — the dedupe
     * predicate of `findRecentByDedupe`, checked in the same statement as the
     * write. D1 runs one statement at a time, so of two concurrent identical
     * submissions exactly one inserts; the other gets `None` and returns the
     * winner's row instead of paying for a second model run.
     */
    const insertUnlessDuplicate = (
      capture: Capture,
      dedupeKey: string,
      since: string,
    ) =>
      Effect.map(
        sql<CaptureRow>`
          INSERT INTO capture
            (id, owner_id, text, status, drafts, created_ids, error, dedupe_key,
             created_at, committed_at)
          SELECT
            ${capture.id}, ${capture.ownerId}, ${capture.text}, ${capture.status},
            ${encodeJson(capture.drafts)}, ${encodeJson(capture.createdIds)},
            ${capture.error}, ${dedupeKey}, ${capture.createdAt}, ${capture.committedAt}
          WHERE NOT EXISTS (
            SELECT 1 FROM capture
            WHERE owner_id = ${capture.ownerId}
              AND dedupe_key = ${dedupeKey}
              AND status IN ('pending', 'parsed', 'committed')
              AND created_at >= ${since}
          )
          RETURNING ${sql.literal(CAPTURE_COLUMNS)}
        `,
        rows => Option.map(Option.fromUndefinedOr(rows[0]), toCapture),
      )

    /**
     * Drop one owner's history row. Capture sits outside sync, so there is no
     * tombstone or feed entry — the row is simply gone.
     */
    const remove = (input: {
      readonly id: CaptureId
      readonly ownerId: UserId
    }) =>
      Effect.map(
        sql<{ readonly id: string }>`
          DELETE FROM capture
          WHERE id = ${input.id} AND owner_id = ${input.ownerId}
          RETURNING id
        `,
        rows => rows.length > 0,
      )

    const update = (capture: Capture) =>
      Effect.map(
        sql<CaptureRow>`
          UPDATE capture SET
            text = ${capture.text},
            status = ${capture.status},
            drafts = ${encodeJson(capture.drafts)},
            created_ids = ${encodeJson(capture.createdIds)},
            error = ${capture.error},
            committed_at = ${capture.committedAt}
          WHERE id = ${capture.id}
          RETURNING ${sql.literal(CAPTURE_COLUMNS)}
        `,
        rows => Option.map(Option.fromUndefinedOr(rows[0]), toCapture),
      )

    /** Set just the lifecycle status/error/drafts/created rows. */
    const setStatus = (input: {
      readonly id: CaptureId
      readonly status: CaptureStatus
      readonly drafts: ReadonlyArray<CaptureDraft>
      readonly createdIds: ReadonlyArray<CaptureCreatedRow>
      readonly error: string | null
      readonly committedAt: string | null
    }) =>
      Effect.map(
        sql<CaptureRow>`
          UPDATE capture SET
            status = ${input.status},
            drafts = ${encodeJson(input.drafts)},
            created_ids = ${encodeJson(input.createdIds)},
            error = ${input.error},
            committed_at = ${input.committedAt}
          WHERE id = ${input.id}
          RETURNING ${sql.literal(CAPTURE_COLUMNS)}
        `,
        rows => Option.map(Option.fromUndefinedOr(rows[0]), toCapture),
      )

    /**
     * The nightly 90-day purge. Returns the ids that actually disappeared so
     * the maintenance log is a fact, not an estimate.
     */
    const purge = (cutoff: string) =>
      Effect.map(
        sql<{ readonly id: string }>`
          DELETE FROM capture
          WHERE created_at < ${cutoff}
          RETURNING id
        `,
        rows => rows.map(row => row.id),
      )

    /** Drop rate-limit windows that are long past; keeps the table bounded. */
    const purgeAttemptsBefore = (windowStart: number) =>
      Effect.map(
        sql<{ readonly key: string }>`
          DELETE FROM capture_attempts
          WHERE window_start < ${windowStart}
          RETURNING key
        `,
        rows => rows.length,
      )

    return {
      findById,
      listByOwner,
      findRecentByDedupe,
      insert,
      insertUnlessDuplicate,
      remove,
      update,
      setStatus,
      purge,
      purgeAttemptsBefore,
    }
  }),
}) {}

export const CaptureRepoLive = Layer.effect(CaptureRepo, CaptureRepo.make)
