import { type SqlClient } from 'effect/sql'
import { Occasion } from '@tali/domain'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { OCCASION_TABLE } from '../occasion-repo.js'
import {
  type SyncEntityDefinition,
  encodeText,
  asBit,
  asText,
  storedVisibility,
  createdVisibility,
  asNullableInt,
  isString,
  isNullableString,
  isBoolean,
  isOneOf,
  isNullableIntInRange,
  syncValues,
  withSchema,
} from './shared.js'

// ── Occasion ──────────────────────────────────────────────────────────────

const occasionCodec = withSchema<Occasion>(Occasion, row => ({
  id: String(row.id),
  type: 'occasion',
  title: encodeText(row.title),
  originDate: encodeText(row.originDate),
  timeZone: encodeText(row.timeZone),
  yearly: asBit(row.yearly),
  advanceReminderDays: asNullableInt(row.advanceReminderDays),
  preparationTaskId: asText(row.preparationTaskId),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('occasion', row.visibility),
  color: asText(row.color),
  createdAt: encodeText(row.createdAt),
}))

/**
 * The occasion's physical columns.
 *
 * `yearly` is a SQLite 0/1 and `advanceReminderDays` is nullable; both are
 * normalised by the codec. The preparation-task link is client-writable on
 * purpose: an offline client mints the task and the link in one outbox drain,
 * exactly like it mints any other client-owned row. A stale link is harmless
 * (the next preparation replaces a missing task).
 */
export const occasionDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'occasion',
  table: OCCASION_TABLE.table,
  select: selectList(OCCASION_TABLE, { syncManaged: true }),
  writable: new Map([
    ['title', isString],
    ['originDate', isString],
    ['timeZone', isString],
    ['yearly', isBoolean],
    ['advanceReminderDays', isNullableIntInRange(0, 365)],
    ['preparationTaskId', isNullableString],
    ['color', isNullableString],
    ['visibility', isOneOf('private', 'shared')],
  ]),
  ...occasionCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'occasion',
    title: encodeText(patch.title),
    // A delete-only push carries no date; the tombstone still needs a valid
    // local date, so the client's own write day is the fallback.
    originDate:
      encodeText(patch.originDate) || context.clientUpdatedAt.slice(0, 10),
    timeZone: encodeText(patch.timeZone) || 'UTC',
    yearly: patch.yearly !== false,
    // Preserve an out-of-range offset so the strict schema rejects it rather
    // than silently clearing it.
    advanceReminderDays: asNullableInt(patch.advanceReminderDays),
    preparationTaskId: asText(patch.preparationTaskId),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('occasion', patch.visibility),
    color: asText(patch.color),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  /**
   * The merge is the registry's default — the shared field-level LWW. The
   * origin date is one field: a newer edit may move the annual anchor, and
   * an older one must not.
   */
  insert: state =>
    insertStatement(sql, OCCASION_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, OCCASION_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})
