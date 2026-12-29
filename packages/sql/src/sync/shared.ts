import { Effect, Schema } from 'effect'
import { type SqlClient, type SqlError, Statement } from 'effect/sql'
import {
  EventTiming,
  HabitFrequency,
  LocalDate,
  ReminderLink,
  ReminderRepeat,
  defaultVisibilityFor,
  normalizeInstant,
  resolveCreateVisibility,
  type ValidationIssue,
  type SyncEntityType,
  type Visibility,
  type VisibilityAggregate,
  visibilityPolicyOf,
} from '@tali/domain'
import { type BudgetGuardState } from '../budget-guard.js'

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
  readonly clientUpdatedAt: string
  readonly budget: BudgetGuardState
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
export const withRegistryDefaults = (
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

export const encodeText = (value: unknown): string =>
  typeof value === 'string' ? value : ''
export const encodeInt = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0

export const asBit = (value: unknown): boolean => value === true || value === 1
export const asText = (value: unknown): string | null =>
  typeof value === 'string' ? value : null
const isVisibility = (value: unknown): value is Visibility =>
  value === 'private' || value === 'shared'

/**
 * A row's stored visibility. Writes always supply one; this is the read-side
 * fallback, and it falls back to the aggregate's policy default rather than
 * silently biasing every unknown value to `shared`.
 */
export const storedVisibility = (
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
export const createdVisibility = (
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
export const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

export const asEventTiming = Schema.decodeUnknownOption(EventTiming)
export const asHabitFrequency = Schema.decodeUnknownOption(HabitFrequency)
export const asReminderRepeat = Schema.decodeUnknownOption(ReminderRepeat)
export const asReminderLink = Schema.decodeUnknownOption(ReminderLink)
export const asStringArray = (value: unknown): ReadonlyArray<string> => {
  const parsed = parseJson(value)
  return Array.isArray(parsed)
    ? parsed.filter(entry => typeof entry === 'string')
    : []
}
export const asNullableInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null

// ── Field guards (client patches) ─────────────────────────────────────────

export const isString: SyncFieldGuard = value => typeof value === 'string'
export const isNullableString: SyncFieldGuard = value =>
  value === null || typeof value === 'string'
export const isBoolean: SyncFieldGuard = value => typeof value === 'boolean'
export const isInt: SyncFieldGuard = value =>
  typeof value === 'number' && Number.isInteger(value)
export const isStringArray: SyncFieldGuard = value =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string')
export const isOneOf =
  (...allowed: ReadonlyArray<string>): SyncFieldGuard =>
  value =>
    typeof value === 'string' && allowed.includes(value)
export const isNullableOneOf =
  (...allowed: ReadonlyArray<string>): SyncFieldGuard =>
  value =>
    value === null || (typeof value === 'string' && allowed.includes(value))
export const isJson: SyncFieldGuard = value => {
  if (value === null || value === undefined) return true
  const kind = typeof value
  return (
    kind === 'string' ||
    kind === 'number' ||
    kind === 'boolean' ||
    kind === 'object'
  )
}
export const isJsonArray: SyncFieldGuard = value => Array.isArray(value)
/** Local calendar date `YYYY-MM-DD` (a habit entry's day). */
export const isLocalDate: SyncFieldGuard = Schema.is(LocalDate)
export const isNullableIntInRange =
  (minimum: number, maximum: number): SyncFieldGuard =>
  value =>
    value === null ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= minimum &&
      value <= maximum)

// ── Generic merge / hydrate helpers ───────────────────────────────────────

export const mergeFields = (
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
export const syncValues = (
  state: SyncEntityState,
): Record<string, unknown> => ({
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
export const withSchema = <A>(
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
export const normalizeInstantText = (value: unknown): unknown =>
  typeof value === 'string' ? normalizeInstant(value) : value

// ── Purge hooks (ticket #85) ─────────────────────────────────────────────

/**
 * Drop an item's `item_tags` joins when the item is hard-deleted. The gate is
 * "not live": the hook runs before the row delete, so a row restored between
 * the purge selection and the batch keeps its joins.
 */
export const purgeItemTagJoins =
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
export const purgeNoteSearch =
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
export const purgeTagReferences =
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
export const purgeProjectReferences =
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
