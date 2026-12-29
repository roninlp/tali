import { Option, Schema } from 'effect'
import { type SqlClient } from 'effect/sql'
import {
  Habit,
  HabitEntry,
  HabitFrequency,
  habitFrequencyHistoryAfter,
  type HabitFrequencyChange,
  localDateIn,
  localDateInOption,
  dailyHabitFrequency,
  sameHabitFrequency,
} from '@tali/domain'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { HABIT_ENTRY_TABLE } from '../habit-entry-repo.js'
import { HABIT_TABLE } from '../habit-repo.js'
import {
  type SyncFieldGuard,
  type SyncEntityDefinition,
  encodeText,
  asText,
  storedVisibility,
  createdVisibility,
  parseJson,
  asHabitFrequency,
  isString,
  isNullableString,
  isOneOf,
  isJson,
  isLocalDate,
  mergeFields,
  syncValues,
  withSchema,
} from './shared.js'

// ── Habit + HabitEntry (ticket #63; FR-HAB-01/02) ─────────────────────────

const habitCodec = withSchema<Habit>(Habit, row => {
  const history = parseJson(row.frequencyHistory)
  return {
    id: String(row.id),
    type: 'habit',
    title: encodeText(row.title),
    description: asText(row.description),
    icon: asText(row.icon),
    ownerId: encodeText(row.ownerId),
    householdId: encodeText(row.householdId),
    visibility: storedVisibility('habit', row.visibility),
    color: asText(row.color),
    startedOn: encodeText(row.startedOn),
    frequency: Option.getOrElse(
      asHabitFrequency(parseJson(row.frequency)),
      dailyHabitFrequency,
    ),
    frequencyHistory: Array.isArray(history) ? history : [],
    reminderTime: asText(row.reminderTime),
    timeZone: encodeText(row.timeZone) || 'UTC',
    createdAt: encodeText(row.createdAt),
  }
})

const HABIT_WRITABLE: ReadonlyMap<string, SyncFieldGuard> = new Map([
  ['title', isString],
  ['description', isNullableString],
  ['color', isNullableString],
  ['icon', isNullableString],
  // The union is one unit: a patch replaces the whole frequency, and the shape
  // is validated by the Habit schema below. `frequencyHistory` is deliberately
  // absent — it is server-managed, so a client patch can never rewrite the
  // history the stats are computed from.
  ['frequency', isJson],
  ['reminderTime', isNullableString],
  ['timeZone', isString],
  ['visibility', isOneOf('private', 'shared')],
])

/**
 * A client patch's frequency. An absent field means `daily`; any supplied
 * value stays unparsed so the Habit schema rejects a malformed union instead
 * of silently repairing it.
 */
const habitFrequencyOfPatch = (value: unknown): unknown =>
  value === undefined || value === null ? dailyHabitFrequency() : value

export const habitDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'habit',
  table: HABIT_TABLE.table,
  select: selectList(HABIT_TABLE, { syncManaged: true }),
  writable: HABIT_WRITABLE,
  ...habitCodec,
  defaults: (patch, context) => {
    const timeZone = encodeText(patch.timeZone) || 'UTC'
    const frequency = habitFrequencyOfPatch(patch.frequency)
    // The habit began on the owner's local creation day. The client's creation
    // instant is the edit time (a validated ISO string); a malformed custom
    // `createdAt` falls back to it, then to the commit instant, so a bad value
    // can never throw inside the batch planner.
    const createdAt = asText(patch.createdAt)
    const startedOn =
      (createdAt !== null ? localDateInOption(createdAt, timeZone) : null) ??
      localDateInOption(context.clientUpdatedAt, timeZone) ??
      localDateIn(context.now, 'UTC')
    return {
      id: context.entityId,
      type: 'habit',
      title: encodeText(patch.title),
      description: asText(patch.description),
      icon: asText(patch.icon),
      ownerId: context.userId,
      householdId: context.householdId,
      visibility: createdVisibility('habit', patch.visibility),
      color: asText(patch.color),
      startedOn,
      frequency,
      // An offline create seeds era 0 exactly like the service does: the
      // habit's own zone, on the day it began.
      frequencyHistory: [{ effectiveFrom: startedOn, frequency }],
      reminderTime: asText(patch.reminderTime),
      timeZone,
      createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
    }
  },
  /**
   * Shared field LWW, plus the frequency era log.
   *
   * The log is only grown when the merge actually adopted a *different*
   * frequency: a patch that lost the conflict (or repeated the current
   * frequency) leaves it untouched, so an offline edit can never append an era
   * that never applied. The boundary is computed from the **server's** commit
   * instant in the habit's zone — never from `clientUpdatedAt` — so a change
   * can never be back-dated behind the era it replaces (#65).
   */
  merge: input => {
    const next = mergeFields({}, input)
    const currentFrequency = input.current.frequency as
      | HabitFrequency
      | undefined
    const nextFrequency = next.frequency as HabitFrequency | undefined
    if (nextFrequency !== undefined) {
      // Decode before comparing: the schema strips unknown keys and the
      // comparison is structural, so a differently-shaped-but-equal patch
      // (`{_tag:"daily", days:[1]}`) cannot grow a phantom era. An invalid
      // union is left as-is and rejected by `validate` below.
      const decoded = Schema.decodeOption(HabitFrequency)(nextFrequency)
      if (decoded._tag === 'None') return next
      const frequency = decoded.value
      next.frequency = frequency
      if (
        currentFrequency === undefined ||
        !sameHabitFrequency(currentFrequency, frequency)
      ) {
        const history = Array.isArray(next.frequencyHistory)
          ? (next.frequencyHistory as ReadonlyArray<HabitFrequencyChange>)
          : []
        const timeZone = encodeText(next.timeZone) || 'UTC'
        next.frequencyHistory = habitFrequencyHistoryAfter({
          history,
          frequency,
          changeDate:
            localDateInOption(input.now, timeZone) ??
            localDateIn(input.now, 'UTC'),
        })
      }
    }
    return next
  },
  // The habit's zone is authoritative: a garbage cell keeps the UTC default,
  // exactly like the hand-written statements did.
  insert: state =>
    insertStatement(sql, HABIT_TABLE, {
      values: {
        ...syncValues(state),
        timeZone: encodeText(state.data.timeZone) || 'UTC',
      },
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, HABIT_TABLE, {
      id: state.entityId,
      values: {
        ...syncValues(state),
        timeZone: encodeText(state.data.timeZone) || 'UTC',
      },
      expectedVersion,
    }),
})

const habitEntryCodec = withSchema<HabitEntry>(HabitEntry, row => ({
  id: String(row.id),
  habitId: encodeText(row.habitId),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('habitEntry', row.visibility),
  localDate: encodeText(row.localDate),
  timeZone: encodeText(row.timeZone) || 'UTC',
  status: encodeText(row.status) || 'done',
  createdAt: encodeText(row.createdAt),
}))

const HABIT_ENTRY_WRITABLE: ReadonlyMap<string, SyncFieldGuard> = new Map([
  // The entry's identity on the wire: a tap names the habit and the local day
  // it logs. Both are validated by the HabitEntry schema below.
  ['habitId', isString],
  ['localDate', isLocalDate],
  ['timeZone', isString],
  ['status', isOneOf('done', 'partial', 'missed')],
])

export const habitEntryDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'habitEntry',
  table: HABIT_ENTRY_TABLE.table,
  select: selectList(HABIT_ENTRY_TABLE, { syncManaged: true }),
  writable: HABIT_ENTRY_WRITABLE,
  parent: {
    entityType: 'habit',
    field: 'habitId',
    column: 'habit_id',
    // A logged day is exactly as visible as its habit (ADR-0011).
    visibility: 'copy',
  },
  // `visibility` is exact inheritance (ADR-0011): the client cannot set it;
  // the sync service's policy guard rejects a patch that carries one before
  // this definition runs.
  strict: ['habitId', 'localDate', 'status'],
  ...habitEntryCodec,
  defaults: (patch, context) => {
    const timeZone = encodeText(patch.timeZone) || 'UTC'
    return {
      id: context.entityId,
      habitId: encodeText(patch.habitId) || null,
      ownerId: context.userId,
      householdId: context.householdId,
      visibility: createdVisibility('habitEntry', patch.visibility),
      // The day the tap logged: the client sends it, so a backdated or
      // timezone-crossing tap is explicit. A delete-only push carries none, so
      // fall back to the local date of the write instant (never a throw: a bad
      // zone is rejected by the model below).
      localDate:
        encodeText(patch.localDate) ||
        (localDateInOption(context.clientUpdatedAt, timeZone) ??
          localDateIn(context.now, 'UTC')),
      timeZone,
      // No default: an entry always has a status, so a value the client sent
      // outside the enum must be rejected as an invalid patch, not silently
      // recorded as `done` (the RPC path rejects it too).
      status: encodeText(patch.status),
      createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
    }
  },
  /**
   * The merge is the registry's default: plain field LWW. A logged day has
   * no "completion wins" rule of its own: the later status the user chose is
   * the one that stands, and `deletedAt` keeps the shared tombstone-wins
   * rule from `mergeFields`.
   *
   * That tombstone-wins rule is deliberate for the **offline sync** path, but
   * it is not how a tap re-logs a cleared day. #64's tap goes through
   * `HabitService.logEntry`, which resolves the day with `findForDate` and
   * revives the same row in place under a version CAS; a queued tap that meets
   * a tombstone here is recovered by that explicit mutation (the client sync
   * engine calls it on a `tombstone`/`UniqueViolation` result).
   */
  insert: state =>
    insertStatement(sql, HABIT_ENTRY_TABLE, {
      values: {
        ...syncValues(state),
        timeZone: encodeText(state.data.timeZone) || 'UTC',
      },
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, HABIT_ENTRY_TABLE, {
      id: state.entityId,
      values: {
        ...syncValues(state),
        timeZone: encodeText(state.data.timeZone) || 'UTC',
      },
      expectedVersion,
    }),
})
