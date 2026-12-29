import { Option, Predicate } from 'effect'
import { type SqlClient } from 'effect/sql'
import {
  Reminder,
  ReminderLink,
  ReminderRepeat,
  type ReminderType,
  decodeReminderLink,
  noReminderLink,
  onceReminderRepeat,
} from '@tali/domain'
import { reminderFireAt, reminderTierFor } from '@tali/domain/reminder-policy'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { REMINDER_TABLE } from '../reminder-repo.js'
import {
  type SyncEntityState,
  type SyncFieldGuard,
  type SyncEntityDefinition,
  encodeText,
  encodeInt,
  asText,
  storedVisibility,
  createdVisibility,
  parseJson,
  asReminderRepeat,
  asReminderLink,
  isString,
  isNullableString,
  isInt,
  isOneOf,
  isJson,
  mergeFields,
  syncValues,
  withSchema,
  normalizeInstantText,
} from './shared.js'

// ── Reminder ──────────────────────────────────────────────────────────────

/**
 * Rebuild the link union from the flattened columns.
 *
 * The row cells are `unknown` (D1 hands back whatever SQLite stored), so
 * normalise to `string | null` first and let the shared codec own the
 * variant→brand mapping and the malformed-row fallback.
 */
const reminderLinkOf = (type: unknown, id: unknown): ReminderLink =>
  decodeReminderLink(asText(type) ?? 'none', asText(id))

/** A stored row's repeat; a malformed cell reads as a one-off. */
const reminderRepeatOf = (value: unknown): ReminderRepeat =>
  // A delete-only tombstone may be inserted without a valid repeat; the model
  // still has to be structurally valid, so fall back to a one-off.
  Option.getOrElse(asReminderRepeat(parseJson(value)), onceReminderRepeat)

/**
 * A client patch's repeat. An absent or non-tagged value reads as a one-off;
 * a tagged value stays unparsed so the Reminder schema rejects a malformed
 * union rather than the registry silently repairing it.
 */
const reminderRepeatOfPatch = (value: unknown): unknown => {
  const parsed = parseJson(value)
  return Predicate.isObject(parsed) && Predicate.hasProperty(parsed, '_tag')
    ? parsed
    : onceReminderRepeat()
}

const reminderCodec = withSchema<Reminder>(Reminder, row => ({
  id: String(row.id),
  type: 'reminder',
  title: encodeText(row.title),
  note: asText(row.note),
  kind: encodeText(row.kind) || 'general',
  tier: encodeText(row.tier) || 'normal',
  repeat: reminderRepeatOf(row.repeat),
  fireAt: encodeText(row.fireAt),
  offsetMinutes: encodeInt(row.offsetMinutes),
  link: reminderLinkOf(row.linkType, row.linkId),
  silencedUntil: asText(row.silencedUntil),
  timeZone: encodeText(row.timeZone) || 'UTC',
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('reminder', row.visibility),
  color: asText(row.color),
  createdAt: encodeText(row.createdAt),
}))

const REMINDER_WRITABLE: ReadonlyMap<string, SyncFieldGuard> = new Map([
  ['title', isString],
  ['note', isNullableString],
  ['color', isNullableString],
  // The tier is derived from the kind at write time and is deliberately not
  // writable: a client can never make a non-medication reminder critical.
  ['kind', isOneOf('medication', 'exercise', 'chore', 'general')],
  // The repeat union is replaced as one unit; the shape is validated by the
  // Reminder schema below.
  ['repeat', isJson],
  ['fireAt', isString],
  ['offsetMinutes', isInt],
  ['link', isJson],
  ['silencedUntil', isNullableString],
  ['timeZone', isString],
  ['visibility', isOneOf('private', 'shared')],
])

/**
 * The reminder's write values: the shared state glue plus the two fallbacks
 * the hand-written statements carried — the tier is derived from the kind (a
 * patch can never forge it) and a garbage zone keeps the UTC default.
 */
const reminderStateValues = (
  state: SyncEntityState,
): Record<string, unknown> => ({
  ...syncValues(state),
  tier:
    encodeText(state.data.tier) ||
    reminderTierFor(state.data.kind as ReminderType),
  timeZone: encodeText(state.data.timeZone) || 'UTC',
})

export const reminderDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'reminder',
  table: REMINDER_TABLE.table,
  select: selectList(REMINDER_TABLE, { syncManaged: true }),
  writable: REMINDER_WRITABLE,
  ...reminderCodec,
  defaults: (patch, context) => {
    const kind = encodeText(patch.kind) || 'general'
    const repeat = reminderRepeatOfPatch(patch.repeat)
    const timeZone = encodeText(patch.timeZone) || 'UTC'
    const explicitFireAt = asText(patch.fireAt)
    // The service derives a pattern reminder's first fire from its repeat; the
    // offline-create path must do the same, or a daily/weekly reminder synced
    // without a fireAt would fire at the edit instant instead of its local
    // time. A one-off with neither an explicit fireAt nor a (sync-resolved)
    // link keeps the edit instant as its best available anchor.
    const fireAt = normalizeInstantText(
      explicitFireAt ??
        reminderFireAt({
          repeat: Option.getOrElse(
            asReminderRepeat(repeat),
            onceReminderRepeat,
          ),
          timeZone,
          now: context.clientUpdatedAt,
          explicitFireAt: null,
          linkInstant: null,
        }) ??
        context.clientUpdatedAt,
    )
    return {
      id: context.entityId,
      type: 'reminder',
      title: encodeText(patch.title),
      note: asText(patch.note),
      color: asText(patch.color),
      kind,
      tier: reminderTierFor(kind as ReminderType),
      repeat,
      fireAt,
      offsetMinutes: encodeInt(patch.offsetMinutes),
      link: Option.getOrElse(asReminderLink(patch.link), noReminderLink),
      silencedUntil: normalizeInstantText(asText(patch.silencedUntil)),
      timeZone,
      ownerId: context.userId,
      householdId: context.householdId,
      visibility: createdVisibility('reminder', patch.visibility),
      createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
    }
  },
  merge: input => {
    const next = mergeFields({}, input)
    // Type drives tier: re-derive after every merge so a kind change cannot
    // leave a stale critical/normal flag (and a patch cannot forge one).
    next.tier = reminderTierFor(next.kind as ReminderType)
    // Keep the scheduling columns canonical so the sweep's TEXT comparison is
    // an instant ordering, whichever device wrote the patch.
    next.fireAt = normalizeInstantText(next.fireAt)
    next.silencedUntil =
      next.silencedUntil === null
        ? null
        : normalizeInstantText(next.silencedUntil)
    return next
  },
  /**
   * Silence and delete must also expire any dispatch already owed, so a held
   * row cannot push after the owner changed their mind (ADR-0005 §5). The
   * statement is gated on this write actually landing, so a lost CAS leaves
   * the ledger untouched.
   */
  index: ({ state }) => {
    const silenced = typeof state.data.silencedUntil === 'string'
    if (state.deletedAt === null && !silenced) return []
    return [
      sql`
        UPDATE reminder_dispatches SET push_outcome = 'expired'
        WHERE reminder_id = ${state.entityId}
          AND response IS NULL
          AND push_outcome IN ('pending', 'failed')
          AND EXISTS (
            SELECT 1 FROM reminders
            WHERE id = ${state.entityId}
              AND version = ${state.version}
              AND updated_at = ${state.updatedAt}
          )
      `,
    ]
  },
  insert: state =>
    insertStatement(sql, REMINDER_TABLE, {
      values: reminderStateValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, REMINDER_TABLE, {
      id: state.entityId,
      values: reminderStateValues(state),
      expectedVersion,
    }),
})
