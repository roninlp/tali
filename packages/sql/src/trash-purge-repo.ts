import { Context, Effect, Layer } from 'effect'
import { D1Client } from '@effect/sql-d1'
import { SqlClient, SqlError, Statement } from 'effect/sql'
import { TRASH_RETENTION_MS, type SyncEntityType } from '@tali/domain'
import {
  makeSyncRegistry,
  type ResolvedSyncEntityDefinition,
  type SyncRegistry,
} from './sync-registry.js'

/**
 * The trash purge (ticket #85; the 30-day hard delete settled in #7/#8).
 *
 * A soft delete keeps the row restorable for 30 days. After that the nightly
 * sweep removes it from three places **in one D1 batch**, so a crash can never
 * leave a note's search text, or a row's feed history, pointing at data that no
 * longer exists:
 *
 * 1. child rows (and their feed entries) that a foreign key would cascade;
 * 2. the aggregate's own row, plus the `purge` hook's derived state and
 *    reference repairs;
 * 3. every `change_feed` entry for the row.
 *
 * Each purged row (child rows included) then leaves exactly **one** fresh
 * `delete` feed row, so every mirror that still holds it — whatever its cursor
 * — is told to drop it by `/sync/pull`. The 90-day feed prune removes that row
 * like any other.
 *
 * The purge is **idempotent** and **bounded**. Each tick takes at most
 * {@link PURGE_MAX_ROWS_PER_AGGREGATE} rows per aggregate and stops before D1's
 * per-invocation query ceiling ({@link PURGE_MAX_QUERIES_PER_TICK}); a large
 * backlog drains over successive hours. Chunks are 40 ids so the widest
 * statement (two id lists) stays below D1's 100-bound-parameter limit.
 *
 * Two details make a concurrent restore safe:
 *
 * - every row delete repeats `deleted_at < cutoff`, so a row the user restored
 *   between the selection read and the batch survives;
 * - every feed/index cleanup is gated on the row *not* being live (or on the
 *   row being expired), so the same race cannot strip a restored row's history
 *   or search text.
 *
 * Aggregate-specific work lives in the registry's `purge` hook, next to the
 * aggregate it belongs to (`sync-registry.ts`). This module only owns ordering,
 * parent/child cleanup, budgeting and the feed guard.
 */

/** At most this many rows per aggregate per hourly tick. */
export const PURGE_MAX_ROWS_PER_AGGREGATE = 40
/**
 * D1 queries a tick may use: each read and each `batch()` (D1 counts a batch as
 * one query, <https://developers.cloudflare.com/d1/platform/limits/>). D1 Free
 * allows 50 per invocation; the margin covers the nightly runner's other
 * maintenance queries in the same invocation.
 */
export const PURGE_MAX_QUERIES_PER_TICK = 40
/** Bound parameters per cleanup statement (D1 rejects > 100). */
export const PURGE_CHUNK_SIZE = 40

export interface PurgeEntityResult {
  readonly entityType: SyncEntityType
  readonly selected: number
  readonly purged: number
}

export interface TrashPurgeResult {
  /** The sweep's nominal clock (`controller.scheduledTime`). */
  readonly at: string
  /** Deleted rows strictly older than this instant are purged. */
  readonly cutoff: string
  readonly purged: number
  readonly entities: ReadonlyArray<PurgeEntityResult>
  /** D1 queries used by this tick: selection reads plus one per batch. */
  readonly queries: number
  /** True when a backlog remains (a row or query cap stopped the sweep). */
  readonly capped: boolean
  readonly oldestOverdueMs: number
}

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

/** Child aggregates first, derived from the registry's `parent` metadata. */
const parentDepth = (
  registry: SyncRegistry,
  definition: ResolvedSyncEntityDefinition,
): number => {
  const seen = new Set<SyncEntityType>()
  let depth = 0
  let current: ResolvedSyncEntityDefinition | undefined = definition
  while (current?.parent !== undefined && !seen.has(current.entityType)) {
    seen.add(current.entityType)
    const parent = registry.get(current.parent.entityType)
    if (parent === undefined) break
    depth += 1
    current = parent
  }
  return depth
}

const ordered = (
  registry: SyncRegistry,
): ReadonlyArray<ResolvedSyncEntityDefinition> =>
  [...registry.all()].sort((a, b) => {
    const depth = parentDepth(registry, b) - parentDepth(registry, a)
    return depth !== 0 ? depth : a.entityType.localeCompare(b.entityType)
  })

const childrenOf = (
  definitions: ReadonlyArray<ResolvedSyncEntityDefinition>,
  parent: ResolvedSyncEntityDefinition,
): ReadonlyArray<ResolvedSyncEntityDefinition> =>
  definitions.filter(
    definition =>
      definition.parent?.entityType === parent.entityType &&
      definition.parent.cascade !== false,
  )

export class TrashPurgeRepo extends Context.Service<TrashPurgeRepo>()(
  'TrashPurgeRepo',
  {
    make: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const d1 = yield* D1Client.D1Client
      const registry = makeSyncRegistry(sql)
      const definitions = registry.all()

      /**
       * The one feed row a purged entity leaves behind. Its fresh `seq` is
       * above every client cursor, so `/sync/pull` (which turns a feed row
       * whose entity is missing into `removed`) tells every household mirror
       * that still holds the row, including one that already pulled the soft
       * delete, to drop it. It is an ordinary feed row: the 90-day prune
       * removes it with the rest of the window. Rows without a household never
       * reached a mirror and have no feed scope, so they leave nothing.
       */
      const finalFeedRow = (
        definition: ResolvedSyncEntityDefinition,
        now: string,
        where: Statement.Fragment,
      ): Statement.Statement<unknown> => {
        const scope = definition.scope
        return sql`
          INSERT INTO change_feed
            (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility,
             prev_visibility)
          SELECT ${sql.literal(scope.householdId)}, ${definition.entityType}, id, 'delete',
                 version, ${now}, ${sql.literal(scope.ownerId)}, ${sql.literal(scope.visibility)},
                 ${sql.literal(scope.visibility)}
          FROM ${sql.literal(definition.table)}
          WHERE ${sql.literal(scope.householdId)} IS NOT NULL AND ${where}
        `
      }

      /**
       * Plan one parent chunk. Child rows are removed explicitly (not left to a
       * FK cascade) so their feed entries can be deleted before the parent row
       * disappears; the registry's `parent` rule supplies the column, so a new
       * child aggregate cannot drift.
       */
      const planChunk = (
        definition: ResolvedSyncEntityDefinition,
        ids: ReadonlyArray<string>,
        now: string,
        cutoff: string,
      ): Effect.Effect<
        {
          readonly statements: ReadonlyArray<Statement.Statement<unknown>>
          readonly reads: number
          /** Index of the row-delete statement in `statements` (RETURNING id). */
          readonly deletedResult: number
        },
        SqlError.SqlError
      > =>
        Effect.gen(function* () {
          const statements: Array<Statement.Statement<unknown>> = []
          let reads = 0

          for (const child of childrenOf(definitions, definition)) {
            const parent = child.parent
            if (parent === undefined) continue

            // A child with its own derived state gets its purge hook first; the
            // ids are read from the child table because the parent rows still
            // exist at this point.
            if (child.purge !== undefined) {
              const childRows = yield* sql<{ readonly id: string }>`
              SELECT id FROM ${sql.literal(child.table)}
              WHERE ${sql.in(parent.column, ids)}
            `
              reads += 1
              for (const chunk of chunked(
                childRows.map(row => row.id),
                PURGE_CHUNK_SIZE,
              )) {
                statements.push(...child.purge({ ids: chunk, now, cutoff }))
              }
            }

            // A parent restored between the selection read and this batch must
            // keep its children: gate every statement on the parent still being
            // expired. Feed entries first, because after the child rows are gone
            // the subqueries can no longer find them; the history is replaced by
            // one final removal row (see `finalFeedRow`).
            const parentNotLive = sql`NOT EXISTS (
            SELECT 1 FROM ${sql.literal(definition.table)} AS parent
            WHERE ${sql.in('id', ids)}
              AND parent.${sql.literal(definition.softDeleteColumn)} IS NULL
          )`
            statements.push(sql`
            DELETE FROM change_feed
            WHERE entity_type = ${child.entityType}
              AND ${parentNotLive}
              AND entity_id IN (
                SELECT id FROM ${sql.literal(child.table)}
                WHERE ${sql.in(parent.column, ids)}
              )
          `)
            statements.push(
              finalFeedRow(
                child,
                now,
                sql`${parentNotLive} AND ${sql.in(parent.column, ids)}`,
              ),
            )
            statements.push(sql`
            DELETE FROM ${sql.literal(child.table)}
            WHERE ${parentNotLive}
              AND ${sql.in(parent.column, ids)}
          `)
          }

          if (definition.purge !== undefined) {
            statements.push(...definition.purge({ ids, now, cutoff }))
          }

          // Only rows this batch really deletes lose their history (same
          // `deleted_at < cutoff` gate as the row delete), and each one leaves a
          // single fresh removal row behind.
          const expired = sql`${sql.in('id', ids)}
            AND ${sql.literal(definition.softDeleteColumn)} < ${cutoff}`
          statements.push(sql`
          DELETE FROM change_feed
          WHERE entity_type = ${definition.entityType}
            AND ${sql.in('entity_id', ids)}
            AND EXISTS (
              SELECT 1 FROM ${sql.literal(definition.table)} AS expired
              WHERE expired.id = change_feed.entity_id
                AND expired.${sql.literal(definition.softDeleteColumn)} < ${cutoff}
            )
        `)
          statements.push(finalFeedRow(definition, now, expired))

          const deletedResult = statements.length
          statements.push(sql`
          DELETE FROM ${sql.literal(definition.table)}
          WHERE ${expired}
          RETURNING id
        `)

          return { statements, reads, deletedResult }
        })

      /**
       * One bounded sweep at `now`. `now` is the cron tick's nominal instant, so
       * two invocations for the same night compute the same cutoff; the second
       * finds nothing to delete and is a no-op.
       */
      const purge = (
        now: string,
      ): Effect.Effect<TrashPurgeResult, SqlError.SqlError> =>
        Effect.gen(function* () {
          const cutoff = new Date(
            Date.parse(now) - TRASH_RETENTION_MS,
          ).toISOString()
          const entities: Array<PurgeEntityResult> = []
          let purged = 0
          let queries = 0
          let capped = false

          // Progress is durable in the remaining tombstones. Rotate the first
          // type by nominal hour so an expensive type cannot starve the tail.
          const types = ordered(registry)
          const start = Math.floor(Date.parse(now) / 3600000) % types.length
          let oldestOverdueMs = 0
          sweep: for (const definition of [
            ...types.slice(start),
            ...types.slice(0, start),
          ]) {
            if (queries >= PURGE_MAX_QUERIES_PER_TICK) {
              capped = true
              break
            }
            // One extra row tells us whether the aggregate has a backlog; an
            // exact 40 rows is therefore not reported as capped.
            const rows = yield* sql<{
              readonly id: string
              readonly deletedAt: string
            }>`
            SELECT id, ${sql.literal(definition.softDeleteColumn)} AS deletedAt FROM ${sql.literal(definition.table)}
            WHERE ${sql.literal(definition.softDeleteColumn)} < ${cutoff}
            ORDER BY ${sql.literal(definition.softDeleteColumn)} ASC, id ASC
            LIMIT ${PURGE_MAX_ROWS_PER_AGGREGATE + 1}
          `
            queries += 1
            if (rows.length === 0) continue
            oldestOverdueMs = Math.max(
              oldestOverdueMs,
              Date.parse(cutoff) - Date.parse(rows[0]!.deletedAt),
            )
            if (rows.length > PURGE_MAX_ROWS_PER_AGGREGATE) capped = true

            const selected = rows.slice(0, PURGE_MAX_ROWS_PER_AGGREGATE)
            let entityPurged = 0
            for (const ids of chunked(
              selected.map(row => row.id),
              PURGE_CHUNK_SIZE,
            )) {
              const plan = yield* planChunk(definition, ids, now, cutoff)
              if (queries + plan.reads + 1 > PURGE_MAX_QUERIES_PER_TICK) {
                queries += plan.reads
                capped = true
                entities.push({
                  entityType: definition.entityType,
                  selected: selected.length,
                  purged: entityPurged,
                })
                break sweep
              }
              // One batch per chunk: atomic row/feed/index removal, and partial
              // progress is durable if a later chunk is cut off. `RETURNING id`
              // makes the logged count the rows that actually disappeared (a row
              // restored mid-flight is not one of them).
              const results = yield* d1.batch(plan.statements)
              const deleted = results[plan.deletedResult]
              const deletedIds = Array.isArray(deleted) ? deleted : ids
              queries += plan.reads + 1
              entityPurged += deletedIds.length
              purged += deletedIds.length
            }

            entities.push({
              entityType: definition.entityType,
              selected: selected.length,
              purged: entityPurged,
            })
          }

          return {
            at: now,
            cutoff,
            purged,
            entities,
            queries,
            capped,
            oldestOverdueMs,
          }
        })

      return { purge }
    }),
  },
) {}

export const TrashPurgeRepoLive = Layer.effect(
  TrashPurgeRepo,
  TrashPurgeRepo.make,
)
