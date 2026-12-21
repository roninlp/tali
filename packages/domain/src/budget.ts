import { Schema } from 'effect'
import { Model } from 'effect/schema'

import { Visibility } from './common.js'
import {
  addJalaliMonths,
  daysInJalaliMonth,
  jalaliDate,
  startOfJalaliWeek,
  toIsoDate,
  toJalaliDate,
  toJalaliDateInZone,
  toJalaliFields,
} from './jalali.js'
import {
  commonItemFields,
  isRealLocalDate,
  LocalDate,
  TimestampUtc,
  type ValidationIssue,
  uuid7Id,
} from './planning/common.js'
import { Temporal } from 'temporal-polyfill/full'

/**
 * Household budgeting aggregates.
 *
 * Money is stored as whole **toman** integers. A budget period is a Jalali
 * month key (`YYYY-MM`), while weeks are derived presentation slices clipped
 * to the month and following the user's Week Start preference.
 */

export const BudgetCategoryId = uuid7Id('BudgetCategoryId')
export type BudgetCategoryId = Schema.Schema.Type<typeof BudgetCategoryId>

export const BudgetCardId = uuid7Id('BudgetCardId')
export type BudgetCardId = Schema.Schema.Type<typeof BudgetCardId>

export const BudgetGroupId = uuid7Id('BudgetGroupId')
export type BudgetGroupId = Schema.Schema.Type<typeof BudgetGroupId>

export const BudgetMonthId = uuid7Id('BudgetMonthId')
export type BudgetMonthId = Schema.Schema.Type<typeof BudgetMonthId>

/** Deterministic `${monthKey}:${groupId}` id — safe across devices offline. */
export const BudgetGroupMonthId = Schema.String.pipe(
  Schema.brand('BudgetGroupMonthId'),
)
export type BudgetGroupMonthId = Schema.Schema.Type<typeof BudgetGroupMonthId>

export const BudgetTransactionId = uuid7Id('BudgetTransactionId')
export type BudgetTransactionId = Schema.Schema.Type<typeof BudgetTransactionId>

export const SavingsPotId = uuid7Id('SavingsPotId')
export type SavingsPotId = Schema.Schema.Type<typeof SavingsPotId>

export const SavingsEntryId = uuid7Id('SavingsEntryId')
export type SavingsEntryId = Schema.Schema.Type<typeof SavingsEntryId>

export const BudgetCategoryKind = Schema.Literals(['income', 'expense'])
export type BudgetCategoryKind = Schema.Schema.Type<typeof BudgetCategoryKind>

/** `YYYY-MM` Jalali month key. */
export const BudgetMonthKey = Schema.String.check(
  Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])$/),
)
export type BudgetMonthKey = Schema.Schema.Type<typeof BudgetMonthKey>

export const BudgetMonthStatus = Schema.Literals(['open', 'closed'])
export type BudgetMonthStatus = Schema.Schema.Type<typeof BudgetMonthStatus>

export const SavingsEntryKind = Schema.Literals(['deposit', 'withdrawal'])
export type SavingsEntryKind = Schema.Schema.Type<typeof SavingsEntryKind>

export const NonNegativeToman = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
)
export type NonNegativeToman = Schema.Schema.Type<typeof NonNegativeToman>

export const PositiveToman = Schema.Int.check(Schema.isGreaterThan(0))
export type PositiveToman = Schema.Schema.Type<typeof PositiveToman>

// ── Aggregates ────────────────────────────────────────────────────────────

export class BudgetCategory extends Model.Class<BudgetCategory>(
  'BudgetCategory',
)({
  ...commonItemFields('budgetCategory', BudgetCategoryId),
  visibility: Visibility,
  name: Schema.String,
  kind: BudgetCategoryKind,
  archivedAt: Schema.NullOr(TimestampUtc),
}) {}

export class BudgetCard extends Model.Class<BudgetCard>('BudgetCard')({
  ...commonItemFields('budgetCard', BudgetCardId),
  visibility: Visibility,
  name: Schema.String,
  archivedAt: Schema.NullOr(TimestampUtc),
}) {}

export class BudgetGroup extends Model.Class<BudgetGroup>('BudgetGroup')({
  ...commonItemFields('budgetGroup', BudgetGroupId),
  visibility: Visibility,
  name: Schema.String,
  defaultAmount: NonNegativeToman,
  categoryIds: Schema.Array(BudgetCategoryId),
  archivedAt: Schema.NullOr(TimestampUtc),
}) {}

/**
 * One group's frozen-budget snapshot for one Jalali month.
 *
 * `id` is deterministic (`${monthKey}:${groupId}`) so two devices opening the
 * same month offline converge on one row instead of creating duplicates.
 */
export class BudgetGroupMonth extends Model.Class<BudgetGroupMonth>(
  'BudgetGroupMonth',
)({
  id: BudgetGroupMonthId,
  type: Schema.Literal('budgetGroupMonth'),
  ownerId: Schema.String,
  householdId: Schema.String,
  visibility: Visibility,
  color: Schema.NullOr(Schema.String),
  createdAt: TimestampUtc,
  updatedAt: TimestampUtc,
  version: Schema.Int,
  deletedAt: Schema.NullOr(TimestampUtc),
  groupId: BudgetGroupId,
  monthKey: BudgetMonthKey,
  name: Schema.String,
  allocation: NonNegativeToman,
  categoryIds: Schema.Array(BudgetCategoryId),
}) {}

export class BudgetMonth extends Model.Class<BudgetMonth>('BudgetMonth')({
  ...commonItemFields('budgetMonth', BudgetMonthId),
  visibility: Visibility,
  monthKey: BudgetMonthKey,
  status: BudgetMonthStatus,
  closedAt: Schema.NullOr(TimestampUtc),
}) {}

export class BudgetTransaction extends Model.Class<BudgetTransaction>(
  'BudgetTransaction',
)({
  ...commonItemFields('budgetTransaction', BudgetTransactionId),
  visibility: Visibility,
  amount: PositiveToman,
  categoryId: BudgetCategoryId,
  cardId: Schema.NullOr(BudgetCardId),
  date: LocalDate,
  note: Schema.NullOr(Schema.String),
}) {}

export class SavingsPot extends Model.Class<SavingsPot>('SavingsPot')({
  ...commonItemFields('savingsPot', SavingsPotId),
  visibility: Visibility,
  name: Schema.String,
  archivedAt: Schema.NullOr(TimestampUtc),
}) {}

export class SavingsEntry extends Model.Class<SavingsEntry>('SavingsEntry')({
  ...commonItemFields('savingsEntry', SavingsEntryId),
  visibility: Visibility,
  potId: SavingsPotId,
  amount: PositiveToman,
  kind: SavingsEntryKind,
  date: LocalDate,
  note: Schema.NullOr(Schema.String),
  /** Set only on leftover moves created by the settlement service. */
  sourceMonthKey: Schema.NullOr(BudgetMonthKey),
  sourceGroupId: Schema.NullOr(BudgetGroupId),
}) {}

// ── Pure date / month helpers ─────────────────────────────────────────────

const parseMonthKey = (monthKey: string): { year: number; month: number } => {
  const [yearText, monthText] = monthKey.split('-')
  const year = Number(yearText)
  const month = Number(monthText)
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12
  ) {
    throw new Error(`invalid budget month key: ${monthKey}`)
  }
  return { year, month }
}

/** Jalali month key of a local calendar date. */
export const budgetMonthKeyOfDate = (date: string): BudgetMonthKey => {
  const fields = toJalaliFields(toJalaliDate(date))
  return `${String(fields.year).padStart(4, '0')}-${String(fields.month).padStart(2, '0')}` as BudgetMonthKey
}

/** Jalali month key of an instant in an IANA zone. */
export const budgetMonthKeyOfInstant = (
  instant: string | number | Date,
  timeZone: string,
): BudgetMonthKey => {
  const date = instant instanceof Date ? instant : new Date(instant)
  const fields = toJalaliFields(toJalaliDateInZone(date, timeZone))
  return `${String(fields.year).padStart(4, '0')}-${String(fields.month).padStart(2, '0')}` as BudgetMonthKey
}

export const budgetMonthRange = (
  monthKey: BudgetMonthKey,
): Readonly<{
  start: LocalDate
  end: LocalDate
  daysInMonth: number
}> => {
  const { year, month } = parseMonthKey(monthKey)
  const days = daysInJalaliMonth(year, month)
  return {
    start: toIsoDate(jalaliDate(year, month, 1)) as LocalDate,
    end: toIsoDate(jalaliDate(year, month, days)) as LocalDate,
    daysInMonth: days,
  }
}

export const shiftBudgetMonthKey = (
  monthKey: BudgetMonthKey,
  delta: number,
): BudgetMonthKey => {
  const { year, month } = parseMonthKey(monthKey)
  const shifted = toJalaliFields(
    addJalaliMonths(jalaliDate(year, month, 1), delta),
  )
  return `${String(shifted.year).padStart(4, '0')}-${String(shifted.month).padStart(2, '0')}` as BudgetMonthKey
}

export const isBudgetMonthKey = (value: string): value is BudgetMonthKey => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return false
  const { year, month } = parseMonthKey(value)
  return year >= 1 && month >= 1 && month <= 12
}

/** A calendar week clipped to the Jalali month. */
export interface BudgetWeekSlice {
  /** First date of the week that falls in the month. */
  readonly start: LocalDate
  /** Last date of the week that falls in the month. */
  readonly end: LocalDate
  /** Days of this week inside the month. */
  readonly daysInMonth: number
  /** Fraction of the monthly allocation this week represents. */
  readonly share: number
}

export const budgetWeeksOfMonth = (
  monthKey: BudgetMonthKey,
  weekStart: 'saturday' | 'sunday' | 'monday' = 'saturday',
): ReadonlyArray<BudgetWeekSlice> => {
  const { year, month } = parseMonthKey(monthKey)
  const monthDays = daysInJalaliMonth(year, month)
  const first = jalaliDate(year, month, 1)
  const last = jalaliDate(year, month, monthDays)
  const slices: Array<BudgetWeekSlice> = []
  let cursor = startOfJalaliWeek(first, weekStart)

  while (Temporal.PlainDate.compare(cursor, last) <= 0) {
    const weekEnd = cursor.add({ days: 6 })
    const startDate =
      Temporal.PlainDate.compare(cursor, first) < 0 ? first : cursor
    const endDate =
      Temporal.PlainDate.compare(weekEnd, last) > 0 ? last : weekEnd
    const days = endDate.since(startDate).days + 1
    slices.push({
      start: toIsoDate(startDate) as LocalDate,
      end: toIsoDate(endDate) as LocalDate,
      daysInMonth: days,
      share: days / monthDays,
    })
    cursor = cursor.add({ days: 7 })
  }

  return slices
}

/** Whole-toman day-prorated weekly quota for one budget group. */
export const budgetWeeklyQuota = (
  allocation: number,
  weekDays: number,
  monthDays: number,
): number =>
  monthDays <= 0 ? 0 : Math.round((allocation * weekDays) / monthDays)

export const budgetGroupMonthIdOf = (
  monthKey: BudgetMonthKey,
  groupId: string,
): BudgetGroupMonthId => `${monthKey}:${groupId}` as BudgetGroupMonthId

// ── Optimistic-concurrency fingerprint ────────────────────────────────────

export interface BudgetFingerprintTransaction {
  readonly id: string
  readonly amount: number
  readonly categoryId: string
  readonly cardId: string | null
  readonly date: string
  readonly note: string | null
}

export interface BudgetFingerprintGroupMonth {
  readonly id: string
  readonly groupId: string
  readonly monthKey: string
  readonly name: string
  readonly color: string | null
  readonly allocation: number
  readonly categoryIds: ReadonlyArray<string>
}

export interface BudgetFingerprintGroup {
  readonly id: string
  readonly name: string
  readonly defaultAmount: number
  readonly categoryIds: ReadonlyArray<string>
  readonly archivedAt: string | null
}

export interface BudgetFingerprintCategory {
  readonly id: string
  readonly kind: string
}

export interface BudgetFingerprintSavingsEntry {
  readonly id: string
  readonly potId: string
  readonly amount: number
  readonly kind: string
  readonly date: string
  readonly sourceMonthKey: string | null
  readonly sourceGroupId: string | null
}

export interface BudgetMonthFingerprintInput {
  readonly monthKey: string
  readonly status: string | null
  readonly transactions: ReadonlyArray<BudgetFingerprintTransaction>
  readonly groupMonths: ReadonlyArray<BudgetFingerprintGroupMonth>
  readonly groups: ReadonlyArray<BudgetFingerprintGroup>
  readonly categories: ReadonlyArray<BudgetFingerprintCategory>
  readonly savingsEntries: ReadonlyArray<BudgetFingerprintSavingsEntry>
}

const byId = <A extends { readonly id: string }>(
  rows: ReadonlyArray<A>,
): ReadonlyArray<A> => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))

const hashText = (text: string): string => {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 0x01000193)
    h2 = Math.imul(h2 ^ code, 0x85ebca6b)
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0')
  )
}

/**
 * Stable short hash of every input that decides what a month's settlement
 * actions see. The client sends it; the server recomputes it and rejects a
 * stale action.
 */
export const budgetMonthFingerprint = (
  input: BudgetMonthFingerprintInput,
): string =>
  hashText(
    JSON.stringify({
      monthKey: input.monthKey,
      status: input.status ?? null,
      transactions: byId(input.transactions).map(row => ({
        id: row.id,
        amount: row.amount,
        categoryId: row.categoryId,
        cardId: row.cardId ?? null,
        date: row.date,
        note: row.note ?? null,
      })),
      groupMonths: byId(input.groupMonths).map(row => ({
        id: row.id,
        groupId: row.groupId,
        monthKey: row.monthKey,
        name: row.name,
        color: row.color ?? null,
        allocation: row.allocation,
        categoryIds: [...row.categoryIds].sort(),
      })),
      groups: byId(input.groups).map(row => ({
        id: row.id,
        name: row.name,
        defaultAmount: row.defaultAmount,
        categoryIds: [...row.categoryIds].sort(),
        archivedAt: row.archivedAt ?? null,
      })),
      categories: byId(input.categories).map(row => ({
        id: row.id,
        kind: row.kind,
      })),
      savingsEntries: byId(input.savingsEntries).map(row => ({
        id: row.id,
        potId: row.potId,
        amount: row.amount,
        kind: row.kind,
        date: row.date,
        sourceMonthKey: row.sourceMonthKey ?? null,
        sourceGroupId: row.sourceGroupId ?? null,
      })),
    }),
  )

// ── Invariants (shared by sync push and services) ─────────────────────────

const isNonEmpty = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().length > 0

export const validateBudgetCategory = (data: {
  readonly name?: unknown
  readonly kind?: unknown
}): ValidationIssue | undefined => {
  if (!isNonEmpty(data.name))
    return { field: 'name', message: 'a category needs a name' }
  if (data.kind !== 'income' && data.kind !== 'expense')
    return { field: 'kind', message: 'a category is income or expense' }
  return undefined
}

export const validateBudgetCard = (data: {
  readonly name?: unknown
}): ValidationIssue | undefined =>
  isNonEmpty(data.name)
    ? undefined
    : { field: 'name', message: 'a card needs a name' }

export const validateBudgetGroup = (data: {
  readonly name?: unknown
  readonly defaultAmount?: unknown
  readonly categoryIds?: unknown
}): ValidationIssue | undefined => {
  if (!isNonEmpty(data.name))
    return { field: 'name', message: 'a budget group needs a name' }
  if (
    typeof data.defaultAmount !== 'number' ||
    !Number.isInteger(data.defaultAmount) ||
    data.defaultAmount < 0
  )
    return {
      field: 'defaultAmount',
      message: 'the default amount must be a non-negative integer',
    }
  if (
    !Array.isArray(data.categoryIds) ||
    data.categoryIds.some(entry => typeof entry !== 'string')
  )
    return {
      field: 'categoryIds',
      message: 'categoryIds must be an array of category ids',
    }
  if (new Set(data.categoryIds).size !== data.categoryIds.length)
    return {
      field: 'categoryIds',
      message: 'a category may appear only once in a group',
    }
  return undefined
}

export const validateBudgetGroupMonth = (data: {
  readonly monthKey?: unknown
  readonly groupId?: unknown
  readonly allocation?: unknown
  readonly categoryIds?: unknown
}): ValidationIssue | undefined => {
  if (typeof data.monthKey !== 'string' || !isBudgetMonthKey(data.monthKey))
    return { field: 'monthKey', message: 'the month key is not a Jalali month' }
  if (!isNonEmpty(data.groupId))
    return { field: 'groupId', message: 'the snapshot needs a group id' }
  if (
    typeof data.allocation !== 'number' ||
    !Number.isInteger(data.allocation) ||
    data.allocation < 0
  )
    return {
      field: 'allocation',
      message: 'the allocation must be a non-negative integer',
    }
  if (
    !Array.isArray(data.categoryIds) ||
    data.categoryIds.some(entry => typeof entry !== 'string')
  )
    return {
      field: 'categoryIds',
      message: 'categoryIds must be an array of category ids',
    }
  return undefined
}

export const validateBudgetMonth = (data: {
  readonly monthKey?: unknown
  readonly status?: unknown
}): ValidationIssue | undefined => {
  if (typeof data.monthKey !== 'string' || !isBudgetMonthKey(data.monthKey))
    return { field: 'monthKey', message: 'the month key is not a Jalali month' }
  if (data.status !== 'open' && data.status !== 'closed')
    return { field: 'status', message: 'a month is open or closed' }
  return undefined
}

export const validateBudgetTransaction = (data: {
  readonly amount?: unknown
  readonly categoryId?: unknown
  readonly date?: unknown
  readonly note?: unknown
}): ValidationIssue | undefined => {
  if (
    typeof data.amount !== 'number' ||
    !Number.isInteger(data.amount) ||
    data.amount <= 0
  )
    return {
      field: 'amount',
      message: 'an amount must be a positive whole toman value',
    }
  if (!isNonEmpty(data.categoryId))
    return { field: 'categoryId', message: 'a transaction needs a category' }
  if (typeof data.date !== 'string' || !isRealLocalDate(data.date))
    return { field: 'date', message: 'the date must be a real calendar date' }
  if (data.note !== null && typeof data.note !== 'string')
    return { field: 'note', message: 'the note must be text or null' }
  return undefined
}

export const validateSavingsPot = (data: {
  readonly name?: unknown
}): ValidationIssue | undefined =>
  isNonEmpty(data.name)
    ? undefined
    : { field: 'name', message: 'a savings pot needs a name' }

export const validateSavingsEntry = (data: {
  readonly amount?: unknown
  readonly kind?: unknown
  readonly potId?: unknown
  readonly date?: unknown
}): ValidationIssue | undefined => {
  if (
    typeof data.amount !== 'number' ||
    !Number.isInteger(data.amount) ||
    data.amount <= 0
  )
    return {
      field: 'amount',
      message: 'a savings entry amount must be a positive integer',
    }
  if (data.kind !== 'deposit' && data.kind !== 'withdrawal')
    return {
      field: 'kind',
      message: 'a savings entry is a deposit or a withdrawal',
    }
  if (!isNonEmpty(data.potId))
    return { field: 'potId', message: 'a savings entry needs a pot' }
  if (typeof data.date !== 'string' || !isRealLocalDate(data.date))
    return { field: 'date', message: 'the date must be a real calendar date' }
  return undefined
}
