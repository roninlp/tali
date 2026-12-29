import {
  Context,
  Data,
  DateTime,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
} from 'effect'
import type { Statement } from 'effect/sql'
import {
  type ChangeFeedEntry,
  defaultVisibilityFor,
  resolveInheritedVisibility,
  type SyncBootstrapResponse,
  type SyncEntityRow,
  SyncEntityType,
  type SyncPullResponse,
  SyncPushEntry,
  type SyncPushResponse,
  type SyncPushResult,
  type ValidationIssue,
  type Visibility,
  visibilityPolicyOf,
  sameSyncValue,
} from '@tali/domain'
import {
  entityKey,
  isBudgetEntity,
  SyncRepo,
  SyncRepoLive,
  type AppliedMutation,
  type BootstrapKey,
  type EntityRef,
  type FeedRow,
  type ResolvedSyncEntityDefinition,
  type SyncEntityMeta,
  type SyncEntityState,
} from '@tali/sql'

/**
 * The server-side sync engine (tickets #18, #34, `docs/sync-protocol-draft.md`).
 *
 * Pull reads the household-scoped `change_feed` and hydrates the latest row
 * state; push dedupes, resolves conflicts field-by-field (tombstone →
 * delete-wins → done-wins → LWW), and commits every write in one D1 batch.
 * A constraint failure is attributed to entry groups by bounded recursive
 * bisection (`MAX_ISOLATION_BATCHES`), never a linear per-entry sweep.
 * The server is the single resolver: clients adopt the returned row.
 *
 * Which aggregates sync, their tables, writable-field allowlists and hydration
 * schemas live in the registry (`packages/sql/src/sync-registry.ts`). This
 * service only drives the protocol and stays aggregate-agnostic.
 */

/** The retained `change_feed` window; the nightly purge enforces it. */
export const FEED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
// Soft cap for hydrated JSON. Always admit one row so a large note can
// progress. Feed metadata and visibility cascades are never truncated.
const MAX_PAGE_DATA_BYTES = 512 * 1024
const encodedSize = (row: SyncEntityRow) =>
  new TextEncoder().encode(JSON.stringify(row)).byteLength

const DEFAULT_PULL_LIMIT = 500
const MAX_PULL_LIMIT = 1000
const MAX_PUSH_ENTRIES = 200

/**
 * The bootstrap keyset token: the last page row's `(updatedAt, entityType,
 * entityId)` as a JSON tuple. Clients treat it as opaque.
 */
const BootstrapPageToken = Schema.fromJsonString(
  Schema.Tuple([Schema.String, SyncEntityType, Schema.String]),
)
const decodePageToken = Schema.decodeUnknownOption(BootstrapPageToken)
const encodePageToken = Schema.encodeSync(BootstrapPageToken)

/** A bootstrap `pageToken` as a keyset position, or `undefined` if malformed. */
export const decodeBootstrapPageToken = (
  token: string,
): BootstrapKey | undefined =>
  Option.match(decodePageToken(token), {
    onNone: () => undefined,
    onSome: ([updatedAt, entityType, entityId]) => ({
      updatedAt,
      entityType,
      entityId,
    }),
  })

const bootstrapPageToken = (key: BootstrapKey): string =>
  encodePageToken([key.updatedAt, key.entityType, key.entityId])

/**
 * Hard ceiling on the D1 batches one push may issue, including its first
 * (happy-path) attempt, while attributing a constraint failure to entry
 * groups. Recursive bisection needs ~18 batches to find one bad entry among
 * `MAX_PUSH_ENTRIES` and ~31 for two; a linear per-entry sweep would need up
 * to 201 and turn into a retryable 500 under Workers/D1 limits. At the cap the
 * unattempted groups are returned as `rejected` with `AttributionLimit` so the
 * client acks them instead of resending the chunk forever.
 */
export const MAX_ISOLATION_BATCHES = 32

export class UnsupportedSyncEntity extends Data.TaggedError(
  'UnsupportedSyncEntity',
)<{
  readonly entityType: string
}> {}

export class SyncPayloadTooLarge extends Data.TaggedError(
  'SyncPayloadTooLarge',
)<{
  readonly count: number
}> {}

export class SyncEntityForbidden extends Data.TaggedError(
  'SyncEntityForbidden',
)<{
  readonly entityId: string
}> {}

/** A patch that the aggregate's schema rejects (wrong type/shape for its fields). */
export class SyncInvalidPatch extends Data.TaggedError('SyncInvalidPatch')<{
  readonly entityType: string
  readonly entityId: string
}> {}

/**
 * Another writer won the version race between our pre-read and our batch. The
 * gated CAS wrote nothing for the losing entries, so the client can retry the
 * push; every entry that did land is deduped by `clientMutationId`.
 */
export class SyncContended extends Data.TaggedError('SyncContended')<{
  readonly count: number
}> {}

export type SyncServiceError =
  | UnsupportedSyncEntity
  | SyncPayloadTooLarge
  | SyncEntityForbidden
  | SyncInvalidPatch
  | SyncContended

type DecodedPushEntry = Schema.Schema.Type<typeof SyncPushEntry>

/**
 * The service accepts both the decoded wire value (an Effect `DateTime`) and
 * the encoded ISO string the test harness/replay path uses.
 */
type PushEntry = Omit<DecodedPushEntry, 'clientUpdatedAt'> & {
  readonly clientUpdatedAt: DecodedPushEntry['clientUpdatedAt'] | string
}

const asIso = (value: DecodedPushEntry['clientUpdatedAt'] | string): string =>
  typeof value === 'string' ? value : DateTime.formatIso(value)

type WriteTag = 'applied' | 'conflict'

type Plan =
  | {
      readonly kind: 'dedupe'
      readonly entry: PushEntry
      readonly mutation: AppliedMutation
    }
  | {
      readonly kind: 'nowrite'
      readonly entry: PushEntry
      readonly tag: 'conflict' | 'tombstone'
      /** Absent when the row was hard-purged: there is nothing left to return. */
      readonly state: SyncEntityState | undefined
    }
  | {
      readonly kind: 'write'
      readonly entry: PushEntry
      readonly tag: WriteTag
      readonly state: SyncEntityState
      /** Index into the planned write groups (statements are applied per group). */
      readonly group: number
    }
  | {
      readonly kind: 'rejected'
      readonly entry: PushEntry
      readonly code: string
      readonly message: string
    }

/** A non-retryable per-entry failure surfaced as `_tag: "rejected"`. */
interface ConstraintFailure {
  readonly code: string
  readonly message: string
}

/**
 * The stable code for an entry the server can never apply as written. The raw
 * SQLite message is kept for diagnosis; the code is what clients branch on.
 */
const CONSTRAINT_CODES: ReadonlyArray<readonly [RegExp, string]> = [
  [/UNIQUE constraint failed/i, 'UniqueViolation'],
  [/FOREIGN KEY constraint failed/i, 'ForeignKeyViolation'],
  [/NOT NULL constraint failed/i, 'NotNullViolation'],
  [/CHECK constraint failed/i, 'CheckViolation'],
  [/constraint failed/i, 'ConstraintViolation'],
  [/savings_pot_negative/i, 'SavingsPotInsufficient'],
]

/**
 * D1 and the driver wrap SQLite failures differently (`SqlError` → reason →
 * native cause), so collect messages/codes down the whole cause chain rather
 * than matching only the top-level error.
 */
const errorTexts = (
  error: unknown,
  seen = new Set<unknown>(),
): ReadonlyArray<string> => {
  if (error === null || error === undefined) return []
  if (typeof error === 'string') return [error]
  if (!Predicate.isObject(error) || seen.has(error)) return []
  seen.add(error)
  const texts: Array<string> = []
  for (const key of ['message', 'code', 'errstr']) {
    const value = error[key]
    if (typeof value === 'string') texts.push(value)
  }
  for (const key of ['cause', 'reason', 'error']) {
    texts.push(...errorTexts(error[key], seen))
  }
  return texts
}

/** `undefined` means "not a constraint failure" — keep today's retryable path. */
const constraintFailureOf = (error: unknown): ConstraintFailure | undefined => {
  const texts = errorTexts(error)
  if (texts.length === 0) return undefined
  const joined = texts.join('\n')
  for (const [pattern, code] of CONSTRAINT_CODES) {
    if (!pattern.test(joined)) continue
    const detail = texts.find(text => pattern.test(text)) ?? joined
    return { code, message: detail.slice(0, 500) }
  }
  return undefined
}

/**
 * Parents before children inside one batch, so the common offline "create a
 * project/tag/list (or a habit) and its dependent row together" push succeeds
 * without a retry. `Array.prototype.sort` is stable, so entries for the same
 * entity keep their FIFO order.
 */
const dependencyRank = (entityType: SyncEntityType): number => {
  switch (entityType) {
    case 'project':
    case 'tag':
    case 'list':
    // A habit is the parent of its daily entries (#63): an offline push may
    // carry the habit and a tap in the same batch.
    case 'habit':
      return 0
    case 'task':
    case 'note':
    case 'listItem':
    case 'habitEntry':
      // `habitEntry` follows the `habit` it logs (rank 0) in the same batch.
      return 1
    default:
      return 1
  }
}

const requestedVisibility = (value: unknown): Visibility | undefined =>
  value === 'private' || value === 'shared' ? value : undefined

/**
 * The visibility a push stores, derived from the aggregate's policy (ADR-0011).
 *
 * `ownerOnly` and `household` always resolve to their fixed value — a legacy
 * row's stored value cannot make a fixed aggregate mutable. Shareable and
 * inherited rows keep the already-validated value, falling back to `fallback`.
 */
const resolvedVisibility = (
  entityType: SyncEntityType,
  data: Record<string, unknown>,
  fallback: Visibility,
): Visibility => {
  const policy = visibilityPolicyOf(entityType)
  switch (policy._tag) {
    case 'ownerOnly':
      return 'private'
    case 'household':
      return 'shared'
    case 'shareable':
    case 'inherited':
      return requestedVisibility(data.visibility) ?? fallback
  }
}

/** A feed row's denormalized visibility; an unknown value follows the policy. */
const feedVisibility = (
  entityType: SyncEntityType,
  value: unknown,
): Visibility => requestedVisibility(value) ?? defaultVisibilityFor(entityType)

/**
 * The effective visibility of a row another entry in this push may parent off.
 * Fixed classes ignore the stored value for the same reason `resolvedVisibility`
 * does; everything else prefers an explicit patch value, then the stored row,
 * then the policy default.
 */
const incomingVisibility = (
  entityType: SyncEntityType,
  patch: Record<string, unknown>,
  current: Visibility | undefined,
): Visibility => {
  const requested = requestedVisibility(patch.visibility)
  const policy = visibilityPolicyOf(entityType)
  switch (policy._tag) {
    case 'ownerOnly':
      return 'private'
    case 'household':
      return 'shared'
    case 'shareable':
    case 'inherited':
      return requested ?? current ?? defaultVisibilityFor(entityType)
  }
}

const toRow = (state: SyncEntityState): SyncEntityRow => ({
  entityType: state.entityType,
  entityId: state.entityId,
  version: state.version,
  updatedAt: state.updatedAt,
  deletedAt: state.deletedAt,
  data: state.data,
})

/** The two aggregates whose visibility is owned by a parent row. */
const isInheritedChild = (entityType: SyncEntityType): boolean =>
  entityType === 'listItem' || entityType === 'habitEntry'

/** The parent reference carried in a hydrated child row. */
const inheritedParentRef = (row: {
  readonly entityType: SyncEntityType
  readonly data: Record<string, unknown>
}): EntityRef | undefined => {
  const field =
    row.entityType === 'listItem'
      ? 'listId'
      : row.entityType === 'habitEntry'
        ? 'habitId'
        : undefined
  if (field === undefined) return undefined
  const value = row.data[field]
  return typeof value === 'string' && value !== ''
    ? {
        entityType: row.entityType === 'listItem' ? 'list' : 'habit',
        entityId: value,
      }
    : undefined
}

/**
 * A child is only deliverable while its parent is visible to the same viewer
 * (ADR-0011). The parent's *current* visibility is what matters: the child's
 * denormalized column is a write-time snapshot and goes stale when a habit or
 * list is flipped to private. A trashed parent is deliberately still
 * considered visible here so restoring it does not lose the child rows; the
 * parent's own tombstone already hides the list/habit from the UI.
 */
const visibleToMember = (
  parent: Pick<SyncEntityState, 'householdId' | 'ownerId' | 'visibility'>,
  viewer: { readonly householdId: string; readonly userId: string },
): boolean =>
  parent.householdId === viewer.householdId &&
  !(parent.visibility === 'private' && parent.ownerId !== viewer.userId)

/**
 * A legacy listItem may have **no** list id — the pre-Slice-2 scaffold shape.
 * It has no parent to inherit from, so it keeps its own wire visibility. The
 * push guard forces a client-supplied orphan visibility private; an omitted one
 * stays the legacy shared default. A list id that names no row is dangling
 * (hard-purged parent), not legacy, and is never delivered. Habit entries have
 * no legacy shape and are never deliverable without their habit.
 */
const orphanChildIsDeliverable = (entityType: SyncEntityType): boolean =>
  entityType === 'listItem'

const sameData = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * Whether `data` breaks the aggregate's domain invariant in a way the push
 * must reject: not when `previous` (the stored row) already broke it in the
 * same field with the same value — a legacy row stays editable.
 */
const violatesInvariant = (
  definition: ResolvedSyncEntityDefinition,
  data: Record<string, unknown>,
  previous: Record<string, unknown> | undefined,
): boolean => {
  const issue = definition.invariant?.(data)
  if (issue === undefined) return false
  if (previous === undefined) return true
  let stored: ValidationIssue | undefined
  try {
    stored = definition.invariant?.(previous)
  } catch {
    // An unreadable stored row grandfathers nothing.
    stored = undefined
  }
  return !(
    stored?.field === issue.field &&
    sameSyncValue(previous[issue.field], data[issue.field])
  )
}

/**
 * Allowlist the patch against the registry's writable fields, dropping unknown
 * keys and values that fail a field guard. Client field names are never
 * interpolated into SQL — the registry maps them to trusted columns.
 *
 * `createdAt` is insert-only: a client may preserve its original creation time
 * when replaying an offline insert, but it can never rewrite it later.
 */
const sanitizePatch = (
  definition: ResolvedSyncEntityDefinition,
  patch: Record<string, unknown>,
  options: { readonly allowCreatedAt: boolean },
): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [field, guard] of definition.writable) {
    const value = patch[field]
    if (value !== undefined && guard(value)) out[field] = value
  }
  if (options.allowCreatedAt && typeof patch.createdAt === 'string') {
    out.createdAt = patch.createdAt
  }
  return out
}

export class SyncService extends Context.Service<SyncService>()('SyncService', {
  make: Effect.gen(function* () {
    const repo = yield* SyncRepo

    /**
     * One entry's write: the entity row, gated feed append and gated ledger
     * row, plus any derived-index statements. Grouping them lets the failure
     * path retry one entry at a time without ever splitting the exactly-once
     * triple at its core.
     */
    type WriteStatement = ReturnType<typeof repo.writeEntity>
    interface WriteGroup {
      readonly index: number
      readonly entry: PushEntry
      readonly state: SyncEntityState
      readonly expectedVersion: number | null
      readonly statements: ReadonlyArray<WriteStatement>
    }

    const entityTypeOf = (entityType: SyncEntityType) =>
      repo.definition(entityType)

    /**
     * Commit a statement sequence, distinguishing a SQLite constraint failure
     * (the caller isolates it per entry) from a transient/infra failure (which
     * stays retryable exactly as before).
     */
    const commitOrConstraint = (
      statements: ReadonlyArray<WriteStatement>,
      count: number,
    ) =>
      repo.commit(statements).pipe(
        Effect.map(() => undefined as ConstraintFailure | undefined),
        Effect.catchTag('SqlError', error => {
          // A stale household revision invalidates the plan as a whole.
          // Never bisect it or acknowledge an entry as permanently rejected.
          if (
            errorTexts(error).some(text =>
              text.includes('budget_revision_stale'),
            )
          ) {
            return Effect.fail(new SyncContended({ count }))
          }
          const constraint = constraintFailureOf(error)
          return constraint === undefined
            ? Effect.die(error)
            : Effect.succeed(constraint)
        }),
      )

    const push = (input: {
      readonly userId: string
      readonly householdId: string
      readonly entries: ReadonlyArray<PushEntry>
      /**
       * The pusher's preference zone (profile fallback), the default the RPC
       * path gives a created item that names none. `UTC` when omitted.
       */
      readonly timeZone?: string
    }): Effect.Effect<SyncPushResponse, SyncServiceError> =>
      Effect.gen(function* () {
        if (input.entries.length > MAX_PUSH_ENTRIES) {
          return yield* new SyncPayloadTooLarge({ count: input.entries.length })
        }
        for (const entry of input.entries) {
          if (entityTypeOf(entry.entityType) === undefined) {
            return yield* new UnsupportedSyncEntity({
              entityType: entry.entityType,
            })
          }
        }

        // Read before even the row prefetch. Any intervening budget write
        // invalidates all of the following guard decisions at commit time.
        const budgetEntries = input.entries.filter(entry =>
          isBudgetEntity(entry.entityType),
        )
        let revision =
          budgetEntries.length === 0
            ? 0
            : yield* repo.budget.read(input.householdId).pipe(Effect.orDie)

        const deduped = yield* repo
          .findApplied({
            householdId: input.householdId,
            clientMutationIds: input.entries.map(
              entry => entry.clientMutationId,
            ),
          })
          .pipe(Effect.orDie)
        const tagRefs: Array<EntityRef> = []
        const incomingTags = new Set<string>()
        for (const entry of input.entries) {
          if (
            entry.entityType === 'tag' &&
            entry.op === 'upsert' &&
            entry.baseVersion === 0
          )
            incomingTags.add(entry.entityId)
          if (Array.isArray(entry.patch.tagIds)) {
            for (const id of entry.patch.tagIds)
              if (typeof id === 'string')
                tagRefs.push({ entityType: 'tag', entityId: id })
          }
        }
        const states = yield* repo
          .findEntities([...input.entries, ...tagRefs])
          .pipe(Effect.orDie)
        const budget = yield* repo.budget
          .preload(
            input.householdId,
            budgetEntries.map(entry => ({
              ...entry,
              current: states.get(entityKey(entry)),
              clientUpdatedAt: asIso(entry.clientUpdatedAt),
            })),
          )
          .pipe(Effect.orDie)
        const planned = new Map(states)
        const plans: Array<Plan> = []
        const groups: Array<WriteGroup> = []
        const now = new Date().toISOString()

        /**
         * The parent a row will point at **after** this entry. A patch that
         * changes `listId`/`habitId` must be checked against the new parent,
         * not the old one; only an absent parent field falls back to the stored
         * row.
         */
        const effectiveParentId = (entry: PushEntry): string | undefined => {
          const rule = entityTypeOf(entry.entityType)?.parent
          if (rule === undefined) return undefined
          if (Object.prototype.hasOwnProperty.call(entry.patch, rule.field)) {
            const value = entry.patch[rule.field]
            return typeof value === 'string' ? value : undefined
          }
          // A prior entry in this same push may already have moved the row, so
          // prefer the planned state over the DB pre-read.
          const current =
            planned.get(entityKey(entry)) ?? states.get(entityKey(entry))
          const value = current?.data[rule.field]
          return typeof value === 'string' ? value : undefined
        }

        /**
         * Parent rows named by this push, whether or not they are also being
         * written here. The entry pre-read only fetches the entry's own row, so
         * a parent reference needs its own scoped lookup.
         */
        const parentRefs = input.entries.flatMap(entry => {
          if (entry.op === 'delete') return []
          const rule = entityTypeOf(entry.entityType)?.parent
          if (rule === undefined) return []
          const parentId = effectiveParentId(entry)
          return parentId === undefined
            ? []
            : [{ entityType: rule.entityType, entityId: parentId }]
        })
        const parentStates =
          parentRefs.length === 0
            ? new Map<string, SyncEntityState>()
            : yield* repo.findEntities(parentRefs).pipe(Effect.orDie)

        /**
         * Scope of the rows this push intends to write, keyed like `planned`.
         *
         * A child may reference a parent created in the same push (the batch
         * orders parents first, but planning runs in wire order), so the parent
         * rule resolves against the DB pre-read *and* this map.
         */
        const incoming = new Map<
          string,
          Pick<
            SyncEntityState,
            'householdId' | 'ownerId' | 'visibility' | 'deletedAt'
          >
        >()
        for (const entry of input.entries) {
          const current = states.get(entityKey(entry))
          incoming.set(entityKey(entry), {
            householdId: current?.householdId ?? input.householdId,
            ownerId: current?.ownerId ?? input.userId,
            visibility:
              entry.op === 'delete'
                ? (current?.visibility ??
                  defaultVisibilityFor(entry.entityType))
                : incomingVisibility(
                    entry.entityType,
                    entry.patch,
                    current?.visibility,
                  ),
            // A delete in this push is a tombstone for the child's parent
            // lookup even when the delete entry appears later in the wire.
            deletedAt:
              entry.op === 'delete'
                ? (current?.deletedAt ?? now)
                : (current?.deletedAt ?? null),
          })
        }

        const reject = (entry: PushEntry, code: string, message: string) => {
          plans.push({ kind: 'rejected', entry, code, message })
        }

        /**
         * Strict decode boundary for client-authored data, then the
         * aggregate's domain invariant. A violation the stored row already had
         * — same field, value unchanged — is tolerated, so a row written before
         * the rule existed stays editable; a write cannot introduce one.
         */
        const validate = (
          definition: ResolvedSyncEntityDefinition,
          data: Record<string, unknown>,
          meta: SyncEntityMeta,
          entry: PushEntry,
          previous?: Record<string, unknown>,
        ): Effect.Effect<Record<string, unknown>, SyncInvalidPatch> =>
          Effect.flatMap(
            Effect.sync(() => {
              try {
                return {
                  ok: true as const,
                  data: definition.validate(data, meta),
                }
              } catch (error) {
                return { ok: false as const, error }
              }
            }),
            result =>
              result.ok
                ? violatesInvariant(definition, result.data, previous)
                  ? Effect.fail(
                      new SyncInvalidPatch({
                        entityType: entry.entityType,
                        entityId: entry.entityId,
                      }),
                    )
                  : Effect.succeed(result.data)
                : Schema.isSchemaError(result.error)
                  ? Effect.fail(
                      new SyncInvalidPatch({
                        entityType: entry.entityType,
                        entityId: entry.entityId,
                      }),
                    )
                  : Effect.die(result.error),
          )

        /**
         * An invalid patch is this entry's problem, not the request's: the
         * other entries in the push still apply and this one is rejected.
         */
        const validateEntry = (
          definition: ResolvedSyncEntityDefinition,
          data: Record<string, unknown>,
          meta: SyncEntityMeta,
          entry: PushEntry,
          previous: Record<string, unknown>,
        ) =>
          validate(definition, data, meta, entry, previous).pipe(
            Effect.asSome,
            Effect.catchTag('SyncInvalidPatch', () => Effect.succeedNone),
          )

        const write = (
          entry: PushEntry,
          inputState: SyncEntityState,
          expectedVersion: number | null,
          op: 'upsert' | 'delete',
          tag: WriteTag,
          previous?: SyncEntityState,
          patch?: Record<string, unknown>,
        ) => {
          // Server-stamped attribution for the list "updated by" label (#39).
          // Only the list aggregates carry the column; other entities ignore
          // the extra data field.
          const state: SyncEntityState =
            inputState.entityType === 'list' ||
            inputState.entityType === 'listItem'
              ? {
                  ...inputState,
                  data: { ...inputState.data, lastWriterId: input.userId },
                }
              : inputState
          const statements: Array<Statement.Statement<unknown>> = [
            repo.writeEntity({ state, expectedVersion }),
            repo.appendFeed({
              householdId: input.householdId,
              entityType: state.entityType,
              entityId: state.entityId,
              op,
              version: state.version,
              updatedAt: state.updatedAt,
              ownerId: state.ownerId,
              visibility: state.visibility,
            }),
            repo.recordApplied({
              clientMutationId: entry.clientMutationId,
              householdId: input.householdId,
              entityType: state.entityType,
              entityId: state.entityId,
              version: state.version,
              createdAt: now,
            }),
            // Derived indexes ride the same batch (#41): the note search
            // index is written by the same statements that write the row, so
            // a committed note is findable straight away. The hook sees the
            // previous row and patch, so an edit that cannot change the
            // indexed text skips its statements instead of rewriting them.
            ...repo.indexStatements(state, { previous, patch }),
          ]

          // A server-generated successor (task recurrence, #38) joins this
          // entry's batch. Its INSERT is gated on the parent write landing at
          // `state.version`; the child feed/ledger are gated on that INSERT
          // (`changes()`), so a lost CAS or an already-spawned series appends
          // nothing. The next `/sync/pull` delivers the child row normally.
          const definition = entityTypeOf(state.entityType)!
          const spawn = definition.spawn?.({ previous, next: state, now })
          if (spawn !== undefined) {
            statements.push(
              spawn.insert(spawn.state),
              repo.appendFeed({
                householdId: input.householdId,
                entityType: spawn.state.entityType,
                entityId: spawn.state.entityId,
                op: 'upsert',
                version: spawn.state.version,
                updatedAt: spawn.state.updatedAt,
                ownerId: spawn.state.ownerId,
                visibility: spawn.state.visibility,
              }),
              repo.recordApplied({
                clientMutationId: `recurrence:${spawn.parentId}`,
                householdId: input.householdId,
                entityType: spawn.state.entityType,
                entityId: spawn.state.entityId,
                version: spawn.state.version,
                createdAt: now,
              }),
              ...(spawn.joins?.(spawn.state) ?? []),
            )
          }

          const group: WriteGroup = {
            index: groups.length,
            entry,
            state,
            expectedVersion,
            statements,
          }
          groups.push(group)
          if (isBudgetEntity(state.entityType)) budget.remember(state, previous)
          planned.set(entityKey(state), state)
          plans.push({ kind: 'write', entry, tag, state, group: group.index })
        }

        /** Insert data for an offline create, validated against the aggregate. */
        const insertData = (
          definition: ResolvedSyncEntityDefinition,
          entry: PushEntry,
          patch: Record<string, unknown>,
        ): Effect.Effect<Record<string, unknown>, SyncInvalidPatch> =>
          Effect.gen(function* () {
            const raw = definition.defaults(patch, {
              entityId: entry.entityId,
              userId: input.userId,
              householdId: input.householdId,
              now,
              clientUpdatedAt: asIso(entry.clientUpdatedAt),
              timeZone: input.timeZone ?? 'UTC',
            })
            return yield* validate(
              definition,
              raw,
              { version: 1, updatedAt: now, deletedAt: null },
              entry,
            )
          })

        for (const entry of input.entries) {
          const definition = entityTypeOf(entry.entityType)!
          const key = entityKey(entry)
          const mutation = deduped.get(entry.clientMutationId)
          if (mutation !== undefined) {
            plans.push({ kind: 'dedupe', entry, mutation })
            continue
          }

          const current = planned.get(key)
          // Households are hard boundaries: a row in another household (or an
          // unclaimed pre-sync row with no household at all) is not writable.
          if (
            current !== undefined &&
            current.householdId !== input.householdId
          ) {
            return yield* new SyncEntityForbidden({ entityId: entry.entityId })
          }
          // Private rows are owner-only; shared rows are household-wide.
          if (
            current !== undefined &&
            current.ownerId !== '' &&
            current.ownerId !== input.userId &&
            current.visibility === 'private'
          ) {
            return yield* new SyncEntityForbidden({ entityId: entry.entityId })
          }

          // A missing row that the client knew at a server version was
          // hard-purged from the trash (#85). It must stay gone: answer the
          // tombstone a deleted row gets instead of inserting it again. The
          // pull that runs before every push already removed it from the
          // client's mirror.
          if (current === undefined && entry.baseVersion > 0) {
            plans.push({
              kind: 'nowrite',
              entry,
              tag: 'tombstone',
              state: undefined,
            })
            continue
          }

          const patch = sanitizePatch(definition, entry.patch, {
            allowCreatedAt: true,
          })
          const updatePatch = sanitizePatch(definition, entry.patch, {
            allowCreatedAt: false,
          })

          if (
            entry.op === 'upsert' &&
            Array.isArray(patch.tagIds) &&
            patch.tagIds.some(id => {
              if (typeof id !== 'string') return true
              const tag = planned.get(entityKey('tag', id))
              if (tag === undefined) return !incomingTags.has(id)
              return (
                tag.householdId !== input.householdId ||
                tag.deletedAt !== null ||
                (tag.visibility === 'private' && tag.ownerId !== input.userId)
              )
            })
          ) {
            reject(entry, 'InvalidPatch', 'A tag is unavailable for this item')
            continue
          }

          // Only a `shareable` aggregate has a user-facing choice (ADR-0011).
          // A patch that tries to set a fixed or exact-inherited visibility is
          // rejected rather than silently ignored; `listItem` is the one
          // inherited aggregate that may narrow, and its ceiling is resolved
          // against the parent below.
          const visibilityPolicy = visibilityPolicyOf(entry.entityType)
          if (
            entry.op !== 'delete' &&
            entry.patch.visibility !== undefined &&
            visibilityPolicy._tag !== 'shareable' &&
            !(
              visibilityPolicy._tag === 'inherited' &&
              entry.entityType === 'listItem'
            )
          ) {
            reject(
              entry,
              'VisibilityFixed',
              `Visibility is fixed by policy for "${entry.entityType}"`,
            )
            continue
          }

          // Shared means co-edit; only the owner can un-share (ADR-0011). The
          // service path enforces the same rule, and a push must not be a way
          // around it.
          if (
            entry.op !== 'delete' &&
            entry.patch.visibility === 'private' &&
            current !== undefined &&
            current.ownerId !== '' &&
            current.ownerId !== input.userId
          ) {
            reject(
              entry,
              'VisibilityForbidden',
              'Only the row owner can make it private',
            )
            continue
          }

          // A strict field that was sent with an invalid value is rejected
          // rather than dropped: silently substituting a default would record a
          // different day/status than the user chose (#63). Deletes are exempt:
          // a tombstone must always be able to land.
          const invalidStrict =
            entry.op === 'delete'
              ? undefined
              : definition.strict?.find(field => {
                  const value = entry.patch[field]
                  return (
                    value !== undefined &&
                    definition.writable.get(field)?.(value) !== true
                  )
                })
          if (invalidStrict !== undefined) {
            reject(
              entry,
              'InvalidPatch',
              `The patch value for "${invalidStrict}" is not valid`,
            )
            continue
          }

          const parentRule = definition.parent
          if (parentRule !== undefined && entry.op !== 'delete') {
            const parentId = effectiveParentId(entry)
            const parentKey =
              parentId === undefined
                ? undefined
                : entityKey({
                    entityType: parentRule.entityType,
                    entityId: parentId,
                  })
            // Resolve the **post-push** parent first: `planned` holds a parent
            // already written in this batch, `incoming` the proposed state of
            // one later in the wire (upsert or delete). The DB pre-read is only
            // the fallback, so a list/habit flipped private in the same push
            // cannot leave its child shared.
            const parent =
              parentKey === undefined
                ? undefined
                : (planned.get(parentKey) ??
                  incoming.get(parentKey) ??
                  parentStates.get(parentKey))
            // A child never outlives or out-shares its parent: a missing
            // required row, another household, a trashed parent or a private
            // parent owned by someone else all reject the entry instead of
            // writing a row the owner cannot see (#63). The legacy no-list-id
            // listItem is the one optional shape (see below).
            if (parent === undefined) {
              // The legacy listItem wire shape may carry no `list_id`; such a
              // row has no parent to inherit from. It is a legacy compatibility
              // carve-out, not a shareable row: a client-supplied visibility is
              // forced private (owner-only) so a missing parent can never widen
              // the item, and an omitted visibility keeps the legacy shared
              // default. Every other parent link is required.
              if (parentRule.optional !== true) {
                reject(entry, 'ParentNotFound', 'The parent row does not exist')
                continue
              }
              const currentParentId =
                typeof current?.data[parentRule.field] === 'string'
                  ? String(current.data[parentRule.field])
                  : undefined
              const patchNamesParent = Object.prototype.hasOwnProperty.call(
                entry.patch,
                parentRule.field,
              )
              // Only the true legacy no-id shape (no parent now, and the patch
              // does not try to set/clear one) may pass. A named-but-missing
              // parent, an explicit clear, or an already-dangling row is a
              // missing parent, not a visibility choice.
              const legacyNoParent =
                !patchNamesParent && currentParentId === undefined
              if (!legacyNoParent) {
                reject(entry, 'ParentNotFound', 'The parent row does not exist')
                continue
              }
              if (entry.patch.visibility !== undefined) {
                patch.visibility = 'private'
                updatePatch.visibility = 'private'
              }
            } else {
              if (parent.householdId !== input.householdId) {
                reject(
                  entry,
                  'ParentForbidden',
                  'The parent row belongs to another household',
                )
                continue
              }
              if (parent.deletedAt !== null) {
                reject(entry, 'ParentDeleted', 'The parent row is in the trash')
                continue
              }
              if (
                parent.visibility === 'private' &&
                parent.ownerId !== input.userId
              ) {
                reject(entry, 'ParentForbidden', 'The parent row is private')
                continue
              }
              if (parentRule.visibility === 'copy') {
                // Exact inheritance: the parent is the only authority, so a
                // client value that differs is a change attempt.
                if (
                  entry.patch.visibility !== undefined &&
                  entry.patch.visibility !== parent.visibility
                ) {
                  reject(
                    entry,
                    'VisibilityInherited',
                    'Visibility is inherited from the parent row',
                  )
                  continue
                }
                patch.visibility = parent.visibility
                updatePatch.visibility = parent.visibility
              } else if (parent.visibility === 'private') {
                // Ceiling: a child of a private parent is private, always.
                if (entry.patch.visibility === 'shared') {
                  reject(
                    entry,
                    'VisibilityInherited',
                    'The child cannot be shared inside a private parent',
                  )
                  continue
                }
                patch.visibility = 'private'
                updatePatch.visibility = 'private'
              } else if (current === undefined) {
                // Insert under a shared parent: inherit the parent unless the
                // client asked for the (allowed) narrower private value.
                const resolved = resolveInheritedVisibility(
                  entry.entityType,
                  parent.visibility,
                  requestedVisibility(entry.patch.visibility),
                )
                if (resolved._tag === 'refused') {
                  reject(
                    entry,
                    'VisibilityInherited',
                    'Visibility is inherited from the parent row',
                  )
                  continue
                }
                patch.visibility = resolved.visibility
                updatePatch.visibility = resolved.visibility
              }
            }
          }

          if (definition.guard !== undefined) {
            const rejection = yield* definition
              .guard({
                budget,
                clientUpdatedAt: asIso(entry.clientUpdatedAt),
                entityType: entry.entityType,
                entityId: entry.entityId,
                householdId: input.householdId,
                op: entry.op,
                current,
                patch: entry.op === 'delete' ? patch : updatePatch,
                now,
                timeZone: input.timeZone ?? 'UTC',
              })
              .pipe(Effect.orDie)
            if (rejection !== undefined) {
              reject(entry, rejection.code, rejection.message)
              continue
            }
          }

          if (entry.op === 'delete') {
            if (current === undefined) {
              // A delete for a row the server never saw still needs a tombstone
              // so the other device learns the id is gone. It is not validated:
              // the delete-only patch may not satisfy the aggregate's schema.
              const raw = definition.defaults(patch, {
                entityId: entry.entityId,
                userId: input.userId,
                householdId: input.householdId,
                now,
                clientUpdatedAt: asIso(entry.clientUpdatedAt),
                timeZone: input.timeZone ?? 'UTC',
              })
              const visibility = resolvedVisibility(
                entry.entityType,
                raw,
                defaultVisibilityFor(entry.entityType),
              )
              const state: SyncEntityState = {
                entityType: entry.entityType,
                entityId: entry.entityId,
                householdId: input.householdId,
                ownerId: input.userId,
                visibility,
                version: 1,
                updatedAt: now,
                deletedAt: now,
                data: { ...raw, ownerId: input.userId, visibility },
              }
              write(entry, state, null, 'delete', 'applied', undefined, patch)
              continue
            }
            if (current.deletedAt !== null) {
              plans.push({
                kind: 'nowrite',
                entry,
                tag: 'tombstone',
                state: current,
              })
              continue
            }
            // Delete wins over a concurrent edit; the edit stays recoverable
            // from trash because this is a soft delete (§6.1/CC-03).
            const state: SyncEntityState = {
              ...current,
              householdId: input.householdId,
              version: current.version + 1,
              updatedAt: now,
              deletedAt: now,
            }
            write(
              entry,
              state,
              current.version,
              'delete',
              'applied',
              current,
              patch,
            )
            continue
          }

          if (current === undefined) {
            const inserted = yield* Effect.option(
              insertData(definition, entry, patch),
            )
            if (Option.isNone(inserted)) {
              reject(
                entry,
                'InvalidPatch',
                'The patch does not match this entity',
              )
              continue
            }
            const data = inserted.value
            const visibility = resolvedVisibility(
              entry.entityType,
              data,
              defaultVisibilityFor(entry.entityType),
            )
            const state: SyncEntityState = {
              entityType: entry.entityType,
              entityId: entry.entityId,
              householdId: input.householdId,
              ownerId: input.userId,
              visibility,
              version: 1,
              updatedAt: now,
              deletedAt: null,
              data: { ...data, ownerId: input.userId, visibility },
            }
            write(entry, state, null, 'upsert', 'applied', undefined, patch)
            continue
          }

          // 1. Tombstone wins: an offline edit never resurrects a deleted row.
          if (current.deletedAt !== null) {
            plans.push({
              kind: 'nowrite',
              entry,
              tag: 'tombstone',
              state: current,
            })
            continue
          }

          // 2. Fast path: the client wrote against the version we hold.
          if (current.version === entry.baseVersion) {
            const merged = definition.merge({
              current: current.data,
              patch: updatePatch,
              incomingNewer: true,
              conflict: false,
              now,
            })
            const validated = yield* validateEntry(
              definition,
              merged,
              { version: current.version + 1, updatedAt: now, deletedAt: null },
              entry,
              current.data,
            )
            if (Option.isNone(validated)) {
              reject(
                entry,
                'InvalidPatch',
                'The patch does not match this entity',
              )
              continue
            }
            const data = validated.value
            const visibility = resolvedVisibility(
              entry.entityType,
              data,
              current.visibility,
            )
            const state: SyncEntityState = {
              ...current,
              householdId: input.householdId,
              visibility,
              data: { ...data, ownerId: current.ownerId, visibility },
              version: current.version + 1,
              updatedAt: now,
            }
            write(
              entry,
              state,
              current.version,
              'upsert',
              'applied',
              current,
              updatePatch,
            )
            continue
          }

          // 3. Conflict: a three-way field merge. A patched field whose stored
          // value still equals the client's base applies; a field both sides
          // changed goes to the newer edit, with the client clock clamped to
          // ours (no edit is dated after it arrived). Checklist done-wins
          // / task completion stay the settled exception (§6.3/§6.5).
          const base = entry.base
          const uncontested =
            base === undefined
              ? undefined
              : new Set(
                  Object.keys(updatePatch).filter(
                    field =>
                      Object.hasOwn(base, field) &&
                      sameSyncValue(base[field], current.data[field]),
                  ),
                )
          const incomingNewer =
            Math.min(
              Date.parse(asIso(entry.clientUpdatedAt)),
              Date.parse(now),
            ) > Date.parse(current.updatedAt)
          const merged = definition.merge({
            current: current.data,
            patch: updatePatch,
            incomingNewer,
            conflict: true,
            ...(uncontested === undefined ? {} : { uncontested }),
            now,
          })
          const validated = yield* validateEntry(
            definition,
            merged,
            { version: current.version + 1, updatedAt: now, deletedAt: null },
            entry,
            current.data,
          )
          if (Option.isNone(validated)) {
            reject(
              entry,
              'InvalidPatch',
              'The patch does not match this entity',
            )
            continue
          }
          const data = validated.value
          const visibility = resolvedVisibility(
            entry.entityType,
            data,
            current.visibility,
          )

          if (
            sameData(data, current.data) &&
            visibility === current.visibility
          ) {
            plans.push({
              kind: 'nowrite',
              entry,
              tag: 'conflict',
              state: current,
            })
            continue
          }
          const state: SyncEntityState = {
            ...current,
            householdId: input.householdId,
            visibility,
            data: { ...data, ownerId: current.ownerId, visibility },
            version: current.version + 1,
            updatedAt: now,
          }
          write(
            entry,
            state,
            current.version,
            'upsert',
            'conflict',
            current,
            updatePatch,
          )
        }

        // Parents before children (stable within a type), so a project/tag/list
        // created in the same push exists before the task/note/listItem that
        // references it. The happy path is still exactly one D1 batch.
        const orderedGroups = [...groups].sort(
          (a, b) =>
            dependencyRank(a.state.entityType) -
            dependencyRank(b.state.entityType),
        )
        const rejectedGroups = new Map<number, ConstraintFailure>()
        let batchesUsed = 0

        const commit = (subset: ReadonlyArray<WriteGroup>) =>
          Effect.suspend(() => {
            batchesUsed += 1
            const statements = subset.flatMap(group => group.statements)
            const guarded = subset.some(group =>
              isBudgetEntity(group.state.entityType),
            )
            if (guarded)
              statements.unshift(
                repo.budget.advance(input.householdId, revision),
              )
            return commitOrConstraint(statements, subset.length).pipe(
              Effect.tap(failure =>
                Effect.sync(() => {
                  // A rolled-back attempt consumes no revision. During isolation
                  // only our own committed halves can advance this expectation.
                  if (guarded && failure === undefined) revision += 1
                }),
              ),
            )
          })

        /**
         * Attribute a failed batch by recursive bisection instead of a linear
         * per-entry sweep. `subset` is a contiguous range already known to
         * have failed a constraint; halves are attempted in order so a parent
         * half is always committed before a child half. A half that succeeds
         * is applied exactly once (the parent rolled back atomically); a half
         * that fails is split again, and a single group is attempted once:
         * its own constraint failure rejects it, while a non-constraint error
         * propagates as the request's retryable failure.
         *
         * The budget is a hard cap, not a hint: once `MAX_ISOLATION_BATCHES`
         * batches have run, the unattempted remainder is marked rejected with
         * `AttributionLimit` so an unlucky chunk can never wedge the outbox.
         */
        const attribute = (
          subset: ReadonlyArray<WriteGroup>,
        ): Effect.Effect<void, SyncContended> =>
          Effect.suspend(() => {
            if (batchesUsed >= MAX_ISOLATION_BATCHES) {
              const limit: ConstraintFailure = {
                code: 'AttributionLimit',
                message: `Isolation stopped after ${MAX_ISOLATION_BATCHES} batches; this entry could not be attributed`,
              }
              for (const group of subset) rejectedGroups.set(group.index, limit)
              return Effect.void
            }
            if (subset.length === 1) {
              const group = subset[0]!
              return commit(subset).pipe(
                Effect.map(failure => {
                  if (failure !== undefined)
                    rejectedGroups.set(group.index, failure)
                }),
              )
            }
            const mid = Math.floor(subset.length / 2)
            const halves = [subset.slice(0, mid), subset.slice(mid)]
            return Effect.forEach(
              halves,
              half =>
                Effect.suspend(() => {
                  if (batchesUsed >= MAX_ISOLATION_BATCHES)
                    return attribute(half)
                  return commit(half).pipe(
                    Effect.flatMap(failure =>
                      failure === undefined ? Effect.void : attribute(half),
                    ),
                  )
                }),
              { discard: true },
            )
          })

        if (orderedGroups.length > 0) {
          const failure = yield* commit(orderedGroups)
          if (failure !== undefined) {
            // The batch rolled back atomically, so no group was applied twice.
            yield* attribute(orderedGroups)
          }
        }

        const writes = plans.filter(
          (plan): plan is Extract<Plan, { readonly kind: 'write' }> =>
            plan.kind === 'write' && !rejectedGroups.has(plan.group),
        )
        const applied = yield* repo
          .findApplied({
            householdId: input.householdId,
            clientMutationIds: writes.map(plan => plan.entry.clientMutationId),
          })
          .pipe(Effect.orDie)

        // Two distinct "the write changed nothing" outcomes:
        // - an UPDATE gate missed because another writer won the CAS → retryable;
        // - an upsert INSERT with ON CONFLICT DO NOTHING no-oped because a live
        //   row already holds the unique key (e.g. a household tag name) → this
        //   entry can never apply as written, so reject it instead of looping.
        //
        // A `delete` for a row the server never saw is also an insert
        // (`expectedVersion: null`), but its no-op means the row *did* appear
        // after our pre-read. That converges on retry (the retry sees the live
        // row and applies the delete through the CAS), so it stays retryable;
        // rejecting it would drop the delete and resurrect the row on the next
        // pull.
        const contended: Array<Extract<Plan, { readonly kind: 'write' }>> = []
        for (const plan of writes) {
          if (applied.has(plan.entry.clientMutationId)) continue
          const group = groups[plan.group]!
          if (group.expectedVersion === null && group.entry.op === 'upsert') {
            rejectedGroups.set(plan.group, {
              code: 'UniqueViolation',
              message: 'Insert conflicted with a row that is already live',
            })
          } else {
            contended.push(plan)
          }
        }
        if (contended.length > 0) {
          return yield* new SyncContended({ count: contended.length })
        }

        // A replay can outlive a visibility change. The original receipt
        // is still valid, but the latest payload needs fresh authorization,
        // including the current parent of an inherited child.
        const receiptRefs: Array<EntityRef> = [...input.entries]
        for (const entry of input.entries) {
          const state = planned.get(entityKey(entry))
          const parent = state && inheritedParentRef(state)
          if (parent) receiptRefs.push(parent)
        }
        const authoritative = yield* repo
          .findEntities(receiptRefs)
          .pipe(Effect.orDie)

        const visibleReceipt = (state: SyncEntityState): boolean => {
          if (!visibleToMember(state, input)) return false
          if (!isInheritedChild(state.entityType)) return true
          const ref = inheritedParentRef(state)
          if (!ref) return orphanChildIsDeliverable(state.entityType)
          const parent = authoritative.get(entityKey(ref))
          return parent !== undefined && visibleToMember(parent, input)
        }

        const results: Array<SyncPushResult> = plans.map(plan => {
          if (plan.kind === 'rejected') {
            return {
              _tag: 'rejected',
              clientMutationId: plan.entry.clientMutationId,
              entityType: plan.entry.entityType,
              entityId: plan.entry.entityId,
              code: plan.code,
              message: plan.message,
            }
          }
          if (plan.kind === 'write') {
            const rejection = rejectedGroups.get(plan.group)
            if (rejection !== undefined) {
              return {
                _tag: 'rejected',
                clientMutationId: plan.entry.clientMutationId,
                entityType: plan.entry.entityType,
                entityId: plan.entry.entityId,
                code: rejection.code,
                message: rejection.message,
              }
            }
          }
          const state =
            authoritative.get(entityKey(plan.entry)) ??
            (plan.kind === 'dedupe' ? undefined : plan.state)
          const item =
            state === undefined || !visibleReceipt(state)
              ? {}
              : { item: toRow(state) }
          if (plan.kind === 'dedupe') {
            return {
              _tag: 'alreadyApplied',
              clientMutationId: plan.entry.clientMutationId,
              entityType: plan.entry.entityType,
              entityId: plan.entry.entityId,
              version: plan.mutation.version,
              seq: plan.mutation.seq,
              ...item,
            }
          }
          const mutation = applied.get(plan.entry.clientMutationId)
          return {
            _tag: plan.tag,
            clientMutationId: plan.entry.clientMutationId,
            entityType: plan.entry.entityType,
            entityId: plan.entry.entityId,
            version: state?.version ?? plan.entry.baseVersion,
            seq: mutation?.seq ?? 0,
            ...item,
          }
        })

        const cursor = results.reduce(
          (max, result) =>
            result._tag === 'rejected' ? max : Math.max(max, result.seq),
          0,
        )
        return { results, cursor }
      })

    const pull = (input: {
      readonly userId: string
      readonly householdId: string
      readonly cursor: number
      readonly limit?: number
      /** The epoch the client's cursor belongs to; absent from older clients. */
      readonly epoch?: string | undefined
    }): Effect.Effect<SyncPullResponse> =>
      Effect.gen(function* () {
        const limit = Math.min(
          Math.max(input.limit ?? DEFAULT_PULL_LIMIT, 1),
          MAX_PULL_LIMIT,
        )

        // A pull is read-only: feed pruning runs in the nightly purge (with a
        // once-a-day fallback in the reminder sweep), never on the poll itself.
        // Staleness is still detected from `minSeq` below.

        // The feed can't serve entries between the cursor and the oldest
        // retained seq. Cursor 0 on an aged feed is stale too: fresh mirrors
        // re-bootstrap rather than silently missing live rows (§3.2/DP-8).
        //
        // A cursor *ahead* of the newest feed row (an empty feed included)
        // belongs to another database history: a wiped or restored database
        // whose feed restarted below it. A trash purge never empties the feed
        // (each purged row leaves one removal row for this pull), and AUTOINCREMENT
        // never reuses a seq, so on a live database this cannot happen.
        //
        // Once new writes push the restored feed past an old cursor, only the
        // epoch can tell the histories apart: a client that sent the epoch it
        // bootstrapped from and finds a different one must re-bootstrap. A
        // client that predates the epoch sends none and gets the first two
        // checks only.
        const position = yield* repo.feedPosition
        const min = position.minSeq
        const epochChanged =
          input.epoch !== undefined &&
          position.epoch !== undefined &&
          input.epoch !== position.epoch
        const resetRequired =
          epochChanged ||
          input.cursor > position.maxSeq ||
          (Option.isSome(min) && input.cursor < min.value - 1)
        const epoch =
          position.epoch === undefined ? {} : { epoch: position.epoch }
        if (resetRequired) {
          return {
            entries: [],
            items: [],
            removed: [],
            nextCursor: input.cursor,
            hasMore: false,
            resetRequired: true,
            ...epoch,
          }
        }

        const rows = yield* repo.pullFeed({
          householdId: input.householdId,
          cursor: input.cursor,
          limit,
        })
        let hasMore = rows.length > limit
        const page: ReadonlyArray<FeedRow> = hasMore
          ? rows.slice(0, limit)
          : rows
        let nextCursor = input.cursor
        const emitted = new Set<string>()
        let bytes = 0

        const states = yield* repo.findEntities(
          page.map(row => ({
            entityType: row.entityType,
            entityId: row.entityId,
          })),
        )

        // The child rows in this page may name a parent that is not itself on
        // the page. Read those parents now so the child's *current* visibility
        // decides delivery, not the write-time column on the child.
        const inheritedParentRefs = page.flatMap(row => {
          const state = states.get(entityKey(row))
          const ref =
            state === undefined ? undefined : inheritedParentRef(state)
          return ref === undefined ? [] : [ref]
        })
        const inheritedParentStates =
          inheritedParentRefs.length === 0
            ? new Map<string, SyncEntityState>()
            : yield* repo.findEntities(inheritedParentRefs)

        const entries: Array<ChangeFeedEntry> = []
        const items: Array<SyncEntityRow> = []
        const removed: Array<{ entityType: SyncEntityType; entityId: string }> =
          []
        const removedKeys = new Set<string>()
        const addRemoved = (ref: EntityRef) => {
          const key = entityKey(ref)
          if (removedKeys.has(key)) return
          removedKeys.add(key)
          removed.push({ entityType: ref.entityType, entityId: ref.entityId })
        }
        const parentsToCascade: Array<EntityRef> = []

        for (const row of page) {
          const state = states.get(entityKey(row))
          const householdMatches =
            state === undefined || state.householdId === input.householdId
          const ownVisible =
            householdMatches &&
            (state === undefined
              ? // Hard-purged row: the feed entry still advances the cursor.
                row.ownerId === input.userId ||
                feedVisibility(row.entityType, row.visibility) === 'shared'
              : state.ownerId === input.userId || state.visibility === 'shared')

          // An inherited child is deliverable only while its parent is visible
          // to this member *now*. The child's own visibility is a write-time
          // snapshot; a habit/list flip to private must take the child with it.
          const parentRef =
            state === undefined ? undefined : inheritedParentRef(state)
          const parent =
            parentRef === undefined
              ? undefined
              : (states.get(entityKey(parentRef)) ??
                inheritedParentStates.get(entityKey(parentRef)))
          const inheritedVisible = !isInheritedChild(row.entityType)
            ? true
            : parentRef === undefined
              ? orphanChildIsDeliverable(row.entityType)
              : parent === undefined
                ? false
                : visibleToMember(parent, input)
          const visible = ownVisible && inheritedVisible

          // A removal is owed only to a member who could hold the row: their
          // own, or shared after this write or before it. A partner's row
          // that was private all along never reaches them, not even as an id
          // (ADR-0011). `unknown` (pre-0017 rows, or a pruned predecessor)
          // keeps the old always-remove behaviour.
          const mayHold =
            row.ownerId === input.userId ||
            row.prevVisibility === 'unknown' ||
            row.prevVisibility === 'shared' ||
            feedVisibility(row.entityType, row.visibility) === 'shared'

          // A list/habit that becomes invisible (private to the other member,
          // or hard-purged) must remove its children from the partner's mirror
          // even when those children have no new feed rows of their own.
          if (
            (row.entityType === 'list' || row.entityType === 'habit') &&
            (state === undefined || !ownVisible) &&
            mayHold
          ) {
            parentsToCascade.push({
              entityType: row.entityType,
              entityId: row.entityId,
            })
          }

          if (visible && state !== undefined && !emitted.has(entityKey(row))) {
            const item = toRow(state)
            const size = encodedSize(item)
            if (items.length > 0 && bytes + size > MAX_PAGE_DATA_BYTES) {
              hasMore = true
              break
            }
            bytes += size
            emitted.add(entityKey(row))
            items.push(item)
          }
          nextCursor = row.seq
          if (visible) {
            entries.push({
              seq: row.seq,
              entityType: row.entityType,
              entityId: row.entityId,
              op: row.op,
              version: state?.version ?? row.version,
              updatedAt: state?.updatedAt ?? row.updatedAt,
              ownerId: state?.ownerId ?? row.ownerId,
              visibility:
                state?.visibility ??
                feedVisibility(row.entityType, row.visibility),
            })
            if (state === undefined) {
              // The row itself was hard-purged: the feed entry only advances
              // the cursor, but a mirror that still holds it must drop it.
              addRemoved(row)
            }
            continue
          }

          // DP-9: a spouse's visibility flip must reach this mirror as a
          // removal. It is not a delete and queues no mutation.
          if (mayHold) addRemoved(row)
        }

        if (parentsToCascade.length > 0) {
          const children = yield* repo.findChildIds(parentsToCascade)
          for (const child of children) addRemoved(child)
        }

        return {
          entries,
          items,
          removed,
          // A quiet household can safely pass unrelated feed entries already
          // present before the household read, even when its own page was empty.
          nextCursor: hasMore
            ? nextCursor
            : Math.max(nextCursor, position.maxSeq),
          hasMore,
          resetRequired: false,
          ...epoch,
        }
      }).pipe(Effect.orDie)

    const bootstrap = (input: {
      readonly userId: string
      readonly householdId: string
      /** Legacy paging for clients that predate `pageToken`. */
      readonly offset?: number
      /** The previous page's `nextPageToken`; wins over `offset`. */
      readonly pageToken?: string | undefined
      readonly limit?: number
    }): Effect.Effect<SyncBootstrapResponse> =>
      Effect.gen(function* () {
        const limit = Math.min(
          Math.max(input.limit ?? DEFAULT_PULL_LIMIT, 1),
          MAX_PULL_LIMIT,
        )
        const offset = Math.max(input.offset ?? 0, 0)
        const after =
          input.pageToken === undefined
            ? undefined
            : decodeBootstrapPageToken(input.pageToken)
        if (input.pageToken !== undefined && after === undefined) {
          // The route refuses a malformed token with a 400 before this runs.
          return yield* Effect.die(new Error('invalid bootstrap page token'))
        }
        // Read the high-water cursor *before* the visible rows. A write that
        // lands during paging then has a `seq` above the cursor and is delivered
        // by the next incremental pull; reading it afterwards could skip a row
        // that the page did not include. The client keeps the first page's
        // cursor, i.e. the position before any row was read.
        const position = yield* repo.feedPosition
        const cursor = position.maxSeq
        const refs = yield* repo.bootstrapPage({
          householdId: input.householdId,
          userId: input.userId,
          after,
          offset,
          limit,
        })
        let hasMore = refs.length > limit
        const page = hasMore ? refs.slice(0, limit) : refs
        const hydrated = yield* repo.bootstrapEntities(page)

        // Parent-gate inherited children exactly like `/sync/pull`: a fresh
        // mirror must not be seeded with a shared item/entry whose list/habit
        // is private to this member (or already hard-purged).
        const inheritedParentRefs = hydrated.flatMap(item => {
          const ref = inheritedParentRef(item)
          return ref === undefined ? [] : [ref]
        })
        const inheritedParentStates =
          inheritedParentRefs.length === 0
            ? new Map<string, SyncEntityState>()
            : yield* repo.findEntities(inheritedParentRefs)
        const allowed = hydrated.filter(item => {
          if (!isInheritedChild(item.entityType)) return true
          const parentRef = inheritedParentRef(item)
          if (parentRef === undefined) {
            // Legacy listItem with no list id: keep its wire visibility.
            return orphanChildIsDeliverable(item.entityType)
          }
          const parent = inheritedParentStates.get(entityKey(parentRef))
          // A list id that names no row is not the legacy no-id shape: the
          // child is dangling (hard-purged parent) and must not seed a mirror.
          if (parent === undefined) return false
          return visibleToMember(parent, input)
        })

        // `nextOffset` / `nextPageToken` advance over the refs consumed, not
        // the visible rows, so a filtered page can never make the client
        // re-read or skip a ref.
        const byKey = new Map(allowed.map(row => [entityKey(row), row]))
        const items: Array<SyncEntityRow> = []
        let consumed = 0
        let bytes = 0
        for (const ref of page) {
          const item = byKey.get(entityKey(ref))
          if (item !== undefined) {
            const size = encodedSize(item)
            if (items.length > 0 && bytes + size > MAX_PAGE_DATA_BYTES) {
              hasMore = true
              break
            }
            bytes += size
            items.push(item)
          }
          consumed += 1
        }
        const last = page[consumed - 1]
        return {
          items,
          nextOffset: offset + consumed,
          hasMore,
          cursor,
          ...(hasMore && last !== undefined
            ? { nextPageToken: bootstrapPageToken(last) }
            : {}),
          ...(position.epoch === undefined ? {} : { epoch: position.epoch }),
        }
      }).pipe(Effect.orDie)

    return { pull, bootstrap, push }
  }),
}) {}

export const SyncServiceLive = Layer.effect(SyncService, SyncService.make).pipe(
  Layer.provide(SyncRepoLive),
)
