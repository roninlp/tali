import type { SqlClient } from 'effect/sql'
import type { SyncEntityType } from '@tali/domain'
import {
  withRegistryDefaults,
  type ResolvedSyncEntityDefinition,
  type SyncEntityDefinition,
  type SyncRegistry,
} from './sync/shared.js'
import { taskDefinition } from './sync/tasks.js'
import { projectDefinition, tagDefinition } from './sync/projects-tags.js'
import { listDefinition, listItemDefinition } from './sync/lists.js'
import { noteDefinition } from './sync/notes.js'
import { eventDefinition } from './sync/calendar.js'
import { habitDefinition, habitEntryDefinition } from './sync/habits.js'
import { reminderDefinition } from './sync/reminders.js'
import { occasionDefinition } from './sync/occasions.js'
import {
  budgetCategoryDefinition,
  budgetCardDefinition,
  budgetGroupDefinition,
  budgetGroupMonthDefinition,
  budgetMonthDefinition,
  budgetTransactionDefinition,
  savingsPotDefinition,
  savingsEntryDefinition,
} from './sync/budget.js'

export {
  type SyncEntityState,
  type SyncEntityMeta,
  type SyncRawRow,
  type SyncCreateContext,
  type SyncMergeInput,
  type SyncMergeDefaults,
  type SyncFieldGuard,
  type SyncScopeColumns,
  SYNC_SCOPE_COLUMNS,
  type SyncEntityDefinition,
  type SyncGuardInput,
  type SyncGuardRejection,
  type SyncIndexInput,
  type SyncParentRule,
  type SyncPurgeInput,
  type SyncSpawnInput,
  type SyncSpawn,
  type SyncRegistry,
  type ResolvedSyncEntityDefinition,
} from './sync/shared.js'

// The keys are exhaustive. Keep this order stable for existing bootstrap cursors.
const factories = {
  task: taskDefinition,
  project: projectDefinition,
  tag: tagDefinition,
  list: listDefinition,
  listItem: listItemDefinition,
  note: noteDefinition,
  event: eventDefinition,
  habit: habitDefinition,
  habitEntry: habitEntryDefinition,
  reminder: reminderDefinition,
  occasion: occasionDefinition,
  budgetCategory: budgetCategoryDefinition,
  budgetCard: budgetCardDefinition,
  budgetGroup: budgetGroupDefinition,
  budgetGroupMonth: budgetGroupMonthDefinition,
  budgetMonth: budgetMonthDefinition,
  budgetTransaction: budgetTransactionDefinition,
  savingsPot: savingsPotDefinition,
  savingsEntry: savingsEntryDefinition,
} satisfies Record<
  SyncEntityType,
  (sql: SqlClient.SqlClient) => SyncEntityDefinition
>

export const SYNC_ENTITY_TYPES = Object.keys(
  factories,
) as ReadonlyArray<SyncEntityType>

export const makeSyncRegistry = (sql: SqlClient.SqlClient): SyncRegistry => {
  const definitions = SYNC_ENTITY_TYPES.map(type => {
    const definition = factories[type](sql)
    if (definition.entityType !== type)
      throw new Error('Invalid sync registration for ' + type)
    return withRegistryDefaults(definition)
  })
  const byType = new Map<SyncEntityType, ResolvedSyncEntityDefinition>(
    definitions.map(definition => [definition.entityType, definition]),
  )
  return {
    get: entityType => byType.get(entityType),
    all: () => definitions,
  }
}
