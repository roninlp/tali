import { Option, Schema } from 'effect'
import { type SqlClient } from 'effect/sql'
import {
  Event,
  EventTiming,
  LocalDate,
  TimestampUtc,
  allDayEventTiming,
  timedEventTiming,
  exceptionsAfterSeriesEdit,
  normalizeEventTiming,
  validateEvent,
} from '@tali/domain'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { EVENT_TABLE } from '../event-repo.js'
import {
  type SyncRawRow,
  type SyncFieldGuard,
  type SyncEntityDefinition,
  encodeText,
  asText,
  storedVisibility,
  createdVisibility,
  parseJson,
  asEventTiming,
  asStringArray,
  isString,
  isNullableString,
  isStringArray,
  isOneOf,
  isJson,
  isJsonArray,
  mergeFields,
  syncValues,
  withSchema,
} from './shared.js'

// ── Event ─────────────────────────────────────────────────────────────────

/**
 * The row's timing union.
 *
 * An all-day row carries a local date; a timed row carries two instants. The
 * union is the event's *one* time shape, so a row can never hold both.
 */
const eventTimingOfRow = (row: SyncRawRow): EventTiming => {
  const allDayDate = asText(row.allDayDate)
  if (allDayDate !== null) {
    return allDayEventTiming(LocalDate.make(allDayDate))
  }
  const createdAt = encodeText(row.createdAt)
  const start = asText(row.startAt) ?? createdAt
  return timedEventTiming(
    TimestampUtc.make(start),
    TimestampUtc.make(asText(row.endAt) ?? start),
  )
}

/**
 * The timing of a client-authored patch.
 *
 * A patch that carries a timing keeps it (instants normalized). A patch
 * without one falls back to an all-day event on the client's own date: a
 * **delete-only** push inserts its tombstone row without validation, so it
 * still has to be a structurally valid event. A *malformed* timing never gets
 * here on an upsert — `timing` is a strict field, so the push rejects it
 * instead of silently turning the event into an all-day one.
 */
const eventTimingOfPatch = (
  value: unknown,
  fallbackDate: string,
): EventTiming =>
  Option.match(asEventTiming(value), {
    onNone: () => allDayEventTiming(LocalDate.make(fallbackDate.slice(0, 10))),
    onSome: normalizeEventTiming,
  })

const eventCodec = withSchema<Event>(Event, row => ({
  id: String(row.id),
  type: 'event',
  title: encodeText(row.title),
  description: asText(row.description),
  location: asText(row.location),
  category: asText(row.category),
  people: asStringArray(row.people),
  timing: eventTimingOfRow(row),
  timeZone: encodeText(row.timeZone),
  recurrence: parseJson(row.recurrence),
  exceptions: parseJson(row.exceptions),
  occasionId: asText(row.occasionId),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('event', row.visibility),
  color: asText(row.color),
  createdAt: encodeText(row.createdAt),
}))

const EVENT_WRITABLE: ReadonlyMap<string, SyncFieldGuard> = new Map([
  ['title', isString],
  ['description', isNullableString],
  ['location', isNullableString],
  ['category', isNullableString],
  ['color', isNullableString],
  ['people', isStringArray],
  // The timing is one unit: a patch replaces the whole union, so a row can
  // never end up with an instant *and* an all-day date. The guard checks the
  // union's shape (the field is strict: a malformed timing rejects the entry);
  // `validateEvent` checks the instants and the date.
  ['timing', Schema.is(EventTiming)],
  ['timeZone', isString],
  // The rule object is validated structurally by the Event schema below; the
  // guard only rejects non-JSON scalars.
  ['recurrence', isJson],
  ['exceptions', isJsonArray],
  ['occasionId', isNullableString],
  ['visibility', isOneOf('private', 'shared')],
])

/**
 * The event's timing columns.
 *
 * The union is one field on the wire, so it maps to either the two instants
 * or the local date — never to both. The descriptor carries these as the
 * `timing` field's mirrors (`event-repo.ts`), with a codec per column.
 */

export const eventDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'event',
  table: EVENT_TABLE.table,
  select: selectList(EVENT_TABLE, { syncManaged: true }),
  writable: EVENT_WRITABLE,
  strict: ['timing'],
  ...eventCodec,
  invariant: data => validateEvent(data as never),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'event',
    title: encodeText(patch.title),
    description: asText(patch.description),
    location: asText(patch.location),
    category: asText(patch.category),
    color: asText(patch.color),
    people: asStringArray(patch.people),
    timing: eventTimingOfPatch(patch.timing, context.clientUpdatedAt),
    timeZone: encodeText(patch.timeZone) || 'UTC',
    recurrence: patch.recurrence ?? null,
    exceptions: Array.isArray(patch.exceptions) ? patch.exceptions : [],
    occasionId: asText(patch.occasionId),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('event', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  /**
   * The merge is the registry's default — the shared field-level LWW every
   * aggregate uses (`docs/sync-protocol-draft.md` §6).
   *
   * The timing is one unit: a patch that carries a timing replaces the whole
   * union (the merge applies the patch field by field, and `timing` is one
   * field), and a `null` rule clears the rule and nothing else.
   *
   * It has to stay the *shared* merge: a field the patch lost the conflict
   * over — the client edit is older than the stored one — keeps the stored
   * value. An event-specific merge that re-applied the patch's timing or rule
   * would let a stale offline device move an event to another day, which is
   * exactly the data loss the LWW rule exists to prevent.
   *
   * On top of it: instants are stored canonical, and when the merged row's
   * occurrence keys moved (anchor date, zone or rule grid — ADR-0004) the
   * exceptions are cleared unless the patch set them itself, the same rule as
   * `UpdateEvent` and the web's local write.
   */
  merge: input => {
    const next = mergeFields({}, input)
    if (Schema.is(EventTiming)(next.timing))
      next.timing = normalizeEventTiming(next.timing)
    if (!('exceptions' in input.patch))
      next.exceptions = exceptionsAfterSeriesEdit(
        input.current as never,
        next as never,
      )
    return next
  },
  insert: state =>
    insertStatement(sql, EVENT_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, EVENT_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})
