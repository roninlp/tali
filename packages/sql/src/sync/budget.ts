import { Effect } from 'effect'
import { type SqlClient } from 'effect/sql'
import {
  BudgetCategory,
  BudgetCard,
  BudgetGroup,
  BudgetGroupMonth,
  BudgetMonth,
  BudgetTransaction,
  SavingsEntry,
  SavingsPot,
  validateBudgetCategory,
  validateBudgetCard,
  validateBudgetGroup,
  validateBudgetGroupMonth,
  validateBudgetMonth,
  validateBudgetTransaction,
  validateSavingsEntry,
  validateSavingsPot,
} from '@tali/domain'
import {
  BUDGET_CARD_TABLE,
  BUDGET_CATEGORY_TABLE,
  BUDGET_GROUP_MONTH_TABLE,
  BUDGET_GROUP_TABLE,
  BUDGET_MONTH_TABLE,
  BUDGET_TRANSACTION_TABLE,
  SAVINGS_ENTRY_TABLE,
  SAVINGS_POT_TABLE,
} from '../budget-repo.js'
import { budgetEntryGuard } from '../budget-guard.js'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import {
  type SyncFieldGuard,
  type SyncEntityDefinition,
  encodeText,
  encodeInt,
  asText,
  storedVisibility,
  createdVisibility,
  asStringArray,
  isString,
  isNullableString,
  isStringArray,
  isOneOf,
  isLocalDate,
  syncValues,
  withSchema,
} from './shared.js'

// ── Budgeting ──────────────────────────────────────────────────────────────

const isPositiveInt: SyncFieldGuard = value =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
const isNonNegativeInt: SyncFieldGuard = value =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

const budgetCategoryCodec = withSchema<BudgetCategory>(BudgetCategory, row => ({
  id: String(row.id),
  type: 'budgetCategory',
  name: encodeText(row.name),
  kind: encodeText(row.kind),
  color: asText(row.color),
  archivedAt: asText(row.archivedAt),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('budgetCategory', row.visibility),
  createdAt: encodeText(row.createdAt),
}))

export const budgetCategoryDefinition = (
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
  guard: budgetEntryGuard,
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

export const budgetCardDefinition = (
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

export const budgetGroupDefinition = (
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
  guard: budgetEntryGuard,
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

export const budgetGroupMonthDefinition = (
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
  guard: budgetEntryGuard,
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

export const budgetMonthDefinition = (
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

export const budgetTransactionDefinition = (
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
  guard: budgetEntryGuard,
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

export const savingsPotDefinition = (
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

export const savingsEntryDefinition = (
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
  guard: budgetEntryGuard,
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
