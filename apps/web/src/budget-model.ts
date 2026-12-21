import { Array, Option, Schema } from 'effect'

import {
  type BudgetCategoryKind,
  type BudgetMonthFingerprintInput,
  type Digits,
  type SavingsEntryKind,
  type WeekStart,
  budgetMonthFingerprint,
  budgetMonthKeyOfDate,
  budgetMonthKeyOfInstant,
  budgetMonthRange,
  budgetWeeksOfMonth,
  budgetWeeklyQuota,
  formatJalaliMonth,
  isBudgetMonthKey,
  localDateIn,
  localizeDigits,
} from '@tali/domain'
import type { MirrorRecord } from '@tali/sync-client'

import { JsonField } from './lib/json-field'
import {
  mirrorCreatedAt,
  mirrorId,
  mirrorMeta,
  mirrorNullableString,
  mirrorText,
} from './lib/mirror-field'

/**
 * Budget read models and pure month projections.
 *
 * The IndexedDB mirror is the only read source: categories, groups, per-month
 * snapshots, transactions, savings pots and their entries all render from the
 * same rows online and offline. Money stays a whole-toman integer here; the
 * screens localize digits only when drawing copy.
 */

export const BudgetCategoryRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(['income', 'expense']),
  color: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  version: Schema.Int,
  hasSyncError: Schema.Boolean,
})

export type BudgetCategoryRow = typeof BudgetCategoryRow.Type

export const BudgetCardRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  version: Schema.Int,
  hasSyncError: Schema.Boolean,
})

export type BudgetCardRow = typeof BudgetCardRow.Type

export const BudgetGroupRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  defaultAmount: Schema.Finite,
  categoryIds: Schema.Array(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  version: Schema.Int,
  hasSyncError: Schema.Boolean,
})

export type BudgetGroupRow = typeof BudgetGroupRow.Type

export const BudgetGroupMonthRow = Schema.Struct({
  id: Schema.String,
  groupId: Schema.String,
  monthKey: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  allocation: Schema.Finite,
  categoryIds: Schema.mutable(Schema.Array(Schema.String)),
  updatedAt: Schema.String,
  version: Schema.Int,
  hasSyncError: Schema.Boolean,
})

export type BudgetGroupMonthRow = typeof BudgetGroupMonthRow.Type

export const BudgetMonthRow = Schema.Struct({
  id: Schema.String,
  monthKey: Schema.String,
  status: Schema.Literals(['open', 'closed']),
  closedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  version: Schema.Int,
})

export type BudgetMonthRow = typeof BudgetMonthRow.Type

export const BudgetTransactionRow = Schema.Struct({
  id: Schema.String,
  amount: Schema.Finite,
  categoryId: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  date: Schema.String,
  note: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  version: Schema.Int,
  hasSyncError: Schema.Boolean,
})

export type BudgetTransactionRow = typeof BudgetTransactionRow.Type

export const SavingsPotRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  version: Schema.Int,
  hasSyncError: Schema.Boolean,
})

export type SavingsPotRow = typeof SavingsPotRow.Type

export const SavingsEntryRow = Schema.Struct({
  id: Schema.String,
  potId: Schema.String,
  amount: Schema.Finite,
  kind: Schema.Literals(['deposit', 'withdrawal']),
  date: Schema.String,
  note: Schema.NullOr(Schema.String),
  sourceMonthKey: Schema.NullOr(Schema.String),
  sourceGroupId: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  version: Schema.Int,
  hasSyncError: Schema.Boolean,
})

export type SavingsEntryRow = typeof SavingsEntryRow.Type

// ── Defensive mirror decoding ─────────────────────────────────────────────

const asFiniteNumber = Schema.decodeUnknownOption(Schema.Finite)

const asStringArray = Schema.decodeUnknownOption(
  JsonField(Schema.Array(Schema.String)),
)

const asCategoryKind = Schema.decodeUnknownOption(
  Schema.Literals(['income', 'expense']),
)

const asMonthStatus = Schema.decodeUnknownOption(
  Schema.Literals(['open', 'closed']),
)

const asSavingsEntryKind = Schema.decodeUnknownOption(
  Schema.Literals(['deposit', 'withdrawal']),
)

const readNumber = (record: MirrorRecord, key: string, fallback = 0): number =>
  Option.getOrElse(asFiniteNumber(record.data[key]), () => fallback)

const readWholeNumber = (
  record: MirrorRecord,
  key: string,
  fallback = 0,
): number => Math.trunc(readNumber(record, key, fallback))

const readStringArray = (
  record: MirrorRecord,
  key: string,
): ReadonlyArray<string> =>
  Option.getOrElse(asStringArray(record.data[key]), () => [])

const readCategoryKind = (
  record: MirrorRecord,
  key: string,
): BudgetCategoryKind =>
  Option.getOrElse(asCategoryKind(record.data[key]), () => 'expense')

const readMonthStatus = (
  record: MirrorRecord,
  key: string,
): 'open' | 'closed' =>
  Option.getOrElse(asMonthStatus(record.data[key]), () => 'open')

const readSavingsEntryKind = (
  record: MirrorRecord,
  key: string,
): SavingsEntryKind =>
  Option.getOrElse(asSavingsEntryKind(record.data[key]), () => 'deposit')

// ── Mirror projections ────────────────────────────────────────────────────

export const toBudgetCategoryRow = (record: MirrorRecord): BudgetCategoryRow =>
  BudgetCategoryRow.make({
    id: mirrorId(record),
    name: mirrorText(record, 'name'),
    kind: readCategoryKind(record, 'kind'),
    color: mirrorNullableString(record, 'color'),
    archivedAt: mirrorNullableString(record, 'archivedAt'),
    createdAt: mirrorCreatedAt(record),
    ...mirrorMeta(record),
  })

export const toBudgetCardRow = (record: MirrorRecord): BudgetCardRow =>
  BudgetCardRow.make({
    id: mirrorId(record),
    name: mirrorText(record, 'name'),
    color: mirrorNullableString(record, 'color'),
    archivedAt: mirrorNullableString(record, 'archivedAt'),
    ...mirrorMeta(record),
  })

export const toBudgetGroupRow = (record: MirrorRecord): BudgetGroupRow =>
  BudgetGroupRow.make({
    id: mirrorId(record),
    name: mirrorText(record, 'name'),
    color: mirrorNullableString(record, 'color'),
    defaultAmount: readWholeNumber(record, 'defaultAmount'),
    categoryIds: readStringArray(record, 'categoryIds'),
    archivedAt: mirrorNullableString(record, 'archivedAt'),
    ...mirrorMeta(record),
  })

export const toBudgetGroupMonthRow = (
  record: MirrorRecord,
): BudgetGroupMonthRow =>
  BudgetGroupMonthRow.make({
    id: mirrorId(record),
    groupId: mirrorText(record, 'groupId'),
    monthKey: mirrorText(record, 'monthKey'),
    name: mirrorText(record, 'name'),
    color: mirrorNullableString(record, 'color'),
    allocation: readWholeNumber(record, 'allocation'),
    categoryIds: [...readStringArray(record, 'categoryIds')],
    ...mirrorMeta(record),
  })

export const toBudgetMonthRow = (record: MirrorRecord): BudgetMonthRow =>
  BudgetMonthRow.make({
    id: mirrorId(record),
    monthKey: mirrorText(record, 'monthKey'),
    status: readMonthStatus(record, 'status'),
    closedAt: mirrorNullableString(record, 'closedAt'),
    updatedAt: record.updatedAt,
    version: record.version,
  })

export const toBudgetTransactionRow = (
  record: MirrorRecord,
): BudgetTransactionRow =>
  BudgetTransactionRow.make({
    id: mirrorId(record),
    amount: readWholeNumber(record, 'amount'),
    categoryId: mirrorText(record, 'categoryId'),
    cardId: mirrorNullableString(record, 'cardId'),
    date: mirrorText(record, 'date', record.updatedAt.slice(0, 10)),
    note: mirrorNullableString(record, 'note'),
    ...mirrorMeta(record),
  })

export const toSavingsPotRow = (record: MirrorRecord): SavingsPotRow =>
  SavingsPotRow.make({
    id: mirrorId(record),
    name: mirrorText(record, 'name'),
    color: mirrorNullableString(record, 'color'),
    archivedAt: mirrorNullableString(record, 'archivedAt'),
    ...mirrorMeta(record),
  })

export const toSavingsEntryRow = (record: MirrorRecord): SavingsEntryRow =>
  SavingsEntryRow.make({
    id: mirrorId(record),
    potId: mirrorText(record, 'potId'),
    amount: readWholeNumber(record, 'amount'),
    kind: readSavingsEntryKind(record, 'kind'),
    date: mirrorText(record, 'date', record.updatedAt.slice(0, 10)),
    note: mirrorNullableString(record, 'note'),
    sourceMonthKey: mirrorNullableString(record, 'sourceMonthKey'),
    sourceGroupId: mirrorNullableString(record, 'sourceGroupId'),
    ...mirrorMeta(record),
  })

export const budgetCategoryRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<BudgetCategoryRow> => Array.map(records, toBudgetCategoryRow)

export const budgetCardRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<BudgetCardRow> => Array.map(records, toBudgetCardRow)

export const budgetGroupRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<BudgetGroupRow> => Array.map(records, toBudgetGroupRow)

export const budgetGroupMonthRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<BudgetGroupMonthRow> =>
  Array.map(records, toBudgetGroupMonthRow)

export const budgetMonthRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<BudgetMonthRow> => Array.map(records, toBudgetMonthRow)

export const budgetTransactionRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<BudgetTransactionRow> =>
  Array.map(records, toBudgetTransactionRow)

export const savingsPotRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<SavingsPotRow> => Array.map(records, toSavingsPotRow)

export const savingsEntryRowsFromMirror = (
  records: ReadonlyArray<MirrorRecord>,
): ReadonlyArray<SavingsEntryRow> => Array.map(records, toSavingsEntryRow)

// ── Pure copy and date helpers ────────────────────────────────────────────

/** «۲۰,۰۰۰,۰۰۰ تومان» — whole toman with Latin grouping, localized digits. */
export const moneyLabel = (amount: number, digits: Digits): string =>
  `${localizeDigits(amount.toLocaleString('en-US'), digits)} تومان`

/** «فروردین ۱۴۰۴» — a Jalali month key rendered for display. */
export const budgetMonthTitle = (monthKey: string, digits: Digits): string => {
  if (!isBudgetMonthKey(monthKey)) {
    return localizeDigits(monthKey, digits)
  }

  const [yearText, monthText] = monthKey.split('-')

  return formatJalaliMonth(Number(yearText), Number(monthText), digits)
}

/** The Jalali month key now in the user's zone. */
export const currentBudgetMonthKey = (
  nowMs: number,
  timeZone: string,
): string => budgetMonthKeyOfInstant(new Date(nowMs), timeZone)

/** Today's local calendar date in the user's zone. */
export const todayLocalDate = (nowMs: number, timeZone: string): string =>
  localDateIn(new Date(nowMs).toISOString(), timeZone)

/** The month a transaction date belongs to, or `null` for an unusable date. */
export const budgetTransactionMonthKey = (
  row: Readonly<{ readonly date: string }>,
): string | null => {
  try {
    return budgetMonthKeyOfDate(row.date)
  } catch {
    return null
  }
}

// ── Month view ────────────────────────────────────────────────────────────

export interface BudgetWeekSummary {
  readonly start: string
  readonly end: string
  readonly daysInMonth: number
  readonly quota: number
  readonly spent: number
  readonly remaining: number
  readonly overBudget: boolean
}

export interface BudgetWeeklyTotal {
  readonly start: string
  readonly end: string
  readonly daysInMonth: number
  readonly quota: number
  readonly spent: number
  readonly overBudget: boolean
}

export interface BudgetGroupSummary {
  readonly groupId: string
  readonly name: string
  readonly color: string | null
  readonly allocation: number
  readonly categoryIds: string[]
  readonly spent: number
  readonly remaining: number
  readonly overBudget: boolean
  /** Live leftover deposits for this group/month, summed. */
  readonly leftoverAmount: number
  /** True when the moved amount matches what is currently left to move. */
  readonly leftoverMoved: boolean
  readonly leftoverEntryId: string | null
  readonly leftoverPotId: string | null
  readonly weeks: Array<BudgetWeekSummary>
}

export interface BudgetCategoryBreakdownItem {
  readonly categoryId: string
  readonly name: string
  readonly color: string | null
  readonly spent: number
  readonly groupId: string | null
  readonly isBudgeted: boolean
}

export interface BudgetMonthTotals {
  readonly allocated: number
  readonly spent: number
  readonly remaining: number
  readonly income: number
  readonly expense: number
  readonly net: number
}

export interface BudgetMonthView {
  readonly monthKey: string
  readonly status: 'open' | 'closed'
  readonly closedAt: string | null
  readonly range: Readonly<{
    start: string
    end: string
    daysInMonth: number
  }>
  readonly groups: Array<BudgetGroupSummary>
  readonly categoryBreakdown: Array<BudgetCategoryBreakdownItem>
  readonly weeklyTotals: Array<BudgetWeeklyTotal>
  readonly totals: BudgetMonthTotals
  readonly pendingLeftoverGroups: Array<BudgetGroupSummary>
  readonly overspentGroups: Array<BudgetGroupSummary>
  readonly hasPendingLeftovers: boolean
}

export interface BudgetMonthViewInput {
  readonly monthKey: string
  readonly weekStart: WeekStart
  readonly groups: ReadonlyArray<BudgetGroupRow>
  readonly groupMonths: ReadonlyArray<BudgetGroupMonthRow>
  readonly categories: ReadonlyArray<BudgetCategoryRow>
  readonly transactions: ReadonlyArray<BudgetTransactionRow>
  readonly savingsEntries: ReadonlyArray<SavingsEntryRow>
  readonly month: BudgetMonthRow | undefined
}

interface EffectiveBudgetGroup {
  readonly groupId: string
  readonly name: string
  readonly color: string | null
  readonly allocation: number
  readonly categoryIds: string[]
}

const sumAmounts = (
  rows: ReadonlyArray<Readonly<{ readonly amount: number }>>,
): number => rows.reduce((sum, row) => sum + row.amount, 0)

/**
 * Everything the budget month screen draws, computed from the mirror rows.
 *
 * A month's effective group set is the month's live snapshot rows, plus a
 * synthesized snapshot for every live group that has none yet (so a group
 * created before this month's snapshot still budgets). Archived groups only
 * appear when a snapshot for the month already exists.
 */
export const buildBudgetMonthView = (
  input: BudgetMonthViewInput,
): BudgetMonthView => {
  const range = budgetMonthRange(input.monthKey)
  const weekSlices = budgetWeeksOfMonth(input.monthKey, input.weekStart)
  const categoryById = new Map<string, BudgetCategoryRow>()

  for (const category of input.categories) {
    categoryById.set(category.id, category)
  }

  const snapshots = new Map<string, EffectiveBudgetGroup>()

  for (const row of input.groupMonths) {
    if (row.monthKey === input.monthKey) {
      snapshots.set(row.groupId, {
        groupId: row.groupId,
        name: row.name,
        color: row.color,
        allocation: row.allocation,
        categoryIds: [...row.categoryIds],
      })
    }
  }

  for (const group of input.groups) {
    if (group.archivedAt === null && !snapshots.has(group.id)) {
      snapshots.set(group.id, {
        groupId: group.id,
        name: group.name,
        color: group.color,
        allocation: group.defaultAmount,
        categoryIds: [...group.categoryIds],
      })
    }
  }

  const monthTransactions = input.transactions.filter(
    transaction =>
      transaction.date >= range.start && transaction.date <= range.end,
  )

  const kindOf = (categoryId: string): BudgetCategoryKind =>
    categoryById.get(categoryId)?.kind ?? 'expense'

  const expenseTransactions = monthTransactions.filter(
    transaction => kindOf(transaction.categoryId) === 'expense',
  )

  const incomeTransactions = monthTransactions.filter(
    transaction => kindOf(transaction.categoryId) === 'income',
  )

  const groups: Array<BudgetGroupSummary> = [...snapshots.values()].map(
    snapshot => {
      const categoryIds = new Set(snapshot.categoryIds)

      const groupExpenses = expenseTransactions.filter(transaction =>
        categoryIds.has(transaction.categoryId),
      )

      const spent = sumAmounts(groupExpenses)
      const remaining = snapshot.allocation - spent

      const leftovers = input.savingsEntries.filter(
        entry =>
          entry.kind === 'deposit' &&
          entry.sourceMonthKey === input.monthKey &&
          entry.sourceGroupId === snapshot.groupId,
      )

      const leftover = leftovers[0]

      const leftoverAmount = sumAmounts(leftovers)

      const expectedLeftover = Math.max(remaining, 0)

      const weeks = weekSlices.map(slice => {
        const weekSpent = sumAmounts(
          groupExpenses.filter(
            transaction =>
              transaction.date >= slice.start && transaction.date <= slice.end,
          ),
        )

        const quota = budgetWeeklyQuota(
          snapshot.allocation,
          slice.daysInMonth,
          range.daysInMonth,
        )

        return {
          start: slice.start,
          end: slice.end,
          daysInMonth: slice.daysInMonth,
          quota,
          spent: weekSpent,
          remaining: quota - weekSpent,
          overBudget: weekSpent > quota,
        }
      })

      return {
        groupId: snapshot.groupId,
        name: snapshot.name,
        color: snapshot.color,
        allocation: snapshot.allocation,
        categoryIds: snapshot.categoryIds,
        spent,
        remaining,
        overBudget: spent > snapshot.allocation,
        leftoverAmount,
        leftoverMoved:
          expectedLeftover > 0 && leftoverAmount === expectedLeftover,
        leftoverEntryId: leftover?.id ?? null,
        leftoverPotId: leftover?.potId ?? null,
        weeks,
      }
    },
  )

  const groupIdByCategory = new Map<string, string>()

  for (const snapshot of snapshots.values()) {
    for (const categoryId of snapshot.categoryIds) {
      if (!groupIdByCategory.has(categoryId)) {
        groupIdByCategory.set(categoryId, snapshot.groupId)
      }
    }
  }

  const categoryBreakdown = input.categories
    .filter(category => category.kind === 'expense')
    .map(category => {
      const spent = sumAmounts(
        expenseTransactions.filter(
          transaction => transaction.categoryId === category.id,
        ),
      )

      const groupId = groupIdByCategory.get(category.id) ?? null

      return {
        categoryId: category.id,
        name: category.name,
        color: category.color,
        spent,
        groupId,
        isBudgeted: groupId !== null,
      }
    })
    .filter(item => item.spent > 0)
    .sort(
      (left, right) =>
        right.spent - left.spent ||
        left.categoryId.localeCompare(right.categoryId),
    )

  const allocations = [...snapshots.values()].map(
    snapshot => snapshot.allocation,
  )

  const weeklyTotals = weekSlices.map(slice => {
    const quota = allocations.reduce(
      (sum, allocation) =>
        sum +
        budgetWeeklyQuota(allocation, slice.daysInMonth, range.daysInMonth),
      0,
    )

    const spent = sumAmounts(
      expenseTransactions.filter(
        transaction =>
          transaction.date >= slice.start && transaction.date <= slice.end,
      ),
    )

    return {
      start: slice.start,
      end: slice.end,
      daysInMonth: slice.daysInMonth,
      quota,
      spent,
      overBudget: spent > quota,
    }
  })

  const allocated = allocations.reduce((sum, allocation) => sum + allocation, 0)
  const expense = sumAmounts(expenseTransactions)
  const income = sumAmounts(incomeTransactions)
  const status = input.month?.status ?? 'open'

  const pendingLeftoverGroups =
    status === 'open'
      ? groups.filter(
          group =>
            !group.leftoverMoved &&
            (group.remaining > 0 || group.leftoverAmount > 0),
        )
      : []

  const overspentGroups = groups.filter(group => group.overBudget)

  return {
    monthKey: input.monthKey,
    status,
    closedAt: input.month?.closedAt ?? null,
    range: {
      start: range.start,
      end: range.end,
      daysInMonth: range.daysInMonth,
    },
    groups,
    categoryBreakdown,
    weeklyTotals,
    totals: {
      allocated,
      spent: expense,
      remaining: allocated - expense,
      income,
      expense,
      net: income - expense,
    },
    pendingLeftoverGroups,
    overspentGroups,
    hasPendingLeftovers: pendingLeftoverGroups.length > 0,
  }
}

/** One group's summary from a computed month view. */
export const budgetGroupById = (
  view: BudgetMonthView,
  groupId: string,
): BudgetGroupSummary | undefined =>
  view.groups.find(group => group.groupId === groupId)

/** Deposit total minus withdrawal total for one pot's live entries. */
export const savingsPotBalance = (
  potId: string,
  entries: ReadonlyArray<SavingsEntryRow>,
): number =>
  entries.reduce((balance, entry) => {
    if (entry.potId !== potId) {
      return balance
    }

    return entry.kind === 'deposit'
      ? balance + entry.amount
      : balance - entry.amount
  }, 0)

// ── Settlement fingerprint ────────────────────────────────────────────────

export interface BudgetMonthFingerprintSource {
  readonly monthKey: string
  readonly groups: ReadonlyArray<BudgetGroupRow>
  readonly groupMonths: ReadonlyArray<BudgetGroupMonthRow>
  readonly categories: ReadonlyArray<BudgetCategoryRow>
  readonly transactions: ReadonlyArray<BudgetTransactionRow>
  readonly savingsEntries: ReadonlyArray<SavingsEntryRow>
  readonly month: BudgetMonthRow | undefined
}

/**
 * The optimistic-concurrency fingerprint for a month's settlement actions,
 * computed from the same live mirror rows the server recomputes over.
 */
export const budgetMonthFingerprintOf = (
  input: BudgetMonthFingerprintSource,
): string => {
  const range = budgetMonthRange(input.monthKey)

  const fingerprintInput: BudgetMonthFingerprintInput = {
    monthKey: input.monthKey,
    status: input.month?.status ?? null,
    transactions: input.transactions
      .filter(
        transaction =>
          transaction.date >= range.start && transaction.date <= range.end,
      )
      .map(transaction => ({
        id: transaction.id,
        amount: transaction.amount,
        categoryId: transaction.categoryId,
        cardId: transaction.cardId,
        date: transaction.date,
        note: transaction.note,
      })),
    groupMonths: input.groupMonths
      .filter(row => row.monthKey === input.monthKey)
      .map(row => ({
        id: row.id,
        groupId: row.groupId,
        monthKey: row.monthKey,
        name: row.name,
        color: row.color,
        allocation: row.allocation,
        categoryIds: [...row.categoryIds],
      })),
    groups: input.groups.map(row => ({
      id: row.id,
      name: row.name,
      defaultAmount: row.defaultAmount,
      categoryIds: [...row.categoryIds],
      archivedAt: row.archivedAt,
    })),
    categories: input.categories.map(row => ({
      id: row.id,
      kind: row.kind,
    })),
    savingsEntries: input.savingsEntries
      .filter(row => row.sourceMonthKey === input.monthKey)
      .map(row => ({
        id: row.id,
        potId: row.potId,
        amount: row.amount,
        kind: row.kind,
        date: row.date,
        sourceMonthKey: row.sourceMonthKey,
        sourceGroupId: row.sourceGroupId,
      })),
  }

  return budgetMonthFingerprint(fingerprintInput)
}
