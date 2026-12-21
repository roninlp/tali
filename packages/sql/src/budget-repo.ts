import { column, columnCodecs, defineTable, selectList } from './columns.js'

/**
 * Column descriptors for the budgeting tables. The sync registry generates
 * its projection, INSERT and UPDATE statements from these; the settlement
 * service uses the SELECT lists for its read models.
 */

export const BUDGET_CATEGORY_TABLE = defineTable('budget_categories', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('name', { codec: columnCodecs.text }),
  column('kind', { codec: columnCodecs.text }),
  column('color', { codec: columnCodecs.nullableText }),
  column('archived_at', 'archivedAt', { codec: columnCodecs.nullableText }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const BUDGET_CARD_TABLE = defineTable('budget_cards', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('name', { codec: columnCodecs.text }),
  column('color', { codec: columnCodecs.nullableText }),
  column('archived_at', 'archivedAt', { codec: columnCodecs.nullableText }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const BUDGET_GROUP_TABLE = defineTable('budget_groups', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('name', { codec: columnCodecs.text }),
  column('color', { codec: columnCodecs.nullableText }),
  column('default_amount', 'defaultAmount', { codec: columnCodecs.int }),
  column('category_ids', 'categoryIds', { codec: columnCodecs.json }),
  column('archived_at', 'archivedAt', { codec: columnCodecs.nullableText }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const BUDGET_GROUP_MONTH_TABLE = defineTable('budget_group_months', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('group_id', 'groupId', { codec: columnCodecs.text }),
  column('month_key', 'monthKey', { codec: columnCodecs.text }),
  column('name', { codec: columnCodecs.text }),
  column('color', { codec: columnCodecs.nullableText }),
  column('allocation', { codec: columnCodecs.int }),
  column('category_ids', 'categoryIds', { codec: columnCodecs.json }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const BUDGET_MONTH_TABLE = defineTable('budget_months', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('month_key', 'monthKey', { codec: columnCodecs.text }),
  column('status', { codec: columnCodecs.text }),
  column('closed_at', 'closedAt', { codec: columnCodecs.nullableText }),
  column('color', { codec: columnCodecs.nullableText }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const BUDGET_TRANSACTION_TABLE = defineTable('budget_transactions', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('amount', { codec: columnCodecs.int }),
  column('category_id', 'categoryId', { codec: columnCodecs.text }),
  column('card_id', 'cardId', { codec: columnCodecs.nullableText }),
  column('date', { codec: columnCodecs.text }),
  column('note', { codec: columnCodecs.nullableText }),
  column('color', { codec: columnCodecs.nullableText }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const SAVINGS_POT_TABLE = defineTable('savings_pots', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('name', { codec: columnCodecs.text }),
  column('color', { codec: columnCodecs.nullableText }),
  column('archived_at', 'archivedAt', { codec: columnCodecs.nullableText }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const SAVINGS_ENTRY_TABLE = defineTable('savings_entries', [
  column('id', { updatable: false }),
  column('type', { updatable: false }),
  column('pot_id', 'potId', { codec: columnCodecs.text }),
  column('amount', { codec: columnCodecs.int }),
  column('kind', { codec: columnCodecs.text }),
  column('date', { codec: columnCodecs.text }),
  column('note', { codec: columnCodecs.nullableText }),
  column('source_month_key', 'sourceMonthKey', {
    updatable: false,
    codec: columnCodecs.nullableText,
  }),
  column('source_group_id', 'sourceGroupId', {
    updatable: false,
    codec: columnCodecs.nullableText,
  }),
  column('color', { codec: columnCodecs.nullableText }),
  column('owner_id', 'ownerId', { updatable: false }),
  column('household_id', 'householdId', { updatable: false }),
  column('visibility'),
  column('created_at', 'createdAt', {
    updatable: false,
    codec: columnCodecs.text,
  }),
  column('updated_at', 'updatedAt', { codec: columnCodecs.text }),
  column('version', { codec: columnCodecs.int }),
  column('deleted_at', 'deletedAt', { codec: columnCodecs.nullableText }),
])

export const BUDGET_CATEGORY_SELECT = selectList(BUDGET_CATEGORY_TABLE)
export const BUDGET_CARD_SELECT = selectList(BUDGET_CARD_TABLE)
export const BUDGET_GROUP_SELECT = selectList(BUDGET_GROUP_TABLE)
export const BUDGET_GROUP_MONTH_SELECT = selectList(BUDGET_GROUP_MONTH_TABLE)
export const BUDGET_MONTH_SELECT = selectList(BUDGET_MONTH_TABLE)
export const BUDGET_TRANSACTION_SELECT = selectList(BUDGET_TRANSACTION_TABLE)
export const SAVINGS_POT_SELECT = selectList(SAVINGS_POT_TABLE)
export const SAVINGS_ENTRY_SELECT = selectList(SAVINGS_ENTRY_TABLE)
