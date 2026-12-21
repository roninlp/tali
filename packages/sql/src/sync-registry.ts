import { Effect, Option, Predicate, Schema } from 'effect'
import { type SqlClient, type SqlError, Statement } from 'effect/sql'
import {
  BudgetCategory,
  BudgetCard,
  BudgetGroup,
  BudgetGroupMonth,
  BudgetMonth,
  BudgetTransaction,
  SavingsEntry,
  SavingsPot,
  budgetMonthKeyOfDate,
  validateBudgetCategory,
  validateBudgetCard,
  validateBudgetGroup,
  validateBudgetGroupMonth,
  validateBudgetMonth,
  validateBudgetTransaction,
  validateSavingsEntry,
  validateSavingsPot,
  Event,
  EventTiming,
  Habit,
  HabitEntry,
  HabitFrequency,
  habitFrequencyHistoryAfter,
  type HabitFrequencyChange,
  List,
  LocalDate,
  localDateIn,
  localDateInOption,
  Note,
  normalizePersian,
  Occasion,
  Project,
  Reminder,
  ReminderLink,
  ReminderRepeat,
  type ReminderType,
  TimestampUtc,
  allDayEventTiming,
  dailyHabitFrequency,
  decodeReminderLink,
  noReminderLink,
  onceReminderRepeat,
  sameHabitFrequency,
  timedEventTiming,
  defaultVisibilityFor,
  exceptionsAfterSeriesEdit,
  normalizeEventTiming,
  normalizeInstant,
  resolveCreateVisibility,
  successorTask,
  validateEvent,
  validateListItem,
  validateTask,
  type ValidationIssue,
  Tag,
  Task,
  type SyncEntityType,
  type Visibility,
  type VisibilityAggregate,
  visibilityPolicyOf,
} from '@tali/domain'
import { reminderFireAt, reminderTierFor } from '@tali/domain/reminder-policy'
import {
  BUDGET_CARD_TABLE,
  BUDGET_CATEGORY_TABLE,
  BUDGET_GROUP_MONTH_TABLE,
  BUDGET_GROUP_TABLE,
  BUDGET_MONTH_TABLE,
  BUDGET_TRANSACTION_TABLE,
  SAVINGS_ENTRY_TABLE,
  SAVINGS_POT_TABLE,
} from './budget-repo.js'
import { insertStatement, selectList, updateStatement } from './columns.js'
import { EVENT_TABLE } from './event-repo.js'
import { HABIT_ENTRY_TABLE } from './habit-entry-repo.js'
import { HABIT_TABLE } from './habit-repo.js'
import { LIST_TABLE } from './list-repo.js'
import { LIST_ITEM_TABLE } from './planning-list-item-repo.js'
import { NOTE_TABLE } from './note-repo.js'
import { OCCASION_TABLE } from './occasion-repo.js'
import { PROJECT_TABLE } from './project-repo.js'
import { REMINDER_TABLE } from './reminder-repo.js'
import { TAG_TABLE } from './tag-repo.js'
import { TASK_TABLE } from './task-repo.js'

/**
 * The sync entity registry (ticket #34; column descriptors #115).
 *
 * Before this module the sync engine hard-coded `list_items` for its table,
 * writable fields and hydration. The registry is the single place that maps a
 * `SyncEntityType` to:
 *
 * - the D1 **table** and its trusted column projection — both generated from
 *   the aggregate's **column descriptor** (`columns.ts`, #115), the one place
 *   each synced table's physical columns are declared; a repo and its
 *   registry entry can no longer drift apart;
 * - the **writable-field allowlist** a client patch may set, with a value
 *   guard per field;
 * - the **hydration codec** (the aggregate's real `Model.Class` from #33, so
 *   the wire payload is validated against the same contract as the repos);
 * - the `INSERT`/`UPDATE` statements the push batch uses, also generated
 *   from the descriptor, with every value bound as a parameter so a client
 *   can never choose a column name.
 *
 * Units are pure metadata plus the per-aggregate write glue. The fields every
 * aggregate shares — the scope columns (`household_id`, `owner_id`,
 * `visibility`), the soft-delete column (`deleted_at`) and the no-op LWW
 * merge — are registry defaults (#115), so a definition states only what
 * actually varies.
 *
 * ## The `listItem` entity

 * `list_items` was born the Slice 1 scaffold table and later extended in
 * place by `0005_core_planning.sql` with the real ListItem columns. Two wire
 * vocabularies coexisted until #39: the scaffold names (`title`/`checked`/
 * `sortOrder`) and the aggregate's own (`name`/`done`/`order`), with every
 * sync write dual-writing both column sets. Ticket #119 retired the scaffold:
 * the entity now speaks the aggregate's field names only, migration 0015
 * dropped the scaffold columns, and the writable map accepts the real names
 * alone (`order` is the wire field for the physical `ordering` column).
 */

// ── Row state ─────────────────────────────────────────────────────────────

export interface SyncEntityState {
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly householdId: string | null
  readonly ownerId: string
  readonly visibility: Visibility
  readonly version: number
  readonly updatedAt: string
  readonly deletedAt: string | null
  readonly data: Record<string, unknown>
}

/** Server-managed fields the domain models require but the wire payload omits. */
export interface SyncEntityMeta {
  readonly version: number
  readonly updatedAt: string
  readonly deletedAt: string | null
}

export type SyncRawRow = Record<string, unknown>

export interface SyncCreateContext {
  readonly entityId: string
  readonly userId: string
  readonly householdId: string
  readonly now: string
  readonly clientUpdatedAt: string
  /** The pusher's preference zone: the default for a created row naming none. */
  readonly timeZone: string
}

export interface SyncMergeInput {
  readonly current: Record<string, unknown>
  readonly patch: Record<string, unknown>
  /** Is the incoming edit newer than the stored `updatedAt` (LWW)? */
  readonly incomingNewer: boolean
  /** True when the push's `baseVersion` was behind the stored row. */
  readonly conflict: boolean
  /**
   * Patched fields whose stored value still equals the client's `base`: no
   * other writer changed them, so a conflict applies them whatever the clocks
   * say. Absent for an entry without a base (whole-patch LWW).
   */
  readonly uncontested?: ReadonlySet<string>
  /** The server's commit instant. */
  readonly now: string
}

/** Fallback LWW merge shared by every aggregate (see `docs/sync-protocol-draft.md` §6). */
export interface SyncMergeDefaults {
  readonly current: Record<string, unknown>
  readonly patch: Record<string, unknown>
  readonly incomingNewer: boolean
  readonly conflict: boolean
  readonly uncontested?: ReadonlySet<string>
}

export type SyncFieldGuard = (value: unknown) => boolean

/** The scope columns every aggregate shares (pull/bootstrap filtering). */
export interface SyncScopeColumns {
  readonly householdId: string
  readonly ownerId: string
  readonly visibility: string
}

export const SYNC_SCOPE_COLUMNS: SyncScopeColumns = {
  householdId: 'household_id',
  ownerId: 'owner_id',
  visibility: 'visibility',
}

export interface SyncEntityDefinition {
  readonly entityType: SyncEntityType
  readonly table: string
  /** Trusted SELECT list: physical columns aliased to the camelCase wire names. */
  readonly select: string
  /**
   * Household/owner scoping columns (pull/bootstrap filtering). Optional: the
   * registry defaults every aggregate to the shared set below.
   */
  readonly scope?: SyncScopeColumns
  /**
   * Soft-delete tombstone column. Optional: the registry defaults to
   * `deleted_at`.
   */
  readonly softDeleteColumn?: string
  /** Client-patchable fields and their value guards. */
  readonly writable: ReadonlyMap<string, SyncFieldGuard>
  /**
   * Fields whose presence with an invalid value must **reject** the entry
   * instead of being dropped by the sanitizer (the shared default). Used where a
   * dropped value would silently write something the user did not ask for —
   * a habit entry's day, habit or status (#63).
   */
  readonly strict?: ReadonlyArray<string>
  /** Done-wins: the field + value that a completion beats a concurrent edit with. */
  readonly completion?: { readonly field: string; readonly value: unknown }
  /** Data for an offline insert, before validation. */
  readonly defaults: (
    patch: Record<string, unknown>,
    context: SyncCreateContext,
  ) => Record<string, unknown>
  /** D1 row → data payload (best-effort: tombstones may not satisfy the model). */
  readonly hydrate: (row: SyncRawRow) => Record<string, unknown>
  /** Strict decode boundary for client-authored data; throws a `SchemaError`. */
  readonly validate: (
    data: Record<string, unknown>,
    meta: SyncEntityMeta,
  ) => Record<string, unknown>
  /**
   * The aggregate's domain invariants (`validateTask`, …) — the same function
   * its RPC service calls. The push runs it on every upsert's validated data
   * and rejects a violation as `InvalidPatch`; deletes never run it. It is not
   * part of `validate`, which also re-checks service writes and must keep
   * accepting a row stored before the rule existed.
   */
  readonly invariant?: (
    data: Record<string, unknown>,
  ) => ValidationIssue | undefined
  /**
   * Merge a patch into the stored data (§6 LWW + completion). Optional: the
   * registry defaults to the shared `mergeFields` LWW, which already honours
   * this definition's `completion` rule.
   */
  readonly merge?: (input: SyncMergeInput) => Record<string, unknown>
  readonly insert: (state: SyncEntityState) => Statement.Statement<unknown>
  readonly update: (
    state: SyncEntityState,
    expectedVersion: number,
  ) => Statement.Statement<unknown>
  /**
   * Optional statements that maintain a derived index next to the row (the
   * note search index, #41).
   *
   * They run **after** the entity write, in the same batch, and every one of
   * them is gated on the row reaching the version this write stamped: if the
   * compare-and-set lost, the index keeps the text it already has instead of
   * describing a row that never landed.
   *
   * The hook receives the merged row plus what the caller knows about the
   * change, so it can skip work that cannot affect the index. Skipping only
   * removes statements; it never weakens the version/timestamp gate on the
   * statements that still run.
   */
  readonly index?: (
    input: SyncIndexInput,
  ) => ReadonlyArray<Statement.Statement<unknown>>
  /**
   * Optional statements for a hard delete (the 30-day trash purge, #85).
   *
   * They run **before** the row delete, in the same batch, so a purge owns its
   * derived state (`notes_fts`, `item_tags`) and any references that would
   * otherwise be silently repaired by a foreign key. Gating follows the same
   * rule as `index`: a concurrent restore must survive, so a cleanup of the
   * row's own derived state checks that the row is not live.
   */
  readonly purge?: (
    input: SyncPurgeInput,
  ) => ReadonlyArray<Statement.Statement<unknown>>
  /**
   * Optional parent row this entity belongs to (a habit entry logs a habit).
   *
   * The engine resolves it before planning a write so a child can never carry a
   * wider visibility than its parent or point at another household's row, even
   * when the client forgets to send `visibility`.
   */
  readonly parent?: SyncParentRule
  /**
   * Optional server-side successor for a write (task recurrence, #38).
   *
   * The push calls this **once per entry**, with the row state before and after
   * the merge, and appends the returned insert + feed + ledger in the same
   * batch. `insert` must be gated on the parent reaching `parentVersion`, so a
   * completion whose CAS lost can never leave an orphan successor.
   */
  readonly spawn?: (input: SyncSpawnInput) => SyncSpawn | undefined
  /**
   * Optional push-time authorization hook for aggregates whose writes depend
   * on another row's state (a transaction inside a closed budget month).
   * Runs before a write is planned; returning a rejection turns the entry into
   * a non-retryable `rejected` result.
   */
  readonly guard?: (
    input: SyncGuardInput,
  ) => Effect.Effect<SyncGuardRejection | undefined, SqlError.SqlError>
}

export interface SyncGuardInput {
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly householdId: string
  readonly op: 'upsert' | 'delete'
  readonly current?: SyncEntityState | undefined
  readonly patch: Record<string, unknown>
  /** Server commit instant and the pusher's preference zone. */
  readonly now: string
  readonly timeZone: string
}

export interface SyncGuardRejection {
  readonly code: string
  readonly message: string
}

/** Input to an aggregate's `index` hook (ticket #41). */
export interface SyncIndexInput {
  /** The row after this write, already merged and validated. */
  readonly state: SyncEntityState
  /** The row before this write; absent when the entry inserted the row. */
  readonly previous?: SyncEntityState | undefined
  /** The sanitized client patch, when the caller has one. */
  readonly patch?: Record<string, unknown> | undefined
}

/** A parent reference resolved by the sync engine (see `parent` above). */
export interface SyncParentRule {
  /** Aggregate type of the parent row. */
  readonly entityType: SyncEntityType
  /** Data/patch field naming the parent id. */
  readonly field: string
  /** Physical column holding the parent id (the purge uses SQL, not patches). */
  readonly column: string
  /**
   * How the child's visibility follows the parent (ADR-0011):
   *
   * - `copy` — exactly the parent's value on every write (a habit entry).
   * - `ceiling` — a private parent forces private; a shared parent lets the
   *   child stay narrower (a private item inside a shared list).
   */
  readonly visibility: 'copy' | 'ceiling'
  /**
   * Whether a missing parent id is acceptable. Default `false` (required).
   * Only the legacy `listItem` wire shape that never had a list id may omit
   * it; an explicit/dangling parent id is rejected. An explicit visibility on
   * such a legacy orphan is forced `private` (owner-only); an omitted one
   * keeps the old shared default.
   */
  readonly optional?: boolean
  /**
   * Whether purging the parent also removes its children (default `true`).
   * `listItem` opts out: items carry their own tombstones and are purged by
   * their own definition, not as a hard cascade.
   */
  readonly cascade?: boolean
}

/** Input to an aggregate's `purge` hook (ticket #85). */
export interface SyncPurgeInput {
  /** The tombstoned row ids this chunk is deleting. */
  readonly ids: ReadonlyArray<string>
  /** The cron tick's nominal instant, for reference repairs. */
  readonly now: string
  /** The retention cutoff; also the "still live?" boundary for derived state. */
  readonly cutoff: string
}

export interface SyncSpawnInput {
  /** The row before this entry; `undefined` for an insert. */
  readonly previous: SyncEntityState | undefined
  /** The row this entry writes (already merged and validated). */
  readonly next: SyncEntityState
  readonly now: string
}

export interface SyncSpawn {
  /** The already-validated successor row. */
  readonly state: SyncEntityState
  /** The completed instance this successor belongs to. */
  readonly parentId: string
  /** The parent version the insert is gated on (the write's new version). */
  readonly parentVersion: number
  /** Gated child INSERT; must run immediately before the child feed append. */
  readonly insert: (state: SyncEntityState) => Statement.Statement<unknown>
  /** Child `item_tags` joins, run after the feed/ledger (gated on the child row). */
  readonly joins?: (
    state: SyncEntityState,
  ) => ReadonlyArray<Statement.Statement<unknown>>
}

export interface SyncRegistry {
  readonly get: (
    entityType: SyncEntityType,
  ) => ResolvedSyncEntityDefinition | undefined
  readonly all: () => ReadonlyArray<ResolvedSyncEntityDefinition>
}

/**
 * A definition with the registry's defaults applied — what the sync engine,
 * the purge and the services see.
 *
 * Authoring a definition only states what actually varies (`entityType`,
 * `table`, `select`, the allowlist, the codecs and hooks); `makeSyncRegistry`
 * fills in the fields every aggregate shares (#115).
 */
export type ResolvedSyncEntityDefinition = SyncEntityDefinition &
  Required<Pick<SyncEntityDefinition, 'scope' | 'softDeleteColumn' | 'merge'>>

/** The tombstone column every aggregate shares. */
const SOFT_DELETE_COLUMN = 'deleted_at'

/** Fill in the fields every aggregate carries the same way. */
const withRegistryDefaults = (
  definition: SyncEntityDefinition,
): ResolvedSyncEntityDefinition => ({
  ...definition,
  scope: definition.scope ?? SYNC_SCOPE_COLUMNS,
  softDeleteColumn: definition.softDeleteColumn ?? SOFT_DELETE_COLUMN,
  // The shared field-level LWW already honours this definition's
  // done-wins rule through its `completion`.
  merge: definition.merge ?? (input => mergeFields(definition, input)),
})

// ── Value codecs (D1 has no boolean/nullable types beyond SQLite's affinity) ─
// The write-side codecs live with the descriptors (`columns.ts`); the ones
// here are the read-side normalisers the hydration paths share.

const encodeText = (value: unknown): string =>
  typeof value === 'string' ? value : ''
const encodeInt = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0

const asBit = (value: unknown): boolean => value === true || value === 1
const asText = (value: unknown): string | null =>
  typeof value === 'string' ? value : null
const isVisibility = (value: unknown): value is Visibility =>
  value === 'private' || value === 'shared'

/**
 * A row's stored visibility. Writes always supply one; this is the read-side
 * fallback, and it falls back to the aggregate's policy default rather than
 * silently biasing every unknown value to `shared`.
 */
const storedVisibility = (
  aggregate: VisibilityAggregate,
  value: unknown,
): Visibility => (isVisibility(value) ? value : defaultVisibilityFor(aggregate))

/**
 * The visibility an insert writes.
 *
 * Fixed classes ignore whatever the patch carries (the schema edge rejects it
 * anyway); shareable classes honour the user's choice; an inherited child uses
 * the parent value the sync engine resolved before `defaults` ran, falling back
 * to the policy default only for a delete-only tombstone with no parent.
 */
const createdVisibility = (
  aggregate: VisibilityAggregate,
  value: unknown,
): Visibility =>
  visibilityPolicyOf(aggregate)._tag === 'inherited'
    ? isVisibility(value)
      ? value
      : defaultVisibilityFor(aggregate)
    : resolveCreateVisibility(
        aggregate,
        isVisibility(value) ? value : undefined,
      )
const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

const asEventTiming = Schema.decodeUnknownOption(EventTiming)
const asHabitFrequency = Schema.decodeUnknownOption(HabitFrequency)
const asReminderRepeat = Schema.decodeUnknownOption(ReminderRepeat)
const asReminderLink = Schema.decodeUnknownOption(ReminderLink)
const asStringArray = (value: unknown): ReadonlyArray<string> => {
  const parsed = parseJson(value)
  return Array.isArray(parsed)
    ? parsed.filter(entry => typeof entry === 'string')
    : []
}
const asNullableInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null

// ── Field guards (client patches) ─────────────────────────────────────────

const isString: SyncFieldGuard = value => typeof value === 'string'
const isNullableString: SyncFieldGuard = value =>
  value === null || typeof value === 'string'
const isBoolean: SyncFieldGuard = value => typeof value === 'boolean'
const isInt: SyncFieldGuard = value =>
  typeof value === 'number' && Number.isInteger(value)
const isStringArray: SyncFieldGuard = value =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string')
const isOneOf =
  (...allowed: ReadonlyArray<string>): SyncFieldGuard =>
  value =>
    typeof value === 'string' && allowed.includes(value)
const isNullableOneOf =
  (...allowed: ReadonlyArray<string>): SyncFieldGuard =>
  value =>
    value === null || (typeof value === 'string' && allowed.includes(value))
const isJson: SyncFieldGuard = value => {
  if (value === null || value === undefined) return true
  const kind = typeof value
  return (
    kind === 'string' ||
    kind === 'number' ||
    kind === 'boolean' ||
    kind === 'object'
  )
}
const isJsonArray: SyncFieldGuard = value => Array.isArray(value)
/** Local calendar date `YYYY-MM-DD` (a habit entry's day). */
const isLocalDate: SyncFieldGuard = Schema.is(LocalDate)
const isNullableIntInRange =
  (minimum: number, maximum: number): SyncFieldGuard =>
  value =>
    value === null ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= minimum &&
      value <= maximum)

// ── Generic merge / hydrate helpers ───────────────────────────────────────

const mergeFields = (
  definition: Pick<SyncEntityDefinition, 'completion'>,
  input: SyncMergeDefaults,
): Record<string, unknown> => {
  const next: Record<string, unknown> = { ...input.current }
  // A fast-path patch is authoritative (the client wrote against the version we
  // hold). On a conflict a field nobody else changed since the client's base
  // applies; a field both sides changed goes to the newer edit (LWW).
  // Untouched fields keep the server value.
  if (!input.conflict || input.incomingNewer) Object.assign(next, input.patch)
  else
    for (const field of input.uncontested ?? [])
      if (field in input.patch) next[field] = input.patch[field]
  if (input.conflict && definition.completion !== undefined) {
    const { field, value } = definition.completion
    if (input.current[field] === value || input.patch[field] === value)
      next[field] = value
  }
  return next
}

const stripServerFields = (
  data: Record<string, unknown>,
): Record<string, unknown> => {
  const copy = { ...data }
  delete copy.version
  delete copy.updatedAt
  delete copy.deletedAt
  return copy
}

// ── Registry write glue (#115) ─────────────────────────────────────────────

/**
 * The registry's field values for one row write.
 *
 * The aggregate's own fields come from the already-validated (or
 * `defaults`-built) data payload; the server-managed identity and
 * bookkeeping come from the write's state. The per-aggregate helpers below
 * only add the fallbacks the hand-written statements carried (a missing
 * `createdAt` anchors to the commit instant, a garbage zone to `UTC`, …);
 * the descriptor's codecs do the storage encoding for both writers.
 */
const syncValues = (state: SyncEntityState): Record<string, unknown> => ({
  ...state.data,
  id: state.entityId,
  type: state.entityType,
  ownerId: state.ownerId,
  householdId: state.householdId,
  visibility: state.visibility,
  createdAt: asText(state.data.createdAt) ?? state.updatedAt,
  updatedAt: state.updatedAt,
  version: state.version,
  deletedAt: state.deletedAt,
})

/**
 * Bind an aggregate's real #33 schema as the hydration/decode boundary.
 *
 * `normalize` maps a D1 row into the model's plain shape (0/1 booleans, JSON
 * TEXT columns). `validate` is strict and used for client-authored data;
 * `hydrate` is best-effort because a tombstone inserted from a delete-only
 * patch may not satisfy the aggregate's field constraints — the envelope still
 * carries `deletedAt`, so the client drops the row regardless.
 */
const withSchema = <A>(
  schema: Schema.Top,
  normalize: (row: SyncRawRow) => Record<string, unknown>,
): Pick<SyncEntityDefinition, 'hydrate' | 'validate'> => {
  const encode = (value: A): Record<string, unknown> =>
    stripServerFields(
      Schema.encodeSync(schema as never)(value as never) as Record<
        string,
        unknown
      >,
    )
  const metaOf = (row: SyncRawRow): SyncEntityMeta => ({
    version: encodeInt(row.version),
    updatedAt: encodeText(row.updatedAt),
    deletedAt: asText(row.deletedAt),
  })
  return {
    validate: (data, meta) => {
      const decoded = Schema.decodeUnknownSync(schema as never)({
        ...data,
        ...meta,
      } as never) as A
      return encode(decoded)
    },
    hydrate: row => {
      const data = normalize(row)
      const decoded = Schema.decodeUnknownOption(schema as never)({
        ...data,
        ...metaOf(row),
      } as never)
      return decoded._tag === 'Some' ? encode(decoded.value as A) : data
    },
  }
}

/** The stored (canonical UTC) form of an instant field, when it is one. */
const normalizeInstantText = (value: unknown): unknown =>
  typeof value === 'string' ? normalizeInstant(value) : value

// ── Purge hooks (ticket #85) ─────────────────────────────────────────────

/**
 * Drop an item's `item_tags` joins when the item is hard-deleted. The gate is
 * "not live": the hook runs before the row delete, so a row restored between
 * the purge selection and the batch keeps its joins.
 */
const purgeItemTagJoins =
  (
    sql: SqlClient.SqlClient,
    entityType: SyncEntityType,
    table: string,
  ): NonNullable<SyncEntityDefinition['purge']> =>
  input => [
    sql`
      DELETE FROM item_tags
      WHERE item_type = ${entityType}
        AND ${sql.in('item_id', input.ids)}
        AND NOT EXISTS (
          SELECT 1 FROM ${sql.literal(table)} AS live
          WHERE live.id = item_tags.item_id AND live.deleted_at IS NULL
        )
    `,
  ]

/** Drop a note's FTS5 row when the note is hard-deleted (same "not live" gate). */
const purgeNoteSearch =
  (sql: SqlClient.SqlClient): NonNullable<SyncEntityDefinition['purge']> =>
  input => [
    sql`
      DELETE FROM notes_fts
      WHERE ${sql.in('note_id', input.ids)}
        AND NOT EXISTS (
          SELECT 1 FROM notes AS live
          WHERE live.id = notes_fts.note_id AND live.deleted_at IS NULL
        )
    `,
  ]

/**
 * Remove a purged tag id from the denormalized `tag_ids` JSON on live items,
 * bump their version and append a feed row — the same contract as any other
 * mutation, so mirrors converge instead of showing a dead tag chip.
 *
 * The feed insert runs before the update in the same batch, using the version
 * the update is about to write. `json_group_array` returns NULL for an empty
 * set, hence the `COALESCE(..., '[]')`.
 */
const purgeTagReferences =
  (sql: SqlClient.SqlClient): NonNullable<SyncEntityDefinition['purge']> =>
  input => {
    const tables: ReadonlyArray<{
      readonly table: string
      readonly entityType: SyncEntityType
    }> = [
      { table: 'tasks', entityType: 'task' },
      { table: 'notes', entityType: 'note' },
      { table: 'list_items', entityType: 'listItem' },
    ]
    // The ids are bound once as a JSON array: they appear three times in the
    // UPDATE, and a 40-id chunk as `sql.in` lists would bind 121 parameters,
    // over D1's 100-per-query limit.
    const purgedIds = sql`SELECT purged.value FROM json_each(${JSON.stringify(input.ids)}) AS purged`
    return tables.flatMap(({ table, entityType }) => {
      const tableRef = sql.literal(table)
      const hasTag = sql`EXISTS (
        SELECT 1 FROM json_each(${tableRef}.tag_ids) AS tag
        WHERE tag.value IN (${purgedIds})
      )`
      const tagNotLive = sql`NOT EXISTS (
        SELECT 1 FROM tags
        WHERE id IN (${purgedIds}) AND deleted_at IS NULL
      )`
      return [
        sql`
          INSERT INTO change_feed
            (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility,
             prev_visibility)
          SELECT household_id, ${entityType}, id, 'upsert', version + 1, ${input.now},
                 owner_id, visibility, visibility
          FROM ${tableRef}
          WHERE deleted_at IS NULL AND ${hasTag} AND ${tagNotLive}
        `,
        sql`
          UPDATE ${tableRef}
          SET tag_ids = COALESCE((
                SELECT json_group_array(tag.value)
                FROM json_each(${tableRef}.tag_ids) AS tag
                WHERE tag.value NOT IN (${purgedIds})
              ), '[]'),
              version = version + 1,
              updated_at = ${input.now}
          WHERE deleted_at IS NULL AND ${hasTag} AND ${tagNotLive}
        `,
      ]
    })
  }

/**
 * A project's `ON DELETE SET NULL` would silently null live tasks'
 * `project_id` without a version bump or feed row, leaving every mirror
 * permanently behind. Repair the references first, as real mutations: append
 * the feed rows from the current row state, then update the rows in the same
 * batch, before the project delete.
 */
const purgeProjectReferences =
  (sql: SqlClient.SqlClient): NonNullable<SyncEntityDefinition['purge']> =>
  input => {
    const projectNotLive = sql`NOT EXISTS (
      SELECT 1 FROM projects
      WHERE ${sql.in('id', input.ids)} AND deleted_at IS NULL
    )`
    return [
      sql`
        INSERT INTO change_feed
          (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility,
             prev_visibility)
        SELECT household_id, 'task', id, 'upsert', version + 1, ${input.now},
               owner_id, visibility, visibility
        FROM tasks
        WHERE deleted_at IS NULL AND ${sql.in('project_id', input.ids)} AND ${projectNotLive}
      `,
      sql`
        UPDATE tasks
        SET project_id = NULL, version = version + 1, updated_at = ${input.now}
        WHERE deleted_at IS NULL AND ${sql.in('project_id', input.ids)} AND ${projectNotLive}
      `,
    ]
  }

// ── Task ──────────────────────────────────────────────────────────────────

const taskCodec = withSchema<Task>(Task, row => ({
  id: String(row.id),
  type: 'task',
  title: encodeText(row.title),
  description: asText(row.description),
  status: encodeText(row.status),
  priority: encodeText(row.priority),
  dueAt: asText(row.dueAt),
  dueDate: asText(row.dueDate),
  timeZone: encodeText(row.timeZone),
  projectId: asText(row.projectId),
  tagIds: asStringArray(row.tagIds),
  color: asText(row.color),
  recurrence: parseJson(row.recurrence),
  recurrenceMode: asText(row.recurrenceMode),
  startedAt: asText(row.startedAt),
  completedAt: asText(row.completedAt),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('task', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

/**
 * The gated child `INSERT` for a spawn (task recurrence, #38). It only lands
 * when the parent row really reached `done` at the write's new version; a lost
 * CAS leaves no orphan. `recurrence_parent_id` is not part of the wire schema,
 * so this statement is the only writer of that internal column on the push
 * path. The partial unique index on the column makes it at-most-once.
 */
const insertSpawnedTask = (
  sql: SqlClient.SqlClient,
  state: SyncEntityState,
  parentId: string,
  parentVersion: number,
) =>
  insertStatement(sql, TASK_TABLE, {
    values: syncValues(state),
    extra: [{ column: 'recurrence_parent_id', value: parentId }],
    gate: sql`
      EXISTS (
        SELECT 1 FROM tasks
        WHERE id = ${parentId}
          AND version = ${parentVersion}
          AND status = 'done'
      )
    `,
    onConflict: true,
  })

const TASK_WRITABLE: ReadonlyMap<string, SyncFieldGuard> = new Map([
  ['title', isString],
  ['description', isNullableString],
  ['status', isOneOf('todo', 'doing', 'done')],
  ['priority', isOneOf('high', 'medium', 'low')],
  ['dueAt', isNullableString],
  ['dueDate', isNullableString],
  ['timeZone', isString],
  ['projectId', isNullableString],
  ['tagIds', isStringArray],
  ['color', isNullableString],
  // The rule object is validated structurally by the Task schema below; the
  // guard only rejects non-JSON scalars.
  ['recurrence', isJson],
  ['recurrenceMode', isNullableOneOf('onCompletion', 'onDueDate')],
  ['visibility', isOneOf('private', 'shared')],
])

/** Tag joins for a freshly spawned successor, gated on the inserted row. */
const spawnedTaskTagJoins = (
  sql: SqlClient.SqlClient,
  state: SyncEntityState,
): ReadonlyArray<Statement.Statement<unknown>> =>
  state.householdId === null
    ? []
    : asStringArray(state.data.tagIds).flatMap(tagId => [
        sql`
        INSERT INTO item_tags (item_id, item_type, tag_id, household_id, created_at)
        SELECT ${state.entityId}, 'task', ${tagId}, ${state.householdId}, ${state.updatedAt}
        WHERE EXISTS (
          SELECT 1 FROM tasks
          WHERE id = ${state.entityId}
            AND version = ${state.version}
            AND updated_at = ${state.updatedAt}
        )
        AND EXISTS (SELECT 1 FROM tags WHERE id = ${tagId})
        ON CONFLICT DO NOTHING
      `,
      ])

// A completed task beats a concurrent rename, like a checked list item.
const TASK_COMPLETION = { field: 'status', value: 'done' }

const taskDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => ({
  entityType: 'task',
  table: TASK_TABLE.table,
  select: selectList(TASK_TABLE, { syncManaged: true }),
  writable: TASK_WRITABLE,
  completion: TASK_COMPLETION,
  invariant: data => validateTask(data as never),
  purge: purgeItemTagJoins(sql, 'task', 'tasks'),
  ...taskCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'task',
    title: encodeText(patch.title),
    description: asText(patch.description),
    status: encodeText(patch.status) || 'todo',
    priority: encodeText(patch.priority) || 'medium',
    dueAt: normalizeInstantText(asText(patch.dueAt)),
    dueDate: asText(patch.dueDate),
    // Same default as the RPC create: the owner's preference zone, so a
    // dated task without a zone is not silently bucketed in UTC.
    timeZone: encodeText(patch.timeZone) || context.timeZone,
    projectId: asText(patch.projectId),
    tagIds: Array.isArray(patch.tagIds) ? patch.tagIds : [],
    color: asText(patch.color),
    recurrence: patch.recurrence ?? null,
    recurrenceMode:
      patch.recurrence === null || patch.recurrence === undefined
        ? null
        : patch.recurrenceMode === 'onCompletion' ||
            patch.recurrenceMode === 'onDueDate'
          ? patch.recurrenceMode
          : 'onDueDate',
    startedAt: null,
    completedAt: null,
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('task', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  merge: input => {
    const next = mergeFields({ completion: TASK_COMPLETION }, input)
    next.dueAt = normalizeInstantText(next.dueAt)
    // Recurrence rule and mode are one unit: a rule without a mode defaults to
    // the fixed schedule, and clearing the rule clears the mode. This keeps a
    // partial client patch from leaving a half-configured series.
    if (next.recurrence === null || next.recurrence === undefined) {
      next.recurrence = null
      next.recurrenceMode = null
    } else if (
      next.recurrenceMode !== 'onCompletion' &&
      next.recurrenceMode !== 'onDueDate'
    ) {
      next.recurrenceMode = 'onDueDate'
    }
    // Lifecycle stamps are server-side (FR-TASK-02). #36 owns the task
    // service; sync keeps the same rule so an offline completion is coherent.
    if (next.status === 'done') {
      if (next.completedAt === null) next.completedAt = input.now
    } else {
      next.completedAt = null
    }
    if (next.status === 'doing' && next.startedAt === null)
      next.startedAt = input.now
    return next
  },
  /**
   * Server-side successor generation for an offline completion (#38). Runs
   * only on a live transition into `done`; `successorTask` is the same builder
   * `TaskService` uses, so the date/mode semantics cannot drift between the
   * RPC and sync paths.
   */
  spawn: ({ previous, next, now }) => {
    if (next.deletedAt !== null) return undefined
    if (previous === undefined) return undefined
    if (previous.data.status === 'done' || next.data.status !== 'done')
      return undefined

    const completed = new Task({
      ...next.data,
      id: next.entityId,
      version: next.version,
      updatedAt: next.updatedAt,
      deletedAt: next.deletedAt,
    } as never)
    const child = successorTask(completed, now)
    if (child === null) return undefined
    const state: SyncEntityState = {
      entityType: 'task',
      entityId: child.id,
      householdId: child.householdId,
      ownerId: child.ownerId,
      visibility: child.visibility,
      version: child.version,
      updatedAt: child.updatedAt,
      deletedAt: null,
      data: taskCodec.validate(
        { ...child },
        {
          version: child.version,
          updatedAt: child.updatedAt,
          deletedAt: null,
        },
      ),
    }
    return {
      parentId: next.entityId,
      parentVersion: next.version,
      state,
      insert: childState =>
        insertSpawnedTask(sql, childState, next.entityId, next.version),
      joins: childState => spawnedTaskTagJoins(sql, childState),
    }
  },
  insert: state =>
    insertStatement(sql, TASK_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, TASK_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

// ── Project ───────────────────────────────────────────────────────────────

const projectCodec = withSchema<Project>(Project, row => ({
  id: String(row.id),
  type: 'project',
  title: encodeText(row.title),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('project', row.visibility),
  color: asText(row.color),
  createdAt: encodeText(row.createdAt),
}))

const projectDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => ({
  entityType: 'project',
  table: PROJECT_TABLE.table,
  select: selectList(PROJECT_TABLE, { syncManaged: true }),
  writable: new Map([
    ['title', isString],
    ['color', isNullableString],
  ]),
  // Household visibility is fixed (ADR-0011): a patch that tries to choose one
  // is rejected by the sync service's policy guard before this definition runs.
  purge: purgeProjectReferences(sql),
  ...projectCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'project',
    title: encodeText(patch.title),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('project', patch.visibility),
    color: asText(patch.color),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, PROJECT_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, PROJECT_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

// ── Tag ───────────────────────────────────────────────────────────────────

const tagCodec = withSchema<Tag>(Tag, row => ({
  id: String(row.id),
  type: 'tag',
  name: encodeText(row.name),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('tag', row.visibility),
  color: asText(row.color),
  createdAt: encodeText(row.createdAt),
}))

const tagDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => ({
  entityType: 'tag',
  table: TAG_TABLE.table,
  select: selectList(TAG_TABLE, { syncManaged: true }),
  writable: new Map([
    ['name', isString],
    ['color', isNullableString],
  ]),
  purge: input => [
    ...purgeTagReferences(sql)(input),
    sql`
      DELETE FROM item_tags
      WHERE ${sql.in('tag_id', input.ids)}
        AND NOT EXISTS (
          SELECT 1 FROM tags AS live
          WHERE live.id = item_tags.tag_id AND live.deleted_at IS NULL
        )
    `,
  ],
  ...tagCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'tag',
    name: encodeText(patch.name),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('tag', patch.visibility),
    color: asText(patch.color),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, TAG_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, TAG_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

// ── List ──────────────────────────────────────────────────────────────────

const listSchemaCodec = withSchema<List>(List, row => ({
  id: String(row.id),
  type: 'list',
  title: encodeText(row.title),
  description: asText(row.description),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('list', row.visibility),
  color: asText(row.color),
  icon: asText(row.icon),
  sort: encodeText(row.sort),
  checkedPlacement: encodeText(row.checkedPlacement),
  createdAt: encodeText(row.createdAt),
}))

/**
 * `lastWriterId` is server-managed attribution (#39). It is carried in the
 * hydrated list data for the "updated by" label but is not in the List model or
 * the client-writable allowlist, so a patch can never forge it.
 */
const listCodec = {
  validate: (
    data: Record<string, unknown>,
    meta: SyncEntityMeta,
  ): Record<string, unknown> => {
    const encoded = listSchemaCodec.validate(data, meta)
    // The List model has no attribution field; keep the server-managed value
    // across the codec so a merge of an untouched row is still a no-op.
    return typeof data.lastWriterId === 'string'
      ? { ...encoded, lastWriterId: data.lastWriterId }
      : encoded
  },
  hydrate: (row: SyncRawRow): Record<string, unknown> => ({
    ...listSchemaCodec.hydrate(row),
    lastWriterId: asText(row.lastWriterId),
  }),
}

const listDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => ({
  entityType: 'list',
  table: LIST_TABLE.table,
  select: selectList(LIST_TABLE, { syncManaged: true }),
  writable: new Map([
    ['title', isString],
    ['description', isNullableString],
    ['color', isNullableString],
    ['icon', isNullableString],
    ['sort', isOneOf('manual', 'alpha', 'status')],
    ['checkedPlacement', isOneOf('inPlace', 'bottom')],
    ['visibility', isOneOf('private', 'shared')],
  ]),
  ...listCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'list',
    title: encodeText(patch.title),
    description: asText(patch.description),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('list', patch.visibility),
    color: asText(patch.color),
    icon: asText(patch.icon),
    sort: encodeText(patch.sort) || 'manual',
    checkedPlacement: encodeText(patch.checkedPlacement) || 'bottom',
    lastWriterId: context.userId,
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, LIST_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, LIST_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

// ── ListItem ──────────────────────────────

/**
 * Hydrate a `list_items` row into the aggregate's own field names. The wire
 * field for the physical `ordering` column is `order` (the model's name); the
 * descriptor quotes the SELECT alias because `order` is an SQL keyword.
 */
const listItemNormalize = (row: SyncRawRow): Record<string, unknown> => ({
  id: String(row.id),
  type: 'listItem',
  name: encodeText(row.name),
  done: asBit(row.done),
  order: encodeInt(row.order),
  listId: asText(row.listId),
  checkedAt: asText(row.checkedAt),
  color: asText(row.color),
  tagIds: asStringArray(row.tagIds),
  lastWriterId: asText(row.lastWriterId),
  ownerId: encodeText(row.ownerId),
  visibility: storedVisibility('listItem', row.visibility),
  createdAt: encodeText(row.createdAt),
})

const LIST_ITEM_COMPLETION = { field: 'done', value: true }

const listItemDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => {
  // `validate` is identity: the wire predates strict aggregate validation, and
  // rows the engine must still accept do not satisfy the #33 model — a
  // delete-only tombstone has no `name`, and a pre-#39 orphan row has no
  // `listId` (the parent link below stays optional for both). The value
  // guards live in the writable map and `defaults` instead; the domain
  // invariant (a non-blank name) is the `invariant` hook below.
  const validateIdentity = (
    data: Record<string, unknown>,
  ): Record<string, unknown> => data
  return {
    entityType: 'listItem',
    table: LIST_ITEM_TABLE.table,
    select: selectList(LIST_ITEM_TABLE, { syncManaged: true }),
    writable: new Map([
      ['name', isString],
      ['done', isBoolean],
      ['order', isInt],
      ['listId', isNullableString],
      ['color', isNullableString],
      ['tagIds', isStringArray],
      ['visibility', isOneOf('private', 'shared')],
    ]),
    // Checklist done-wins: "I ticked it" beats "I renamed it" (§6.3).
    completion: LIST_ITEM_COMPLETION,
    // Items inherit the list's visibility but may be narrower (ADR-0011). The
    // parent link stays optional: a delete-only tombstone patch carries no
    // `listId`, and the pre-#39 orphan rows never had one. When it is absent
    // the sync service forces the item private (owner-only) rather than
    // letting a missing parent choose a visibility.
    parent: {
      entityType: 'list',
      field: 'listId',
      column: 'list_id',
      visibility: 'ceiling',
      optional: true,
      cascade: false,
    },
    purge: purgeItemTagJoins(sql, 'listItem', 'list_items'),
    defaults: (patch, context) => {
      const done = patch.done === true
      return {
        id: context.entityId,
        type: 'listItem',
        name: encodeText(patch.name),
        done,
        order: encodeInt(patch.order),
        listId: asText(patch.listId),
        checkedAt: done ? context.now : null,
        color: asText(patch.color),
        tagIds: Array.isArray(patch.tagIds) ? patch.tagIds : [],
        lastWriterId: context.userId,
        ownerId: context.userId,
        visibility: createdVisibility('listItem', patch.visibility),
        createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
      }
    },
    hydrate: row => listItemNormalize(row),
    validate: validateIdentity,
    invariant: data => validateListItem({ name: encodeText(data.name) }),
    merge: input => {
      const next = mergeFields({ completion: LIST_ITEM_COMPLETION }, input)
      // The completion audit column follows the done flag. On a ticked-wins
      // conflict the original `checkedAt` is preserved.
      next.checkedAt =
        next.done === true
          ? input.current.done === true
            ? (input.current.checkedAt ?? null)
            : input.now
          : null
      return next
    },
    insert: state =>
      insertStatement(sql, LIST_ITEM_TABLE, {
        values: syncValues(state),
        onConflict: true,
      }),
    update: (state, expectedVersion) =>
      updateStatement(sql, LIST_ITEM_TABLE, {
        id: state.entityId,
        values: syncValues(state),
        expectedVersion,
      }),
  }
}

// ── Note ──────────────────────────────────────────────────────────────────

const noteCodec = withSchema<Note>(Note, row => ({
  id: String(row.id),
  type: 'note',
  title: encodeText(row.title),
  body: parseJson(row.body),
  plainText: encodeText(row.plainText),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('note', row.visibility),
  color: asText(row.color),
  isPinned: asBit(row.isPinned),
  isArchived: asBit(row.isArchived),
  tagIds: asStringArray(row.tagIds),
  createdAt: encodeText(row.createdAt),
}))

const noteDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => ({
  entityType: 'note',
  table: NOTE_TABLE.table,
  select: selectList(NOTE_TABLE, { syncManaged: true }),
  writable: new Map([
    ['title', isString],
    ['body', isJson],
    ['plainText', isString],
    ['color', isNullableString],
    ['isPinned', isBoolean],
    ['isArchived', isBoolean],
    ['tagIds', isStringArray],
    ['visibility', isOneOf('private', 'shared')],
  ]),
  purge: input => [
    ...purgeNoteSearch(sql)(input),
    ...purgeItemTagJoins(sql, 'note', 'notes')(input),
  ],
  ...noteCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'note',
    title: encodeText(patch.title),
    body: patch.body === undefined ? null : patch.body,
    plainText: encodeText(patch.plainText),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('note', patch.visibility),
    color: asText(patch.color),
    isPinned: patch.isPinned === true,
    isArchived: patch.isArchived === true,
    tagIds: Array.isArray(patch.tagIds) ? patch.tagIds : [],
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, NOTE_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, NOTE_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
  /**
   * The note search index (#41).
   *
   * The index holds the **folded** title and body (`normalizePersian`), so a
   * note written in one Persian spelling is found by the other. Both
   * statements are gated on the note row having reached this write's
   * version/timestamp: a lost compare-and-set therefore leaves the index
   * describing the row that is actually stored.
   *
   * The first statement drops the note's previous index row, the second
   * writes the new one — both inside the same batch as the row write, so the
   * index never lags behind a committed note.
   *
   * A write that leaves the indexed text alone (pin, archive, tag, colour or
   * visibility changes) has nothing to rewrite, so the pair is skipped. The
   * comparison is on the **merged** values rather than a list of patch fields:
   * title and plainText are the only inputs to the index, so any other field
   * changing is covered without this hook knowing which fields those are.
   * An insert has no previous row and always indexes.
   */
  index: ({ state, previous }) => {
    if (
      previous !== undefined &&
      previous.data.title === state.data.title &&
      previous.data.plainText === state.data.plainText
    ) {
      return []
    }
    const noteId = state.entityId
    const title = normalizePersian(encodeText(state.data.title))
    const body = normalizePersian(encodeText(state.data.plainText))
    const landed = sql`
      EXISTS (
        SELECT 1 FROM notes
        WHERE id = ${noteId} AND version = ${state.version} AND updated_at = ${state.updatedAt}
      )
    `
    return [
      sql`DELETE FROM notes_fts WHERE note_id = ${noteId} AND ${landed}`,
      sql`
        INSERT INTO notes_fts (note_id, search_title, search_body)
        SELECT ${noteId}, ${title}, ${body} WHERE ${landed}
      `,
    ]
  },
})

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

const eventDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => ({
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

const habitDefinition = (sql: SqlClient.SqlClient): SyncEntityDefinition => ({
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

const habitEntryDefinition = (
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

const reminderDefinition = (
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
const occasionDefinition = (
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

// ── Budgeting ──────────────────────────────────────────────────────────────

const isPositiveInt: SyncFieldGuard = value =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
const isNonNegativeInt: SyncFieldGuard = value =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

const isFutureBudgetDate = (date: unknown, input: SyncGuardInput): boolean => {
  if (typeof date !== 'string') return false
  try {
    return date > localDateIn(input.now, input.timeZone)
  } catch {
    return false
  }
}

const checkBudgetCategories = (
  sql: SqlClient.SqlClient,
  input: SyncGuardInput,
  categoryIds: ReadonlyArray<string>,
  options?: {
    readonly excludeGroupId?: string
    readonly excludeGroupMonthId?: string
    readonly monthKey?: string
  },
): Effect.Effect<SyncGuardRejection | undefined, SqlError.SqlError> =>
  Effect.gen(function* () {
    if (categoryIds.length === 0) return undefined
    if (new Set(categoryIds).size !== categoryIds.length) {
      return {
        code: 'InvalidPatch',
        message: 'A category may appear only once in a group',
      }
    }

    const categoryRows = yield* sql<{
      readonly id: string
      readonly kind: string
    }>`
      SELECT id, kind FROM budget_categories
      WHERE household_id = ${input.householdId}
        AND deleted_at IS NULL
        AND id IN (SELECT value FROM json_each(${JSON.stringify(categoryIds)}))
    `
    if (categoryRows.length !== categoryIds.length) {
      return {
        code: 'BudgetCategoryInvalid',
        message: 'A budget group references a missing category',
      }
    }
    if (categoryRows.some(row => row.kind !== 'expense')) {
      return {
        code: 'BudgetCategoryInvalid',
        message: 'Budget groups may only contain expense categories',
      }
    }

    if (options?.excludeGroupId !== undefined) {
      const otherGroups = yield* sql<{
        readonly id: string
        readonly categoryIds: unknown
      }>`
        SELECT id, category_ids AS "categoryIds" FROM budget_groups
        WHERE household_id = ${input.householdId}
          AND deleted_at IS NULL
          AND id <> ${options.excludeGroupId}
      `
      for (const group of otherGroups) {
        const otherIds = asStringArray(group.categoryIds)
        if (categoryIds.some(id => otherIds.includes(id))) {
          return {
            code: 'BudgetCategoryInMultipleGroups',
            message: 'A category can belong to only one budget group',
          }
        }
      }
    }

    if (
      options?.excludeGroupMonthId !== undefined &&
      options.monthKey !== undefined
    ) {
      const otherSnapshots = yield* sql<{
        readonly id: string
        readonly categoryIds: unknown
      }>`
        SELECT id, category_ids AS "categoryIds" FROM budget_group_months
        WHERE household_id = ${input.householdId}
          AND month_key = ${options.monthKey}
          AND deleted_at IS NULL
          AND id <> ${options.excludeGroupMonthId}
      `
      for (const snapshot of otherSnapshots) {
        const otherIds = asStringArray(snapshot.categoryIds)
        if (categoryIds.some(id => otherIds.includes(id))) {
          return {
            code: 'BudgetCategoryInMultipleGroups',
            message:
              'A category can belong to only one budget group in a month',
          }
        }
      }
    }

    return undefined
  })

const budgetCategoryGuard =
  (sql: SqlClient.SqlClient) =>
  (
    input: SyncGuardInput,
  ): Effect.Effect<SyncGuardRejection | undefined, SqlError.SqlError> =>
    Effect.gen(function* () {
      if (input.op === 'delete') return undefined
      const previousKind = input.current?.data.kind
      const nextKind = input.patch.kind
      if (
        typeof previousKind === 'string' &&
        typeof nextKind === 'string' &&
        previousKind !== nextKind
      ) {
        const rows = yield* sql<{ readonly id: string }>`
          SELECT id FROM budget_transactions
          WHERE household_id = ${input.householdId}
            AND category_id = ${input.entityId}
            AND deleted_at IS NULL
          LIMIT 1
        `
        if (rows.length > 0) {
          return {
            code: 'BudgetCategoryKindLocked',
            message:
              'A category kind cannot change once transactions reference it',
          }
        }
      }
      return undefined
    })

const budgetGroupGuard =
  (sql: SqlClient.SqlClient) =>
  (
    input: SyncGuardInput,
  ): Effect.Effect<SyncGuardRejection | undefined, SqlError.SqlError> =>
    Effect.gen(function* () {
      if (input.op === 'delete') return undefined
      const raw =
        input.patch.categoryIds !== undefined
          ? input.patch.categoryIds
          : input.current?.data.categoryIds
      if (!Array.isArray(raw) || raw.some(entry => typeof entry !== 'string')) {
        return undefined
      }
      return yield* checkBudgetCategories(
        sql,
        input,
        raw as ReadonlyArray<string>,
        { excludeGroupId: input.entityId },
      )
    })

const savingsEntryGuard =
  (sql: SqlClient.SqlClient) =>
  (
    input: SyncGuardInput,
  ): Effect.Effect<SyncGuardRejection | undefined, SqlError.SqlError> =>
    Effect.gen(function* () {
      if (
        input.current !== undefined &&
        input.current.data.sourceMonthKey !== null &&
        input.current.data.sourceMonthKey !== undefined
      ) {
        return {
          code: 'BudgetSettlementEntryReadOnly',
          message: 'A leftover move is changed by reopening its month',
        }
      }

      if (input.op !== 'delete') {
        const date = input.patch.date ?? input.current?.data.date
        if (isFutureBudgetDate(date, input)) {
          return {
            code: 'BudgetFutureDate',
            message: 'A savings entry cannot be dated in the future',
          }
        }
      }

      const oldData =
        input.current !== undefined && input.current.deletedAt === null
          ? input.current.data
          : undefined
      const nextData =
        input.op === 'delete'
          ? undefined
          : {
              potId:
                typeof input.patch.potId === 'string'
                  ? input.patch.potId
                  : oldData?.potId,
              amount:
                typeof input.patch.amount === 'number'
                  ? input.patch.amount
                  : oldData?.amount,
              kind:
                typeof input.patch.kind === 'string'
                  ? input.patch.kind
                  : oldData?.kind,
            }

      const contribution = (kind: unknown, amount: unknown): number => {
        if (typeof amount !== 'number' || !Number.isFinite(amount)) return 0
        return kind === 'withdrawal' ? -amount : amount
      }

      const affectedPots = new Set<string>()
      if (typeof oldData?.potId === 'string') affectedPots.add(oldData.potId)
      if (typeof nextData?.potId === 'string') affectedPots.add(nextData.potId)

      for (const potId of affectedPots) {
        const rows = yield* sql<{ readonly balance: number | null }>`
          SELECT COALESCE(
            SUM(CASE WHEN kind = 'deposit' THEN amount ELSE -amount END),
            0
          ) AS balance
          FROM savings_entries
          WHERE household_id = ${input.householdId}
            AND pot_id = ${potId}
            AND deleted_at IS NULL
        `
        let balance = Number(rows[0]?.balance ?? 0)
        if (oldData !== undefined && oldData.potId === potId) {
          balance -= contribution(oldData.kind, oldData.amount)
        }
        if (nextData !== undefined && nextData.potId === potId) {
          balance += contribution(nextData.kind, nextData.amount)
        }
        if (balance < 0) {
          return {
            code: 'SavingsPotInsufficient',
            message: 'The savings pot balance would become negative',
          }
        }
      }

      return undefined
    })

const budgetCategoryCodec = withSchema<BudgetCategory>(BudgetCategory, row => ({
  id: String(row.id),
  type: 'budgetCategory',
  name: encodeText(row.name),
  kind: encodeText(row.kind) === 'income' ? 'income' : 'expense',
  color: asText(row.color),
  archivedAt: asText(row.archivedAt),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('budgetCategory', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

const budgetCategoryDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'budgetCategory',
  table: BUDGET_CATEGORY_TABLE.table,
  select: selectList(BUDGET_CATEGORY_TABLE, { syncManaged: true }),
  writable: new Map([
    ['name', isString],
    ['kind', isOneOf('income', 'expense')],
    ['color', isNullableString],
    ['archivedAt', isNullableString],
  ]),
  ...budgetCategoryCodec,
  invariant: data => validateBudgetCategory(data),
  guard: budgetCategoryGuard(sql),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'budgetCategory',
    name: encodeText(patch.name),
    kind: patch.kind === 'income' ? 'income' : 'expense',
    color: asText(patch.color),
    archivedAt: asText(patch.archivedAt),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('budgetCategory', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, BUDGET_CATEGORY_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, BUDGET_CATEGORY_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

const budgetCardCodec = withSchema<BudgetCard>(BudgetCard, row => ({
  id: String(row.id),
  type: 'budgetCard',
  name: encodeText(row.name),
  color: asText(row.color),
  archivedAt: asText(row.archivedAt),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('budgetCard', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

const budgetCardDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'budgetCard',
  table: BUDGET_CARD_TABLE.table,
  select: selectList(BUDGET_CARD_TABLE, { syncManaged: true }),
  writable: new Map([
    ['name', isString],
    ['color', isNullableString],
    ['archivedAt', isNullableString],
  ]),
  ...budgetCardCodec,
  invariant: data => validateBudgetCard(data),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'budgetCard',
    name: encodeText(patch.name),
    color: asText(patch.color),
    archivedAt: asText(patch.archivedAt),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('budgetCard', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, BUDGET_CARD_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, BUDGET_CARD_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

const budgetGroupCodec = withSchema<BudgetGroup>(BudgetGroup, row => ({
  id: String(row.id),
  type: 'budgetGroup',
  name: encodeText(row.name),
  color: asText(row.color),
  defaultAmount: encodeInt(row.defaultAmount),
  categoryIds: asStringArray(row.categoryIds),
  archivedAt: asText(row.archivedAt),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('budgetGroup', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

const budgetGroupDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'budgetGroup',
  table: BUDGET_GROUP_TABLE.table,
  select: selectList(BUDGET_GROUP_TABLE, { syncManaged: true }),
  writable: new Map([
    ['name', isString],
    ['color', isNullableString],
    ['defaultAmount', isNonNegativeInt],
    ['categoryIds', isStringArray],
    ['archivedAt', isNullableString],
  ]),
  ...budgetGroupCodec,
  invariant: data => validateBudgetGroup(data),
  guard: budgetGroupGuard(sql),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'budgetGroup',
    name: encodeText(patch.name),
    color: asText(patch.color),
    defaultAmount: Number.isInteger(patch.defaultAmount)
      ? Number(patch.defaultAmount)
      : 0,
    categoryIds: Array.isArray(patch.categoryIds)
      ? patch.categoryIds.filter(entry => typeof entry === 'string')
      : [],
    archivedAt: asText(patch.archivedAt),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('budgetGroup', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, BUDGET_GROUP_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, BUDGET_GROUP_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

const budgetGroupMonthCodec = withSchema<BudgetGroupMonth>(
  BudgetGroupMonth,
  row => ({
    id: String(row.id),
    type: 'budgetGroupMonth',
    groupId: encodeText(row.groupId),
    monthKey: encodeText(row.monthKey),
    name: encodeText(row.name),
    color: asText(row.color),
    allocation: encodeInt(row.allocation),
    categoryIds: asStringArray(row.categoryIds),
    ownerId: encodeText(row.ownerId),
    householdId: encodeText(row.householdId),
    visibility: storedVisibility('budgetGroupMonth', row.visibility),
    createdAt: encodeText(row.createdAt),
  }),
)

const budgetGroupMonthGuard =
  (sql: SqlClient.SqlClient) =>
  (
    input: SyncGuardInput,
  ): Effect.Effect<SyncGuardRejection | undefined, SqlError.SqlError> =>
    Effect.gen(function* () {
      const months = new Set<string>()
      const previousMonth = input.current?.data.monthKey
      if (typeof previousMonth === 'string') months.add(previousMonth)
      const nextMonth = input.patch.monthKey
      if (typeof nextMonth === 'string') months.add(nextMonth)
      for (const monthKey of months) {
        const rows = yield* sql<{ readonly id: string }>`
          SELECT id FROM budget_months
          WHERE household_id = ${input.householdId}
            AND month_key = ${monthKey}
            AND status = 'closed'
            AND deleted_at IS NULL
          LIMIT 1
        `
        if (rows.length > 0) {
          return {
            code: 'BudgetMonthClosed',
            message: `Month ${monthKey} is closed`,
          }
        }
      }

      if (input.op === 'delete') return undefined
      const raw =
        input.patch.categoryIds !== undefined
          ? input.patch.categoryIds
          : input.current?.data.categoryIds
      const monthKey =
        typeof input.patch.monthKey === 'string'
          ? input.patch.monthKey
          : typeof input.current?.data.monthKey === 'string'
            ? input.current.data.monthKey
            : undefined
      if (
        !Array.isArray(raw) ||
        raw.some(entry => typeof entry !== 'string') ||
        monthKey === undefined
      ) {
        return undefined
      }
      return yield* checkBudgetCategories(
        sql,
        input,
        raw as ReadonlyArray<string>,
        { excludeGroupMonthId: input.entityId, monthKey },
      )
    })

const budgetGroupMonthDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'budgetGroupMonth',
  table: BUDGET_GROUP_MONTH_TABLE.table,
  select: selectList(BUDGET_GROUP_MONTH_TABLE, { syncManaged: true }),
  writable: new Map([
    ['groupId', isString],
    ['monthKey', isString],
    ['name', isString],
    ['color', isNullableString],
    ['allocation', isNonNegativeInt],
    ['categoryIds', isStringArray],
  ]),
  ...budgetGroupMonthCodec,
  invariant: data => validateBudgetGroupMonth(data),
  guard: budgetGroupMonthGuard(sql),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'budgetGroupMonth',
    groupId: encodeText(patch.groupId),
    monthKey: encodeText(patch.monthKey),
    name: encodeText(patch.name),
    color: asText(patch.color),
    allocation: Number.isInteger(patch.allocation)
      ? Number(patch.allocation)
      : 0,
    categoryIds: Array.isArray(patch.categoryIds)
      ? patch.categoryIds.filter(entry => typeof entry === 'string')
      : [],
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('budgetGroupMonth', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, BUDGET_GROUP_MONTH_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, BUDGET_GROUP_MONTH_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

const budgetMonthCodec = withSchema<BudgetMonth>(BudgetMonth, row => ({
  id: String(row.id),
  type: 'budgetMonth',
  monthKey: encodeText(row.monthKey),
  status: encodeText(row.status) === 'closed' ? 'closed' : 'open',
  closedAt: asText(row.closedAt),
  color: asText(row.color),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('budgetMonth', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

const budgetMonthDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'budgetMonth',
  table: BUDGET_MONTH_TABLE.table,
  select: selectList(BUDGET_MONTH_TABLE, { syncManaged: true }),
  writable: new Map(),
  ...budgetMonthCodec,
  invariant: data => validateBudgetMonth(data),
  guard: () =>
    Effect.succeed({
      code: 'BudgetMonthServerOnly',
      message: 'Budget months are changed through settlement actions',
    }),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'budgetMonth',
    monthKey: encodeText(patch.monthKey),
    status: patch.status === 'closed' ? 'closed' : 'open',
    closedAt: asText(patch.closedAt),
    color: asText(patch.color),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('budgetMonth', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, BUDGET_MONTH_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, BUDGET_MONTH_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

const budgetTransactionCodec = withSchema<BudgetTransaction>(
  BudgetTransaction,
  row => ({
    id: String(row.id),
    type: 'budgetTransaction',
    amount: encodeInt(row.amount),
    categoryId: encodeText(row.categoryId),
    cardId: asText(row.cardId),
    date: encodeText(row.date),
    note: asText(row.note),
    color: asText(row.color),
    ownerId: encodeText(row.ownerId),
    householdId: encodeText(row.householdId),
    visibility: storedVisibility('budgetTransaction', row.visibility),
    createdAt: encodeText(row.createdAt),
  }),
)

const budgetTransactionGuard =
  (sql: SqlClient.SqlClient) =>
  (
    input: SyncGuardInput,
  ): Effect.Effect<SyncGuardRejection | undefined, SqlError.SqlError> =>
    Effect.gen(function* () {
      const months = new Set<string>()
      const addMonth = (date: unknown): void => {
        if (typeof date !== 'string') return
        try {
          months.add(budgetMonthKeyOfDate(date))
        } catch {
          // An invalid date is rejected by the schema/invariant path.
        }
      }
      addMonth(input.current?.data.date)
      if (input.op !== 'delete') {
        const date = input.patch.date ?? input.current?.data.date
        if (isFutureBudgetDate(date, input)) {
          return {
            code: 'BudgetFutureDate',
            message: 'A transaction cannot be dated in the future',
          }
        }
        addMonth(input.patch.date)
      }
      for (const monthKey of months) {
        const rows = yield* sql<{ readonly id: string }>`
          SELECT id FROM budget_months
          WHERE household_id = ${input.householdId}
            AND month_key = ${monthKey}
            AND status = 'closed'
            AND deleted_at IS NULL
          LIMIT 1
        `
        if (rows.length > 0) {
          return {
            code: 'BudgetMonthClosed',
            message: `Month ${monthKey} is closed`,
          }
        }
      }
      return undefined
    })

const budgetTransactionDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'budgetTransaction',
  table: BUDGET_TRANSACTION_TABLE.table,
  select: selectList(BUDGET_TRANSACTION_TABLE, { syncManaged: true }),
  writable: new Map([
    ['amount', isPositiveInt],
    ['categoryId', isString],
    ['cardId', isNullableString],
    ['date', isLocalDate],
    ['note', isNullableString],
  ]),
  ...budgetTransactionCodec,
  invariant: data => validateBudgetTransaction(data),
  guard: budgetTransactionGuard(sql),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'budgetTransaction',
    amount: Number.isInteger(patch.amount) ? Number(patch.amount) : 0,
    categoryId: encodeText(patch.categoryId),
    cardId: asText(patch.cardId),
    date: encodeText(patch.date) || context.clientUpdatedAt.slice(0, 10),
    note: asText(patch.note),
    color: asText(patch.color),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('budgetTransaction', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, BUDGET_TRANSACTION_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, BUDGET_TRANSACTION_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

const savingsPotCodec = withSchema<SavingsPot>(SavingsPot, row => ({
  id: String(row.id),
  type: 'savingsPot',
  name: encodeText(row.name),
  color: asText(row.color),
  archivedAt: asText(row.archivedAt),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('savingsPot', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

const savingsPotDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'savingsPot',
  table: SAVINGS_POT_TABLE.table,
  select: selectList(SAVINGS_POT_TABLE, { syncManaged: true }),
  writable: new Map([
    ['name', isString],
    ['color', isNullableString],
    ['archivedAt', isNullableString],
  ]),
  ...savingsPotCodec,
  invariant: data => validateSavingsPot(data),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'savingsPot',
    name: encodeText(patch.name),
    color: asText(patch.color),
    archivedAt: asText(patch.archivedAt),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('savingsPot', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, SAVINGS_POT_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, SAVINGS_POT_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

const savingsEntryCodec = withSchema<SavingsEntry>(SavingsEntry, row => ({
  id: String(row.id),
  type: 'savingsEntry',
  potId: encodeText(row.potId),
  amount: encodeInt(row.amount),
  kind: encodeText(row.kind) === 'withdrawal' ? 'withdrawal' : 'deposit',
  date: encodeText(row.date),
  note: asText(row.note),
  sourceMonthKey: asText(row.sourceMonthKey),
  sourceGroupId: asText(row.sourceGroupId),
  color: asText(row.color),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('savingsEntry', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

const savingsEntryDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'savingsEntry',
  table: SAVINGS_ENTRY_TABLE.table,
  select: selectList(SAVINGS_ENTRY_TABLE, { syncManaged: true }),
  writable: new Map([
    ['potId', isString],
    ['amount', isPositiveInt],
    ['kind', isOneOf('deposit', 'withdrawal')],
    ['date', isLocalDate],
    ['note', isNullableString],
  ]),
  ...savingsEntryCodec,
  invariant: data => validateSavingsEntry(data),
  guard: savingsEntryGuard(sql),
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'savingsEntry',
    potId: encodeText(patch.potId),
    amount: Number.isInteger(patch.amount) ? Number(patch.amount) : 0,
    kind: patch.kind === 'withdrawal' ? 'withdrawal' : 'deposit',
    date: encodeText(patch.date) || context.clientUpdatedAt.slice(0, 10),
    note: asText(patch.note),
    sourceMonthKey: null,
    sourceGroupId: null,
    color: asText(patch.color),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('savingsEntry', patch.visibility),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, SAVINGS_ENTRY_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, SAVINGS_ENTRY_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

// ── Registry ──────────────────────────────────────────────────────────────

/**
 * Aggregates that sync today. Other `ItemType`s still reject as unsupported.
 *
 * `SyncEntityType`'s union is built from the domain's exported list (#117),
 * so the `satisfies` below validates every member against that list at
 * compile time. The registry's definitions must cover exactly these keys;
 * `apps/api/test/sync-registry.test.ts` asserts that at run time, because a
 * hand-written definitions array cannot be checked by the type checker alone.
 */
export const SYNC_ENTITY_TYPES = [
  'task',
  'project',
  'tag',
  'list',
  'listItem',
  'note',
  'event',
  'habit',
  'habitEntry',
  'reminder',
  'occasion',
  'budgetCategory',
  'budgetCard',
  'budgetGroup',
  'budgetGroupMonth',
  'budgetMonth',
  'budgetTransaction',
  'savingsPot',
  'savingsEntry',
] as const satisfies ReadonlyArray<SyncEntityType>

export const makeSyncRegistry = (sql: SqlClient.SqlClient): SyncRegistry => {
  const definitions = [
    taskDefinition(sql),
    projectDefinition(sql),
    tagDefinition(sql),
    listDefinition(sql),
    listItemDefinition(sql),
    noteDefinition(sql),
    eventDefinition(sql),
    habitDefinition(sql),
    habitEntryDefinition(sql),
    reminderDefinition(sql),
    occasionDefinition(sql),
    budgetCategoryDefinition(sql),
    budgetCardDefinition(sql),
    budgetGroupDefinition(sql),
    budgetGroupMonthDefinition(sql),
    budgetMonthDefinition(sql),
    budgetTransactionDefinition(sql),
    savingsPotDefinition(sql),
    savingsEntryDefinition(sql),
  ].map(withRegistryDefaults)
  const byType = new Map<SyncEntityType, ResolvedSyncEntityDefinition>(
    definitions.map(definition => [definition.entityType, definition]),
  )
  return {
    get: entityType => byType.get(entityType),
    all: () => definitions,
  }
}
