import { Context, Effect, Layer, Option } from 'effect'
import { makeBudgetGuard } from './budget-guard.js'
import { D1Client } from '@effect/sql-d1'
import { SqlClient, Statement } from 'effect/sql'
import {
  defaultVisibilityFor,
  sameSyncValue,
  entityKey,
  type EntityRef,
  type SyncEntityRow,
  type SyncEntityType,
  type SyncOp,
  type Visibility,
} from '@tali/domain'
import {
  makeSyncRegistry,
  type ResolvedSyncEntityDefinition,
  type SyncEntityState,
  type SyncIndexInput,
  type SyncRegistry,
} from './sync-registry.js'

/**
 * Entity identity belongs to `@tali/domain` (the sync client and the web mirror
 * key the same rows); re-exported here because the API imports it from
 * `@tali/sql` alongside this repo.
 */
export { entityKey, type EntityRef } from '@tali/domain'

/**
 * D1-backed persistence for the sync engine (tickets #18, #34).
 *
 * The pull list is `change_feed` (global `seq`); the conflict field is the
 * entity row's per-row `version` (session draft §2). Every push write is built
 * as a statement sequence the service applies in **one** `D1Client.batch()`,
 * because D1 has no interactive transactions.
 *
 * Which tables/columns/allowlists exist is the registry's job
 * (`sync-registry.ts`); this module owns the SQL shape and the CAS gate.
 */

export interface FeedRow {
  readonly seq: number
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly op: SyncOp
  readonly version: number
  readonly updatedAt: string
  readonly ownerId: string
  readonly visibility: string
  /** `private` / `shared`, `none` (created by this write) or `unknown`. */
  readonly prevVisibility: string
}

/**
 * A bootstrap row's position in the global page order. The tuple is unique, so
 * it is a total order and a keyset page token.
 */
export interface BootstrapKey {
  readonly updatedAt: string
  readonly entityType: SyncEntityType
  readonly entityId: string
}

/**
 * The bootstrap order in JS. SQLite orders with BINARY collation; keep the
 * merge identical so a chunk-local LIMIT prefix cannot disagree with the
 * global order (and with the keyset comparison in SQL).
 */
const compareBootstrapKeys = (left: BootstrapKey, right: BootstrapKey) => {
  if (left.updatedAt !== right.updatedAt) {
    return left.updatedAt < right.updatedAt ? -1 : 1
  }
  if (left.entityType !== right.entityType) {
    return left.entityType < right.entityType ? -1 : 1
  }
  if (left.entityId === right.entityId) return 0
  return left.entityId < right.entityId ? -1 : 1
}

interface AppliedRow {
  readonly clientMutationId: string
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly serverVersion: number
  readonly seq: number
}

export interface AppliedMutation {
  readonly clientMutationId: string
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly version: number
  readonly seq: number
}

export interface EntityWrite {
  readonly state: SyncEntityState
  /** `null` inserts; otherwise the version this write is conditioned on (CAS). */
  readonly expectedVersion: number | null
}

export interface FeedWrite {
  readonly householdId: string
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly op: SyncOp
  readonly version: number
  readonly updatedAt: string
  readonly ownerId: string
  readonly visibility: Visibility
}

export interface AppliedWrite {
  readonly clientMutationId: string
  readonly householdId: string
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly version: number
  readonly createdAt: string
}

/**
 * D1 refuses a statement that binds more than 100 parameters
 * (<https://developers.cloudflare.com/d1/platform/limits/>), and `sql.in(...)`
 * expands to one bound parameter per value. Pull/bootstrap pages default to
 * 500 refs and a push may carry 200 entries, so every `IN` list is split into
 * chunks that leave headroom for the statement's other bindings. Without this
 * the first page above ~100 refs of a single entity type throws `SqlError`.
 */
const MAX_IN_PARAMS = 90

/**
 * D1's SQLite build allows at most five terms in a compound `SELECT`
 * (`too many terms in compound SELECT`). Node's bundled SQLite allows far more,
 * so a service-direct suite cannot catch an unbounded `UNION ALL`.
 */
const MAX_COMPOUND_SELECT_TERMS = 5

const chunked = <A>(
  values: ReadonlyArray<A>,
  size: number,
): ReadonlyArray<ReadonlyArray<A>> => {
  const chunks: Array<ReadonlyArray<A>> = []
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size))
  }
  return chunks
}

const toEntityRow = (state: SyncEntityState): SyncEntityRow => ({
  entityType: state.entityType,
  entityId: state.entityId,
  version: state.version,
  updatedAt: state.updatedAt,
  deletedAt: state.deletedAt,
  data: state.data,
})

/**
 * A stored visibility column, defaulting through the aggregate's policy rather
 * than blindly to `shared` (ADR-0011). A corrupt/legacy value on a
 * private-by-default aggregate must not become readable by the partner.
 */
const storedVisibility = (
  entityType: SyncEntityType,
  value: unknown,
): Visibility =>
  value === 'private' || value === 'shared'
    ? value
    : defaultVisibilityFor(entityType)

export class SyncRepo extends Context.Service<SyncRepo>()('SyncRepo', {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const d1 = yield* D1Client.D1Client
    const registry: SyncRegistry = makeSyncRegistry(sql)

    const definition = (
      entityType: SyncEntityType,
    ): ResolvedSyncEntityDefinition | undefined => registry.get(entityType)

    /**
     * Batch-hydrate entity rows behind feed/push references. Rows live in
     * per-entity tables, so this is one `IN` query per distinct type present
     * in the page — never a query per row. Ids are chunked because a page can
     * hold far more refs than D1 allows bound parameters in one statement.
     */
    const findEntities = (refs: ReadonlyArray<EntityRef>) =>
      Effect.gen(function* () {
        const byType = new Map<SyncEntityType, Set<string>>()
        for (const ref of refs) {
          const ids = byType.get(ref.entityType) ?? new Set<string>()
          ids.add(ref.entityId)
          byType.set(ref.entityType, ids)
        }
        const states = new Map<string, SyncEntityState>()
        for (const [entityType, ids] of byType) {
          const def = registry.get(entityType)
          if (def === undefined) continue
          for (const chunk of chunked([...ids], MAX_IN_PARAMS)) {
            const rows = yield* sql<Record<string, unknown>>`
              SELECT ${sql.literal(def.select)} FROM ${sql.literal(def.table)}
              WHERE ${sql.in('id', chunk)}
            `
            for (const row of rows) {
              const id = String(row.id)
              states.set(entityKey({ entityType, entityId: id }), {
                entityType,
                entityId: id,
                householdId:
                  typeof row.householdId === 'string' ? row.householdId : null,
                ownerId: typeof row.ownerId === 'string' ? row.ownerId : '',
                visibility: storedVisibility(entityType, row.visibility),
                version:
                  typeof row.version === 'number'
                    ? row.version
                    : Number(row.version ?? 0),
                updatedAt: String(row.updatedAt ?? ''),
                deletedAt:
                  typeof row.deletedAt === 'string' ? row.deletedAt : null,
                data: def.hydrate(row),
              })
            }
          }
        }
        return states
      })

    /**
     * Every existing child row of the given parents, regardless of the child's
     * own visibility/deleted flag.
     *
     * `/sync/pull` uses this when a parent becomes invisible to a member (it
     * went private, or was hard-purged): the child feed rows did not change, so
     * the only way the partner learns to drop the orphaned items/entries is an
     * explicit removal. The child table/column comes from the same parent rule
     * the push path already trusts.
     */
    const findChildIds = (refs: ReadonlyArray<EntityRef>) =>
      Effect.gen(function* () {
        const byParent = new Map<SyncEntityType, Set<string>>()
        for (const ref of refs) {
          const ids = byParent.get(ref.entityType) ?? new Set<string>()
          ids.add(ref.entityId)
          byParent.set(ref.entityType, ids)
        }
        const children: Array<EntityRef> = []
        const seen = new Set<string>()
        for (const def of registry.all()) {
          const parent = def.parent
          if (parent === undefined) continue
          const ids = byParent.get(parent.entityType)
          if (ids === undefined || ids.size === 0) continue
          for (const chunk of chunked([...ids], MAX_IN_PARAMS)) {
            const rows = yield* sql<{ readonly id: string }>`
              SELECT id FROM ${sql.literal(def.table)}
              WHERE ${sql.in(parent.column, chunk)}
            `
            for (const row of rows) {
              const child: EntityRef = {
                entityType: def.entityType,
                entityId: String(row.id),
              }
              const key = entityKey(child)
              if (seen.has(key)) continue
              seen.add(key)
              children.push(child)
            }
          }
        }
        return children
      })

    /**
     * Dedupe pre-read: which of these mutation ids has the server already
     * applied? Scoped to the household so a ledger row can never hand another
     * household's row back in a push result.
     */
    const findApplied = (input: {
      readonly householdId: string
      readonly clientMutationIds: ReadonlyArray<string>
    }) =>
      Effect.gen(function* () {
        const unique = [...new Set(input.clientMutationIds)]
        if (unique.length === 0) return new Map<string, AppliedMutation>()
        const rows: Array<AppliedRow> = []
        for (const chunk of chunked(unique, MAX_IN_PARAMS)) {
          rows.push(
            ...(yield* sql<AppliedRow>`
            SELECT client_mutation_id AS clientMutationId, entity_type AS entityType,
                   entity_id AS entityId, server_version AS serverVersion, seq
            FROM applied_mutations
            WHERE household_id = ${input.householdId}
              AND ${sql.in('client_mutation_id', chunk)}
          `),
          )
        }
        return new Map(
          rows.map(row => [
            row.clientMutationId,
            {
              clientMutationId: row.clientMutationId,
              entityType: row.entityType,
              entityId: row.entityId,
              version: row.serverVersion,
              seq: row.seq,
            },
          ]),
        )
      })

    /** A page of the household feed, plus one extra row to detect `hasMore`. */
    const pullFeed = (input: {
      readonly householdId: string
      readonly cursor: number
      readonly limit: number
    }) =>
      sql<FeedRow>`
        SELECT seq, entity_type AS entityType, entity_id AS entityId, op, version,
               updated_at AS updatedAt, owner_id AS ownerId, visibility,
               prev_visibility AS prevVisibility
        FROM change_feed
        WHERE household_id = ${input.householdId} AND seq > ${input.cursor}
        ORDER BY seq ASC
        LIMIT ${input.limit + 1}
      `

    /**
     * All visible live rows for a fresh mirror / stale cursor
     * (`/sync/bootstrap`), across every registered aggregate.
     *
     * The per-entity branches are `UNION ALL`ed with a literal entity type, so
     * paging/ordering is one global sequence: `updated_at`, then type/id as a
     * stable tiebreak. `(updatedAt, entityType, id)` is unique (an id belongs
     * to one row per table), so it is a total order. Hydration happens in
     * `findEntities` on the page refs — this query only decides *which* rows
     * belong to the page.
     *
     * Paging is by **keyset**: `after` is the last key of the previous page and
     * each branch reads only rows strictly after it. A row that is updated or
     * trashed while a device bootstraps leaves its position without shifting
     * the rows that follow it, so no row can fall into a page gap (an updated
     * row moves to the end and is delivered again, which is harmless). The
     * legacy `offset` form is kept for clients that predate the page token: it
     * reads an `offset + limit` prefix per group and can skip a row at the
     * boundary when an earlier row changes between page requests.
     *
     * D1's SQLite build caps a **compound SELECT at five terms**, while the
     * registry has more aggregates: one `UNION ALL` over every table fails with
     * `too many terms in compound SELECT` (the boundary suite caught this;
     * Node's unbounded SQLite hid it). So the branches are grouped into chunks
     * of at most five, each chunk reads its own prefix up to the page end, and
     * the chunks are merged by the same ordering before slicing.
     */
    const bootstrapPage = (input: {
      readonly householdId: string
      readonly userId: string
      readonly after?: BootstrapKey | undefined
      readonly offset: number
      readonly limit: number
    }) =>
      Effect.gen(function* () {
        // The global page can only draw rows that are inside every group's
        // `offset + limit + 1` prefix, so each chunk reads that many rows.
        // With a keyset `after`, the offset is 0.
        const offset = input.after === undefined ? input.offset : 0
        const prefix = offset + input.limit + 1
        const after = input.after
        const rows: Array<BootstrapKey> = []

        for (const group of chunked(
          registry.all(),
          MAX_COMPOUND_SELECT_TERMS,
        )) {
          // Not `visibleScopeSql`: each entity's column names come from its own
          // registry definition (`def.scope` / `def.softDeleteColumn`), so the
          // federated read is parameterised from the registry instead.
          const branches = group.map(
            def =>
              sql`
              SELECT ${def.entityType} AS entityType, id, updated_at AS updatedAt
              FROM ${sql.literal(def.table)}
              WHERE ${sql.literal(def.scope.householdId)} = ${input.householdId}
                AND ${sql.literal(def.softDeleteColumn)} IS NULL
                AND (${sql.literal(def.scope.ownerId)} = ${input.userId}
                  OR ${sql.literal(def.scope.visibility)} = 'shared')
                ${
                  after === undefined
                    ? sql``
                    : sql`AND (updated_at, ${def.entityType}, id) > (${after.updatedAt}, ${after.entityType}, ${after.entityId})`
                }
            `,
          )
          rows.push(
            ...(yield* sql<{
              readonly entityType: SyncEntityType
              readonly id: string
              readonly updatedAt: string
            }>`
            ${sql.join(' UNION ALL ', false)(branches)}
            ORDER BY updatedAt ASC, entityType ASC, id ASC
            LIMIT ${prefix}
          `).map(row => ({
              entityType: row.entityType,
              entityId: row.id,
              updatedAt: row.updatedAt,
            })),
          )
        }

        rows.sort(compareBootstrapKeys)
        return rows.slice(offset, offset + input.limit + 1)
      })

    /** Hydrate a page of bootstrap refs into wire rows. */
    const bootstrapEntities = (refs: ReadonlyArray<EntityRef>) =>
      Effect.map(findEntities(refs), states =>
        refs.flatMap(ref => {
          const state = states.get(entityKey(ref))
          return state === undefined ? [] : [toEntityRow(state)]
        }),
      )

    /**
     * Where the feed stands, in one read: the oldest and newest retained `seq`
     * and the database epoch (migration 0016). Pull uses all three to decide
     * `resetRequired`; bootstrap hands `maxSeq` + `epoch` to the client.
     */
    const feedPosition = Effect.gen(function* () {
      const rows = yield* sql<{
        readonly minSeq: number | null
        readonly maxSeq: number | null
        readonly epoch: string | null
      }>`
        SELECT (SELECT MIN(seq) FROM change_feed) AS minSeq,
               (SELECT MAX(seq) FROM change_feed) AS maxSeq,
               (SELECT epoch FROM sync_meta WHERE id = 1) AS epoch
      `
      const row = rows[0]
      return {
        minSeq:
          row?.minSeq === null || row?.minSeq === undefined
            ? Option.none<number>()
            : Option.some(row.minSeq),
        maxSeq: row?.maxSeq ?? 0,
        epoch: row?.epoch ?? undefined,
      }
    })

    /** Bound feed growth + replay memory to the 90-day window (§DP-8). */
    const prune = (cutoff: string) =>
      Effect.gen(function* () {
        // Keep the newest feed row even when it is older than the window: it is
        // the high-water marker that keeps `minSeq` non-empty, so a cursor that
        // predates the pruned window is still detected as stale.
        yield* sql`
          DELETE FROM change_feed
          WHERE updated_at < ${cutoff}
            AND seq < (SELECT MAX(seq) FROM change_feed)
        `
        yield* sql`DELETE FROM applied_mutations WHERE created_at < ${cutoff}`
      })

    /**
     * The entity write: insert, or a compare-and-set update on the row version.
     *
     * The `changes()` gate on the two statements that follow is what makes the
     * CAS real inside a D1 batch: SQLite's `changes()` is the row count of the
     * preceding statement, so when another writer wins between our pre-read and
     * this batch, nothing is appended to the feed and nothing is recorded in
     * `applied_mutations`. The service then treats the entry as contended and
     * asks the client to retry (the retry re-resolves against fresh state).
     */
    const writeEntity = ({
      state,
      expectedVersion,
    }: EntityWrite): Statement.Statement<unknown> => {
      const def = registry.get(state.entityType)
      if (def === undefined) {
        throw new Error(
          `sync entity type is not registered: ${state.entityType}`,
        )
      }
      return expectedVersion === null
        ? def.insert(state)
        : def.update(state, expectedVersion)
    }

    /**
     * The statements that maintain a derived index next to the row (the note
     * search index, #41).
     *
     * They belong to the **same batch** as the entity write and run right
     * after it: every one of them is gated on the row reaching the version
     * this write stamped, so a lost compare-and-set leaves the index
     * describing the row that is actually stored.
     *
     * `change` is the optional context a caller has (the push path has both
     * the previous row and the patch); without it the hook behaves as before
     * and always indexes.
     */
    const indexStatements = (
      state: SyncEntityState,
      change?: Omit<SyncIndexInput, 'state'>,
    ): ReadonlyArray<Statement.Statement<unknown>> => {
      const def = registry.get(state.entityType)
      const indexes = def?.index?.({ state, ...change }) ?? []
      if (
        def === undefined ||
        !Array.isArray(change?.patch?.tagIds) ||
        sameSyncValue(
          change.previous?.data.tagIds ?? [],
          state.data.tagIds ?? [],
        ) ||
        (state.entityType !== 'task' &&
          state.entityType !== 'note' &&
          state.entityType !== 'listItem')
      )
        return indexes

      // RPCs maintain their own joins. Generic pushes replace them from the
      // winning stored row, inside its original CAS-gated batch.
      const table = sql.literal(def.table)
      return [
        ...indexes,
        sql`DELETE FROM item_tags WHERE item_id = ${state.entityId} AND item_type = ${state.entityType}
          AND EXISTS (SELECT 1 FROM ${table} WHERE id = ${state.entityId}
            AND version = ${state.version} AND updated_at = ${state.updatedAt})`,
        sql`INSERT OR IGNORE INTO item_tags (item_id,item_type,tag_id,household_id,created_at)
          SELECT i.id, ${state.entityType}, t.id, i.household_id, i.updated_at
          FROM ${table} i JOIN json_each(i.tag_ids) j
          JOIN tags t ON t.id = j.value AND t.household_id = i.household_id AND t.deleted_at IS NULL
          WHERE i.id = ${state.entityId} AND i.version = ${state.version} AND i.updated_at = ${state.updatedAt}`,
      ]
    }

    /**
     * Append the feed row, but only if the entity write above changed a row.
     * Must run immediately before `recordApplied`.
     *
     * `prev_visibility` is the entity's visibility before this write: the
     * snapshot on its latest feed row, `none` for a create, `unknown` when
     * that row was already pruned. `/sync/pull` uses it to send a removal only
     * to a member who could have held the row (migration 0017).
     */
    const appendFeed = (entry: FeedWrite): Statement.Statement<unknown> =>
      sql`
        INSERT INTO change_feed
          (household_id, entity_type, entity_id, op, version, updated_at, owner_id,
           visibility, prev_visibility)
        SELECT ${entry.householdId}, ${entry.entityType}, ${entry.entityId}, ${entry.op},
               ${entry.version}, ${entry.updatedAt}, ${entry.ownerId}, ${entry.visibility},
               COALESCE(
                 (SELECT visibility FROM change_feed
                  WHERE entity_type = ${entry.entityType} AND entity_id = ${entry.entityId}
                  ORDER BY seq DESC LIMIT 1),
                 CASE WHEN ${entry.version} = 1 THEN 'none' ELSE 'unknown' END
               )
        WHERE changes() = 1
      `

    /**
     * Dedupe row; `last_insert_rowid()` is the feed seq appended just above.
     * Gated the same way, so a CAS miss records nothing at all.
     */
    const recordApplied = (entry: AppliedWrite): Statement.Statement<unknown> =>
      sql`
        INSERT OR IGNORE INTO applied_mutations
          (client_mutation_id, household_id, entity_type, entity_id, server_version, seq, created_at)
        SELECT ${entry.clientMutationId}, ${entry.householdId}, ${entry.entityType},
               ${entry.entityId}, ${entry.version}, last_insert_rowid(), ${entry.createdAt}
        WHERE changes() = 1
      `

    const commit = (statements: ReadonlyArray<Statement.Statement<unknown>>) =>
      statements.length === 0 ? Effect.succeed([]) : d1.batch(statements)

    return {
      budget: makeBudgetGuard(sql),
      definition,
      findEntities,
      findChildIds,
      findApplied,
      pullFeed,
      bootstrapPage,
      bootstrapEntities,
      feedPosition,
      prune,
      writeEntity,
      indexStatements,
      appendFeed,
      recordApplied,
      commit,
    }
  }),
}) {}

export const SyncRepoLive = Layer.effect(SyncRepo, SyncRepo.make)
