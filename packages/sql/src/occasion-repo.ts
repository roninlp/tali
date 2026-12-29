import { Context, Effect, Layer, Option } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import {
  Occasion,
  type HouseholdId,
  type OccasionId,
  type TaskId,
  type UserId,
  type Visibility,
} from '@tali/domain'
import {
  type ColumnCodec,
  column,
  columnCodecs,
  defineTable,
  selectList,
} from './columns'
import { visibleScopeSql } from './scope'

/**
 * D1-backed repository for `Occasion` (ticket #59; FR-CAL-02).
 *
 * Pure persistence: ids, version bumps, ownership and conflict rules belong to
 * `OccasionService` and the sync registry (#34). D1 has no interactive
 * transactions, so a write that also touches the change feed is assembled by
 * the caller as one `D1Client.batch()`.
 *
 * The table stores the **origin** local date only. There is no occurrence table
 * and no per-year row: `packages/domain/src/planning/occasion-projection.ts`
 * derives the annual dates, so a read of a month is one indexed household scan
 * plus pure date arithmetic (a household has a handful of occasions).
 */

/**
 * The one place `occasions`' columns is declared (#115): this repo's SELECT
 * below and the sync registry's projection and statements are generated from
 * this descriptor. The repo is read-only — occasions are written through the
 * registry (`sync-write.ts`'s kit), which owns the insert/update lists.
 */

/** The occasion offset column: `null`, or 0…365 whole days. */
const advanceDaysCodec: ColumnCodec = value => {
  const days =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.trunc(value)
      : null
  return days !== null && days >= 0 && days <= 365 ? days : null
}

export const OCCASION_TABLE = defineTable('occasions', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('title', { codec: columnCodecs.text }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('color', { codec: columnCodecs.nullableText }),
  column('origin_date', 'originDate', { codec: columnCodecs.text }),
  column('time_zone', 'timeZone', { codec: columnCodecs.text }),
  column('yearly', { codec: columnCodecs.bit }),
  column('advance_reminder_days', 'advanceReminderDays', {
    codec: advanceDaysCodec,
  }),
  column('preparation_task_id', 'preparationTaskId', {
    codec: columnCodecs.nullableText,
  }),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

/** The trusted column projection, aliased to the camelCase wire names. */
export const OCCASION_SELECT = selectList(OCCASION_TABLE)

export interface OccasionRow extends Record<string, unknown> {
  readonly id: string
  readonly type: string
  readonly title: string
  readonly originDate: string
  readonly timeZone: string
  /** SQLite 0/1. */
  readonly yearly: number
  readonly advanceReminderDays: number | null
  readonly preparationTaskId: string | null
  readonly ownerId: string
  readonly householdId: string
  readonly visibility: string
  readonly color: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: number
  readonly deletedAt: string | null
}

const asNullableNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null

const asNullableString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null

/** The model's plain shape, built from a D1 row. */
export const occasionPropsOf = (row: OccasionRow) => ({
  id: row.id as Occasion['id'],
  type: 'occasion' as const,
  title: row.title,
  originDate: row.originDate as Occasion['originDate'],
  timeZone: row.timeZone,
  yearly: row.yearly === 1,
  advanceReminderDays: asNullableNumber(row.advanceReminderDays),
  preparationTaskId: asNullableString(row.preparationTaskId) as TaskId | null,
  ownerId: row.ownerId as UserId,
  householdId: row.householdId as HouseholdId,
  visibility: row.visibility as Visibility,
  color: row.color,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  version: Number(row.version),
  deletedAt: row.deletedAt,
})

export const toOccasion = (row: OccasionRow): Occasion =>
  new Occasion(occasionPropsOf(row))

export class OccasionRepo extends Context.Service<OccasionRepo>()(
  'OccasionRepo',
  {
    make: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      /** ADR-0011: the visibility filter every occasion read shares. */
      const visibleScope = (input: {
        readonly householdId: string
        readonly userId: UserId
      }): Statement.Fragment => visibleScopeSql(sql, input)

      const findById = (id: OccasionId) =>
        Effect.map(
          sql<OccasionRow>`SELECT ${sql.literal(OCCASION_SELECT)} FROM occasions WHERE id = ${id}`,
          rows => Option.map(Option.fromUndefinedOr(rows[0]), toOccasion),
        )

      /**
       * Live rows visible to one member: shared occasions plus their own private
       * ones. Mirrors the sync pull filter (`docs/sync-protocol-draft.md` §3.2).
       */
      const listVisible = (input: {
        readonly householdId: string
        readonly userId: UserId
      }) =>
        Effect.map(
          sql<OccasionRow>`
          SELECT ${sql.literal(OCCASION_SELECT)} FROM occasions
          WHERE ${visibleScope(input)}
          ORDER BY origin_date ASC, title ASC, id ASC
        `,
          rows => rows.map(toOccasion),
        )

      /**
       * Every live occasion in one household, regardless of visibility.
       *
       * For the **system** materialiser only (ticket #61's per-minute sweep): it
       * has no viewer, so it must see shared and private occasions alike to
       * create each one's advance reminder under that occasion's own owner. A
       * reminder row inherits the occasion's visibility, so a private occasion
       * still yields a private reminder and nothing leaks across members.
       * User-facing reads must keep using `listVisible`.
       */
      const listByHousehold = (householdId: string) =>
        Effect.map(
          // No viewer, so deliberately not `visibleScopeSql` — see the doc above.
          sql<OccasionRow>`
          SELECT ${sql.literal(OCCASION_SELECT)} FROM occasions
          WHERE household_id = ${householdId} AND deleted_at IS NULL
          ORDER BY origin_date ASC, title ASC, id ASC
        `,
          rows => rows.map(toOccasion),
        )

      /** Indexed work queue. One statement advances a page, including rows
       * with no current firing. Concurrent edits invalidate the projection. */
      const listAdvanceReminderSources = (to: string, limit: number) =>
        Effect.map(
          sql<OccasionRow>`
          SELECT ${sql.literal(OCCASION_SELECT)} FROM occasions
          WHERE deleted_at IS NULL AND advance_reminder_days IS NOT NULL
            AND advance_scan_on <= ${to}
          ORDER BY advance_scan_on, id LIMIT ${limit}
        `,
          rows => rows.map(toOccasion),
        )

      const advanceSchedule = (
        rows: ReadonlyArray<{
          id: string
          version: number
          on: string
        }>,
      ) => sql`
        UPDATE occasions AS o SET advance_scan_on = json_extract(j.value, '$.on')
        FROM json_each(${JSON.stringify(rows)}) AS j
        WHERE o.id = json_extract(j.value, '$.id')
          AND o.version = json_extract(j.value, '$.version')
          AND o.advance_scan_on < json_extract(j.value, '$.on')
      `

      const existingFirings = (
        rows: ReadonlyArray<{
          householdId: string
          occasionId: string
          fireAt: string
        }>,
      ) => sql<{ householdId: string; occasionId: string; fireAt: string }>`
        SELECT r.household_id AS householdId, r.link_id AS occasionId, r.fire_at AS fireAt
        FROM json_each(${JSON.stringify(rows)}) AS j
        JOIN reminders r ON r.household_id = json_extract(j.value, '$.householdId')
          AND r.link_id = json_extract(j.value, '$.occasionId')
          AND r.fire_at = json_extract(j.value, '$.fireAt')
        WHERE r.link_type = 'occasion'
      `

      return {
        findById,
        listVisible,
        listByHousehold,
        listAdvanceReminderSources,
        advanceSchedule,
        existingFirings,
      }
    }),
  },
) {}

export const OccasionRepoLive = Layer.effect(OccasionRepo, OccasionRepo.make)
