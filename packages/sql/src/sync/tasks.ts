import { type SqlClient, Statement } from 'effect/sql'
import { successorTask, validateTask, Task } from '@tali/domain'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { TASK_TABLE } from '../task-repo.js'
import {
  type SyncEntityState,
  type SyncFieldGuard,
  type SyncEntityDefinition,
  encodeText,
  asText,
  storedVisibility,
  createdVisibility,
  parseJson,
  asStringArray,
  isString,
  isNullableString,
  isStringArray,
  isOneOf,
  isNullableOneOf,
  isJson,
  mergeFields,
  syncValues,
  withSchema,
  normalizeInstantText,
  purgeItemTagJoins,
} from './shared.js'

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

export const taskDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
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
