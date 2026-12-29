import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import {
  budgetMonthKeyOfDate,
  localDateInOption,
  type SyncEntityType,
} from '@tali/domain'
import type {
  SyncEntityState,
  SyncGuardInput,
  SyncGuardRejection,
} from './sync-registry.js'

export const isBudgetEntity = (type: SyncEntityType) =>
  type.startsWith('budget') || type === 'savingsEntry' || type === 'savingsPot'

const monthOf = (date: unknown) => {
  if (typeof date !== 'string') return undefined
  try {
    return budgetMonthKeyOfDate(date)
  } catch {
    // Invalid dates go through the ordinary per-entry schema validation.
    return undefined
  }
}

interface BudgetPushEntry {
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly patch: Record<string, unknown>
  readonly current: SyncEntityState | undefined
  readonly clientUpdatedAt: string
}

const readIds = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
)
type CategoriesByGroup = Map<string, ReadonlyArray<string>>

const contribution = (data: Record<string, unknown>) => {
  const amount = typeof data.amount === 'number' ? data.amount : 0
  return data.kind === 'withdrawal' ? -amount : amount
}

export const makeBudgetGuard = (sql: SqlClient.SqlClient) => {
  const read = Effect.fnUntraced(function* (householdId: string) {
    const rows = yield* sql<{ readonly revision: number }>`
      SELECT revision FROM budget_revisions WHERE household_id = ${householdId}
    `
    return rows[0]?.revision ?? 0
  })

  // Always the first statement of a budget batch. A stale snapshot writes
  // an invalid value, so D1 must abort before any row, feed or ledger writes.
  const advance = (householdId: string, expected: number) => sql`
    INSERT INTO budget_revisions (household_id, revision)
    VALUES (${householdId}, CASE WHEN COALESCE((
      SELECT revision FROM budget_revisions WHERE household_id = ${householdId}
    ), 0) = ${expected} THEN ${expected + 1} ELSE 0 END)
    ON CONFLICT(household_id) DO UPDATE SET revision = excluded.revision
  `

  // Settlement entries are inseparable. A silent ON CONFLICT DO NOTHING
  // (e.g. a snapshot id already held by a tombstone) must also roll back.
  const assertWritten = (householdId: string) => sql`
    INSERT INTO budget_revisions (household_id, revision)
    SELECT ${householdId}, 0 WHERE changes() <> 1
  `

  const potBalances = Effect.fnUntraced(function* (
    householdId: string,
    pots: ReadonlySet<string>,
  ) {
    const balances = new Map<string, number>()
    if (pots.size > 0) {
      const rows = yield* sql<{
        readonly potId: string
        readonly balance: number
      }>`
        SELECT pot_id, SUM(CASE WHEN kind = 'deposit' THEN amount ELSE -amount END) AS balance
        FROM savings_entries WHERE household_id = ${householdId} AND deleted_at IS NULL
          AND pot_id IN (SELECT value FROM json_each(${JSON.stringify([...pots])}))
        GROUP BY pot_id
      `
      for (const row of rows) balances.set(row.potId, row.balance)
    }

    return balances
  })

  const preload = Effect.fnUntraced(function* (
    householdId: string,
    entries: ReadonlyArray<BudgetPushEntry>,
  ) {
    const months = new Set<string>()
    const snapshotMonths = new Set<string>()
    const pots = new Set<string>()
    const changedCategories = new Set<string>()
    const groups: CategoriesByGroup = new Map()
    const snapshots = new Map<string, CategoriesByGroup>()
    const kinds = new Map<string, string>()
    const closed = new Set<string>()
    const referenced = new Set<string>()
    let loadGroups = false

    for (const {
      entityType,
      entityId,
      current,
      patch,
      clientUpdatedAt,
    } of entries) {
      if (entityType === 'budgetCategory') changedCategories.add(entityId)
      if (entityType === 'budgetGroup') loadGroups = true
      for (const data of [current?.data, patch]) {
        if (data === undefined) continue
        if (entityType === 'budgetTransaction') {
          const key = monthOf(data.date)
          if (key !== undefined) months.add(key)
        }
        if (
          entityType === 'budgetGroupMonth' &&
          typeof data.monthKey === 'string'
        ) {
          months.add(data.monthKey)
          snapshotMonths.add(data.monthKey)
        }
        if (entityType === 'savingsEntry' && typeof data.potId === 'string')
          pots.add(data.potId)
      }
      if (entityType === 'budgetTransaction' && current === undefined) {
        const key = monthOf(clientUpdatedAt.slice(0, 10))
        if (key !== undefined) months.add(key)
      }
    }

    if (months.size > 0) {
      const rows = yield* sql<{ readonly monthKey: string }>`
        SELECT month_key FROM budget_months
        WHERE household_id = ${householdId} AND deleted_at IS NULL AND status = 'closed'
          AND month_key IN (SELECT value FROM json_each(${JSON.stringify([...months])}))
      `
      for (const row of rows) closed.add(row.monthKey)
    }
    if (changedCategories.size > 0) {
      const rows = yield* sql<{ readonly categoryId: string }>`
        SELECT DISTINCT category_id FROM budget_transactions
        WHERE household_id = ${householdId} AND deleted_at IS NULL
          AND category_id IN (SELECT value FROM json_each(${JSON.stringify([...changedCategories])}))
      `
      for (const row of rows) referenced.add(row.categoryId)
    }
    if (loadGroups || snapshotMonths.size > 0) {
      const rows = yield* sql<{ readonly id: string; readonly kind: string }>`
        SELECT id, kind FROM budget_categories
        WHERE household_id = ${householdId} AND deleted_at IS NULL
      `
      for (const row of rows) kinds.set(row.id, row.kind)
    }
    if (loadGroups) {
      const rows = yield* sql<{
        readonly id: string
        readonly categoryIds: string
      }>`
        SELECT id, category_ids FROM budget_groups
        WHERE household_id = ${householdId} AND deleted_at IS NULL
      `
      for (const row of rows) groups.set(row.id, readIds(row.categoryIds))
    }
    if (snapshotMonths.size > 0) {
      const rows = yield* sql<{
        readonly id: string
        readonly categoryIds: string
        readonly monthKey: string
      }>`
        SELECT id, category_ids, month_key FROM budget_group_months
        WHERE household_id = ${householdId} AND deleted_at IS NULL
          AND month_key IN (SELECT value FROM json_each(${JSON.stringify([...snapshotMonths])}))
      `
      for (const key of snapshotMonths) snapshots.set(key, new Map())
      for (const row of rows)
        snapshots.get(row.monthKey)?.set(row.id, readIds(row.categoryIds))
    }
    const balances = yield* potBalances(householdId, pots)

    // Only validated writes enter this working set. A later entry sees the
    // actual merged row, never a raw or rejected patch from earlier in the push.
    const remember = (row: SyncEntityState, previous?: SyncEntityState) => {
      const { entityType, entityId, data, deletedAt } = row
      if (
        entityType === 'budgetTransaction' &&
        deletedAt === null &&
        typeof data.categoryId === 'string'
      ) {
        referenced.add(data.categoryId)
      }
      if (entityType === 'budgetCategory') {
        if (deletedAt !== null) kinds.delete(entityId)
        else if (typeof data.kind === 'string') kinds.set(entityId, data.kind)
      }
      if (entityType === 'budgetGroup' || entityType === 'budgetGroupMonth') {
        if (typeof previous?.data.monthKey === 'string')
          snapshots.get(previous.data.monthKey)?.delete(entityId)
        const target =
          typeof data.monthKey === 'string'
            ? snapshots.get(data.monthKey)
            : groups
        if (deletedAt !== null) target?.delete(entityId)
        else if (Array.isArray(data.categoryIds))
          target?.set(entityId, data.categoryIds)
      }
      if (entityType === 'savingsEntry') {
        const adjust = (entry: SyncEntityState, sign: number) => {
          const id = entry.data.potId
          if (entry.deletedAt === null && typeof id === 'string') {
            balances.set(
              id,
              (balances.get(id) ?? 0) + sign * contribution(entry.data),
            )
          }
        }
        if (previous !== undefined) adjust(previous, -1)
        adjust(row, 1)
      }
    }
    return { closed, kinds, groups, snapshots, balances, referenced, remember }
  })
  return { read, advance, assertWritten, preload, potBalances }
}

export type BudgetGuardState = Effect.Success<
  ReturnType<ReturnType<typeof makeBudgetGuard>['preload']>
>

const checkGroup = (
  input: SyncGuardInput,
  data: Record<string, unknown>,
): SyncGuardRejection | undefined => {
  const ids = data.categoryIds
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string'))
    return undefined
  if (new Set(ids).size !== ids.length) {
    return {
      code: 'InvalidPatch',
      message: 'A category may appear only once in a group',
    }
  }
  if (ids.some(id => input.budget.kinds.get(id) !== 'expense')) {
    return {
      code: 'BudgetCategoryInvalid',
      message: 'Budget groups require existing expense categories',
    }
  }
  const groups =
    typeof data.monthKey === 'string'
      ? input.budget.snapshots.get(data.monthKey)
      : input.budget.groups
  for (const [id, other] of groups ?? []) {
    if (
      id !== input.entityId &&
      ids.some(category => other.includes(category))
    ) {
      return {
        code: 'BudgetCategoryInMultipleGroups',
        message: 'A category can belong to only one budget group',
      }
    }
  }
  return undefined
}

const checkEntry = (input: SyncGuardInput): SyncGuardRejection | undefined => {
  const { current, patch, entityType, budget } = input
  const prior = current?.data
  const data = { ...prior, ...patch }
  const deleting = input.op === 'delete'
  if (entityType === 'budgetCategory') {
    if (
      budget.referenced.has(input.entityId) &&
      (deleting || (prior !== undefined && prior.kind !== data.kind))
    ) {
      return {
        code: 'BudgetCategoryKindLocked',
        message:
          'Archive a referenced category to preserve transaction history',
      }
    }
    return undefined
  }
  if (entityType === 'savingsEntry' && prior?.sourceMonthKey != null) {
    return {
      code: 'BudgetSettlementEntryReadOnly',
      message: 'A leftover move is changed by reopening its month',
    }
  }
  if (entityType === 'budgetTransaction' || entityType === 'savingsEntry') {
    const date = data.date || input.clientUpdatedAt.slice(0, 10)
    if (
      !deleting &&
      typeof date === 'string' &&
      date >
        (localDateInOption(input.now, input.timeZone) ?? input.now.slice(0, 10))
    ) {
      return {
        code: 'BudgetFutureDate',
        message: 'A budget entry cannot be dated in the future',
      }
    }
    data.date = date
  }
  if (entityType === 'budgetTransaction' || entityType === 'budgetGroupMonth') {
    for (const row of deleting ? [prior] : [prior, data]) {
      const key =
        entityType === 'budgetTransaction' ? monthOf(row?.date) : row?.monthKey
      if (typeof key === 'string' && budget.closed.has(key)) {
        return { code: 'BudgetMonthClosed', message: `Month ${key} is closed` }
      }
    }
  }
  if (
    !deleting &&
    (entityType === 'budgetGroup' || entityType === 'budgetGroupMonth')
  ) {
    return checkGroup(input, data)
  }
  if (entityType === 'savingsEntry') {
    const old = current?.deletedAt === null ? prior : undefined
    for (const pot of new Set([old?.potId, data.potId])) {
      if (typeof pot !== 'string') continue
      let balance = budget.balances.get(pot) ?? 0
      if (old?.potId === pot) balance -= contribution(old)
      if (!deleting && data.potId === pot) balance += contribution(data)
      if (balance < 0) {
        return {
          code: 'SavingsPotInsufficient',
          message: 'The savings pot balance would become negative',
        }
      }
    }
  }
  return undefined
}

export const budgetEntryGuard = (input: SyncGuardInput) =>
  Effect.succeed(checkEntry(input))
