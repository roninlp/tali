import {
  type BudgetCategoryKind,
  type SavingsEntryKind,
  budgetGroupMonthIdOf,
  budgetMonthKeyOfDate,
  defaultVisibilityFor,
  isBudgetMonthKey,
  isRealLocalDate,
} from '@tali/domain'
import type { LocalStore } from '@tali/sync-client'

import {
  type BudgetGroupMonthRow,
  type BudgetGroupRow,
  budgetTransactionRowsFromMirror,
  savingsEntryRowsFromMirror,
  toBudgetGroupMonthRow,
} from '../budget-model'

/**
 * Budget mirror writes.
 *
 * Every helper commits the mirror row and its outbox entry in one
 * `writeLocal` transaction, so a budget edit paints offline before sync is
 * involved. Ids and timestamps are supplied by the caller because an Effect UI
 * Command mints them in `execute`. Group month snapshots use their
 * deterministic `${monthKey}:${groupId}` id so two devices opening the same
 * month offline converge on one row.
 */

// ── Shared validation ─────────────────────────────────────────────────────

const requiredName = (value: string, message: string): string => {
  const name = value.trim()

  if (name === '') {
    throw new Error(message)
  }

  return name
}

const requiredId = (value: string, message: string): string => {
  if (value.trim() === '') {
    throw new Error(message)
  }

  return value
}

const positiveAmount = (value: number, message: string): number => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(message)
  }

  return value
}

const nonNegativeAmount = (value: number, message: string): number => {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(message)
  }

  return value
}

const realDate = (value: string): string => {
  if (!isRealLocalDate(value)) {
    throw new Error('تاریخ معتبر نیست')
  }

  return value
}

const validMonthKey = (value: string): string => {
  if (!isBudgetMonthKey(value)) {
    throw new Error('ماه بودجه معتبر نیست')
  }

  return value
}

/** Whether the mirror already knows this month as closed. */
const monthClosedInStore = async (
  store: LocalStore,
  monthKey: string,
): Promise<boolean> => {
  const months = await store.list('budgetMonth')

  return months.some(
    record =>
      record.deletedAt === null &&
      record.data.monthKey === monthKey &&
      record.data.status === 'closed',
  )
}

const ensureMonthOpen = async (
  store: LocalStore,
  monthKey: string,
  message: string,
): Promise<void> => {
  if (await monthClosedInStore(store, monthKey)) {
    throw new Error(message)
  }
}

const potBalanceInStore = async (
  store: LocalStore,
  potId: string,
): Promise<number> => {
  const entries = savingsEntryRowsFromMirror(await store.list('savingsEntry'))

  return entries.reduce((balance, entry) => {
    if (entry.potId !== potId) return balance

    return entry.kind === 'withdrawal'
      ? balance - entry.amount
      : balance + entry.amount
  }, 0)
}

const validCategoryIds = (value: ReadonlyArray<string>): string[] => {
  if (value.some(entry => entry.trim() === '')) {
    throw new Error('شناسه‌های دسته‌بندی معتبر نیستند')
  }

  if (new Set(value).size !== value.length) {
    throw new Error('هر دسته‌بندی فقط در یک گروه می‌تواند باشد')
  }

  return [...value]
}

// ── Categories ────────────────────────────────────────────────────────────

export interface BudgetCategoryDraft {
  readonly name: string
  readonly kind: BudgetCategoryKind
  readonly color?: string | null
}

export interface BudgetCategoryEditPatch {
  readonly name?: string
  readonly kind?: BudgetCategoryKind
  readonly color?: string | null
  readonly archivedAt?: string | null
}

type BudgetCategoryLocalPatch = {
  name?: string
  kind?: BudgetCategoryKind
  color?: string | null
  archivedAt?: string | null
}

export const createBudgetCategoryInMirror = async (
  store: LocalStore,
  draft: BudgetCategoryDraft,
  id: string,
  now: string,
): Promise<string> => {
  const name = requiredName(draft.name, 'نام دسته‌بندی الزامی است')

  if (draft.kind !== 'income' && draft.kind !== 'expense') {
    throw new Error('نوع دسته‌بندی باید درآمد یا هزینه باشد')
  }

  await store.writeLocal({
    entityType: 'budgetCategory',
    entityId: id,
    op: 'upsert',
    patch: {
      id,
      type: 'budgetCategory',
      ownerId: store.userId,
      name,
      kind: draft.kind,
      color: draft.color ?? null,
      archivedAt: null,
      visibility: defaultVisibilityFor('budgetCategory'),
      createdAt: now,
    },
    now,
  })

  return id
}

export const updateBudgetCategoryInMirror = async (
  store: LocalStore,
  id: string,
  patch: BudgetCategoryEditPatch,
  now: string,
): Promise<void> => {
  const local: BudgetCategoryLocalPatch = {}

  if (patch.name !== undefined) {
    local.name = requiredName(patch.name, 'نام دسته‌بندی الزامی است')
  }

  if (patch.kind !== undefined) {
    if (patch.kind !== 'income' && patch.kind !== 'expense') {
      throw new Error('نوع دسته‌بندی باید درآمد یا هزینه باشد')
    }

    const existing = await store.get('budgetCategory', id)

    if (
      existing !== undefined &&
      existing.data.kind !== undefined &&
      existing.data.kind !== patch.kind
    ) {
      const transactions = await store.list('budgetTransaction')

      if (transactions.some(record => record.data.categoryId === id)) {
        throw new Error('نوع دسته پس از ثبت تراکنش قابل تغییر نیست')
      }
    }

    local.kind = patch.kind
  }

  if (patch.color !== undefined) {
    local.color = patch.color
  }

  if (patch.archivedAt !== undefined) {
    local.archivedAt = patch.archivedAt
  }

  if (Reflect.ownKeys(local).length === 0) {
    return
  }

  await store.writeLocal({
    entityType: 'budgetCategory',
    entityId: id,
    op: 'upsert',
    patch: local,
    now,
  })
}

export const setBudgetCategoryArchivedInMirror = async (
  store: LocalStore,
  id: string,
  archivedAt: string | null,
  now: string,
): Promise<void> => {
  await store.writeLocal({
    entityType: 'budgetCategory',
    entityId: id,
    op: 'upsert',
    patch: { archivedAt },
    now,
  })
}

// ── Cards ─────────────────────────────────────────────────────────────────

export interface BudgetCardDraft {
  readonly name: string
  readonly color?: string | null
}

export interface BudgetCardEditPatch {
  readonly name?: string
  readonly color?: string | null
  readonly archivedAt?: string | null
}

type BudgetCardLocalPatch = {
  name?: string
  color?: string | null
  archivedAt?: string | null
}

export const createBudgetCardInMirror = async (
  store: LocalStore,
  draft: BudgetCardDraft,
  id: string,
  now: string,
): Promise<string> => {
  const name = requiredName(draft.name, 'نام کارت الزامی است')

  await store.writeLocal({
    entityType: 'budgetCard',
    entityId: id,
    op: 'upsert',
    patch: {
      id,
      type: 'budgetCard',
      ownerId: store.userId,
      name,
      color: draft.color ?? null,
      archivedAt: null,
      visibility: defaultVisibilityFor('budgetCard'),
      createdAt: now,
    },
    now,
  })

  return id
}

export const updateBudgetCardInMirror = async (
  store: LocalStore,
  id: string,
  patch: BudgetCardEditPatch,
  now: string,
): Promise<void> => {
  const local: BudgetCardLocalPatch = {}

  if (patch.name !== undefined) {
    local.name = requiredName(patch.name, 'نام کارت الزامی است')
  }

  if (patch.color !== undefined) {
    local.color = patch.color
  }

  if (patch.archivedAt !== undefined) {
    local.archivedAt = patch.archivedAt
  }

  if (Reflect.ownKeys(local).length === 0) {
    return
  }

  await store.writeLocal({
    entityType: 'budgetCard',
    entityId: id,
    op: 'upsert',
    patch: local,
    now,
  })
}

export const setBudgetCardArchivedInMirror = async (
  store: LocalStore,
  id: string,
  archivedAt: string | null,
  now: string,
): Promise<void> => {
  await store.writeLocal({
    entityType: 'budgetCard',
    entityId: id,
    op: 'upsert',
    patch: { archivedAt },
    now,
  })
}

// ── Groups and per-month snapshots ────────────────────────────────────────

export interface BudgetGroupDraft {
  readonly name: string
  readonly color?: string | null
  readonly defaultAmount: number
  readonly categoryIds: ReadonlyArray<string>
}

export interface BudgetGroupEditPatch {
  readonly name?: string
  readonly color?: string | null
  readonly defaultAmount?: number
  readonly categoryIds?: ReadonlyArray<string>
}

type BudgetGroupLocalPatch = {
  name?: string
  color?: string | null
  defaultAmount?: number
  categoryIds?: string[]
}

export const createBudgetGroupInMirror = async (
  store: LocalStore,
  draft: BudgetGroupDraft,
  id: string,
  currentMonthKey: string,
  now: string,
): Promise<string> => {
  const name = requiredName(draft.name, 'نام گروه بودجه الزامی است')

  const defaultAmount = nonNegativeAmount(
    draft.defaultAmount,
    'مبلغ پیش‌فرض باید عدد صحیح نامنفی باشد',
  )

  const categoryIds = validCategoryIds(draft.categoryIds)
  const monthKey = validMonthKey(currentMonthKey)
  const color = draft.color ?? null

  await store.writeLocal({
    entityType: 'budgetGroup',
    entityId: id,
    op: 'upsert',
    patch: {
      id,
      type: 'budgetGroup',
      ownerId: store.userId,
      name,
      color,
      defaultAmount,
      categoryIds,
      archivedAt: null,
      visibility: defaultVisibilityFor('budgetGroup'),
      createdAt: now,
    },
    now,
  })

  if (await monthClosedInStore(store, monthKey)) {
    return id
  }

  const snapshotId = budgetGroupMonthIdOf(monthKey, id)

  await store.writeLocal({
    entityType: 'budgetGroupMonth',
    entityId: snapshotId,
    op: 'upsert',
    patch: {
      id: snapshotId,
      type: 'budgetGroupMonth',
      ownerId: store.userId,
      groupId: id,
      monthKey,
      name,
      color,
      allocation: defaultAmount,
      categoryIds,
      visibility: defaultVisibilityFor('budgetGroupMonth'),
      createdAt: now,
    },
    now,
  })

  return id
}

/**
 * Update a group and keep the current month's snapshot in step.
 *
 * Past months' snapshots stay frozen. An existing current-month snapshot keeps
 * its allocation override (only its name/color/category IDs follow the group);
 * a missing one is created with the group's new default amount while the group
 * is live.
 */
export const updateBudgetGroupInMirror = async (
  store: LocalStore,
  group: BudgetGroupRow,
  patch: BudgetGroupEditPatch,
  currentMonthKey: string,
  now: string,
): Promise<void> => {
  const local: BudgetGroupLocalPatch = {}
  let nextName = group.name
  let nextColor = group.color
  let nextCategoryIds = [...group.categoryIds]

  if (patch.name !== undefined) {
    const name = requiredName(patch.name, 'نام گروه بودجه الزامی است')
    local.name = name
    nextName = name
  }

  if (patch.color !== undefined) {
    local.color = patch.color
    nextColor = patch.color
  }

  if (patch.defaultAmount !== undefined) {
    const amount = nonNegativeAmount(
      patch.defaultAmount,
      'مبلغ پیش‌فرض باید عدد صحیح نامنفی باشد',
    )

    local.defaultAmount = amount
  }

  if (patch.categoryIds !== undefined) {
    const categoryIds = validCategoryIds(patch.categoryIds)
    local.categoryIds = categoryIds
    nextCategoryIds = categoryIds
  }

  if (Reflect.ownKeys(local).length === 0) {
    return
  }

  const monthKey = validMonthKey(currentMonthKey)

  await store.writeLocal({
    entityType: 'budgetGroup',
    entityId: group.id,
    op: 'upsert',
    patch: local,
    now,
  })

  if (await monthClosedInStore(store, monthKey)) {
    return
  }

  const snapshotId = budgetGroupMonthIdOf(monthKey, group.id)
  const existing = await store.get('budgetGroupMonth', snapshotId)

  if (existing !== undefined && existing.deletedAt === null) {
    if (
      patch.name !== undefined ||
      patch.color !== undefined ||
      patch.categoryIds !== undefined
    ) {
      await store.writeLocal({
        entityType: 'budgetGroupMonth',
        entityId: snapshotId,
        op: 'upsert',
        patch: {
          name: nextName,
          color: nextColor,
          categoryIds: nextCategoryIds,
        },
        now,
      })
    }

    return
  }

  if (group.archivedAt !== null) {
    return
  }

  await store.writeLocal({
    entityType: 'budgetGroupMonth',
    entityId: snapshotId,
    op: 'upsert',
    deletedAt: null,
    patch: {
      id: snapshotId,
      type: 'budgetGroupMonth',
      ownerId: store.userId,
      groupId: group.id,
      monthKey,
      name: nextName,
      color: nextColor,
      // The default change starts with future months; the current month keeps
      // the allocation it was already showing.
      allocation: group.defaultAmount,
      categoryIds: nextCategoryIds,
      visibility: defaultVisibilityFor('budgetGroupMonth'),
      createdAt: now,
    },
    now,
  })
}

export const setBudgetGroupArchivedInMirror = async (
  store: LocalStore,
  id: string,
  archivedAt: string | null,
  now: string,
): Promise<void> => {
  await store.writeLocal({
    entityType: 'budgetGroup',
    entityId: id,
    op: 'upsert',
    patch: { archivedAt },
    now,
  })
}

export interface SetBudgetMonthAllocationInput {
  readonly monthKey: string
  readonly group: BudgetGroupRow
  readonly allocation: number
  readonly groupId?: string
  readonly existing?: BudgetGroupMonthRow | undefined
}

const liveGroupMonth = async (
  store: LocalStore,
  id: string,
): Promise<BudgetGroupMonthRow | undefined> => {
  const record = await store.get('budgetGroupMonth', id)

  if (record === undefined || record.deletedAt !== null) {
    return undefined
  }

  return toBudgetGroupMonthRow(record)
}

/** Override one group's allocation for one month (upserting its snapshot). */
export const setBudgetMonthAllocationInMirror = async (
  store: LocalStore,
  input: SetBudgetMonthAllocationInput,
  now: string,
): Promise<void> => {
  const monthKey = validMonthKey(input.monthKey)

  await ensureMonthOpen(
    store,
    monthKey,
    'این ماه بسته است؛ تغییر سهمیه مجاز نیست.',
  )

  const allocation = nonNegativeAmount(
    input.allocation,
    'مبلغ سهمیه باید عدد صحیح نامنفی باشد',
  )

  const groupId = input.groupId ?? input.group.id

  const snapshotId =
    input.existing?.id ?? budgetGroupMonthIdOf(monthKey, groupId)

  const existing =
    input.existing !== undefined
      ? input.existing
      : await liveGroupMonth(store, snapshotId)

  if (existing !== undefined) {
    if (existing.allocation === allocation) {
      return
    }

    await store.writeLocal({
      entityType: 'budgetGroupMonth',
      entityId: snapshotId,
      op: 'upsert',
      patch: { allocation },
      now,
    })

    return
  }

  await store.writeLocal({
    entityType: 'budgetGroupMonth',
    entityId: snapshotId,
    op: 'upsert',
    deletedAt: null,
    patch: {
      id: snapshotId,
      type: 'budgetGroupMonth',
      ownerId: store.userId,
      groupId,
      monthKey,
      name: input.group.name,
      color: input.group.color,
      allocation,
      categoryIds: [...input.group.categoryIds],
      visibility: defaultVisibilityFor('budgetGroupMonth'),
      createdAt: now,
    },
    now,
  })
}

/** Drop a month's allocation override back to the group's default amount. */
export const resetBudgetMonthAllocationInMirror = async (
  store: LocalStore,
  input: {
    readonly monthKey: string
    readonly group: BudgetGroupRow
    readonly existingMonth?: BudgetGroupMonthRow | undefined
  },
  now: string,
): Promise<void> => {
  const monthKey = validMonthKey(input.monthKey)

  await ensureMonthOpen(
    store,
    monthKey,
    'این ماه بسته است؛ تغییر سهمیه مجاز نیست.',
  )

  const existing = input.existingMonth

  if (
    existing === undefined ||
    existing.allocation === input.group.defaultAmount
  ) {
    return
  }

  await store.writeLocal({
    entityType: 'budgetGroupMonth',
    entityId: existing.id,
    op: 'upsert',
    patch: { allocation: input.group.defaultAmount },
    now,
  })
}

export interface SyncMonthSnapshotsInput {
  readonly monthKey: string
  readonly groups: ReadonlyArray<BudgetGroupRow>
  readonly groupMonths: ReadonlyArray<BudgetGroupMonthRow>
}

/**
 * Materialize missing snapshots for one month's live groups. Idempotent: only
 * missing snapshots are created, never overwritten.
 */
export const syncMonthSnapshotsInMirror = async (
  store: LocalStore,
  input: SyncMonthSnapshotsInput,
  now: string,
): Promise<void> => {
  const monthKey = validMonthKey(input.monthKey)

  if (await monthClosedInStore(store, monthKey)) {
    return
  }

  const existingGroupIds = new Set(
    input.groupMonths
      .filter(row => row.monthKey === monthKey)
      .map(row => row.groupId),
  )

  for (const group of input.groups) {
    if (group.archivedAt !== null || existingGroupIds.has(group.id)) {
      continue
    }

    const snapshotId = budgetGroupMonthIdOf(monthKey, group.id)
    const existing = await store.get('budgetGroupMonth', snapshotId)

    if (existing !== undefined && existing.deletedAt === null) {
      continue
    }

    await store.writeLocal({
      entityType: 'budgetGroupMonth',
      entityId: snapshotId,
      op: 'upsert',
      deletedAt: null,
      patch: {
        id: snapshotId,
        type: 'budgetGroupMonth',
        ownerId: store.userId,
        groupId: group.id,
        monthKey,
        name: group.name,
        color: group.color,
        allocation: group.defaultAmount,
        categoryIds: [...group.categoryIds],
        visibility: defaultVisibilityFor('budgetGroupMonth'),
        createdAt: now,
      },
      now,
    })
  }
}

// ── Transactions ──────────────────────────────────────────────────────────

export interface BudgetTransactionDraft {
  readonly amount: number
  readonly categoryId: string
  readonly cardId: string | null
  readonly date: string
  readonly note: string | null
}

export interface BudgetTransactionEditPatch {
  readonly amount?: number
  readonly categoryId?: string
  readonly cardId?: string | null
  readonly date?: string
  readonly note?: string | null
}

type BudgetTransactionLocalPatch = {
  amount?: number
  categoryId?: string
  cardId?: string | null
  date?: string
  note?: string | null
}

export const createBudgetTransactionInMirror = async (
  store: LocalStore,
  draft: BudgetTransactionDraft,
  id: string,
  now: string,
): Promise<string> => {
  const amount = positiveAmount(
    draft.amount,
    'مبلغ تراکنش باید عدد صحیح مثبت باشد',
  )

  const categoryId = requiredId(draft.categoryId, 'انتخاب دسته‌بندی الزامی است')
  const date = realDate(draft.date)

  await ensureMonthOpen(
    store,
    budgetMonthKeyOfDate(date),
    'این ماه بسته است؛ ثبت تراکنش مجاز نیست.',
  )

  await store.writeLocal({
    entityType: 'budgetTransaction',
    entityId: id,
    op: 'upsert',
    patch: {
      id,
      type: 'budgetTransaction',
      ownerId: store.userId,
      amount,
      categoryId,
      cardId: draft.cardId,
      date,
      note: draft.note,
      visibility: defaultVisibilityFor('budgetTransaction'),
      createdAt: now,
    },
    now,
  })

  return id
}

export const updateBudgetTransactionInMirror = async (
  store: LocalStore,
  id: string,
  patch: BudgetTransactionEditPatch,
  now: string,
): Promise<void> => {
  const local: BudgetTransactionLocalPatch = {}

  if (patch.amount !== undefined) {
    local.amount = positiveAmount(
      patch.amount,
      'مبلغ تراکنش باید عدد صحیح مثبت باشد',
    )
  }

  if (patch.categoryId !== undefined) {
    local.categoryId = requiredId(
      patch.categoryId,
      'انتخاب دسته‌بندی الزامی است',
    )
  }

  if (patch.cardId !== undefined) {
    local.cardId = patch.cardId
  }

  if (patch.date !== undefined) {
    local.date = realDate(patch.date)
  }

  if (patch.note !== undefined) {
    local.note = patch.note
  }

  if (Reflect.ownKeys(local).length === 0) {
    return
  }

  const existing = budgetTransactionRowsFromMirror(
    await store.list('budgetTransaction'),
  ).find(row => row.id === id)

  if (existing !== undefined) {
    await ensureMonthOpen(
      store,
      budgetMonthKeyOfDate(existing.date),
      'این ماه بسته است؛ تغییر تراکنش مجاز نیست.',
    )
  }

  if (local.date !== undefined) {
    await ensureMonthOpen(
      store,
      budgetMonthKeyOfDate(local.date),
      'این ماه بسته است؛ تغییر تراکنش مجاز نیست.',
    )
  }

  await store.writeLocal({
    entityType: 'budgetTransaction',
    entityId: id,
    op: 'upsert',
    patch: local,
    now,
  })
}

export const deleteBudgetTransactionInMirror = async (
  store: LocalStore,
  id: string,
  now: string,
): Promise<void> => {
  const existing = budgetTransactionRowsFromMirror(
    await store.list('budgetTransaction'),
  ).find(row => row.id === id)

  if (existing !== undefined) {
    await ensureMonthOpen(
      store,
      budgetMonthKeyOfDate(existing.date),
      'این ماه بسته است؛ حذف تراکنش مجاز نیست.',
    )
  }

  await store.writeLocal({
    entityType: 'budgetTransaction',
    entityId: id,
    op: 'delete',
    patch: {},
    now,
  })
}

// ── Savings pots and entries ──────────────────────────────────────────────

export interface SavingsPotDraft {
  readonly name: string
  readonly color?: string | null
}

export interface SavingsPotEditPatch {
  readonly name?: string
  readonly color?: string | null
  readonly archivedAt?: string | null
}

type SavingsPotLocalPatch = {
  name?: string
  color?: string | null
  archivedAt?: string | null
}

export const createSavingsPotInMirror = async (
  store: LocalStore,
  draft: SavingsPotDraft,
  id: string,
  now: string,
): Promise<string> => {
  const name = requiredName(draft.name, 'نام صندوق پس‌انداز الزامی است')

  await store.writeLocal({
    entityType: 'savingsPot',
    entityId: id,
    op: 'upsert',
    patch: {
      id,
      type: 'savingsPot',
      ownerId: store.userId,
      name,
      color: draft.color ?? null,
      archivedAt: null,
      visibility: defaultVisibilityFor('savingsPot'),
      createdAt: now,
    },
    now,
  })

  return id
}

export const updateSavingsPotInMirror = async (
  store: LocalStore,
  id: string,
  patch: SavingsPotEditPatch,
  now: string,
): Promise<void> => {
  const local: SavingsPotLocalPatch = {}

  if (patch.name !== undefined) {
    local.name = requiredName(patch.name, 'نام صندوق پس‌انداز الزامی است')
  }

  if (patch.color !== undefined) {
    local.color = patch.color
  }

  if (patch.archivedAt !== undefined) {
    local.archivedAt = patch.archivedAt
  }

  if (Reflect.ownKeys(local).length === 0) {
    return
  }

  await store.writeLocal({
    entityType: 'savingsPot',
    entityId: id,
    op: 'upsert',
    patch: local,
    now,
  })
}

export const setSavingsPotArchivedInMirror = async (
  store: LocalStore,
  id: string,
  archivedAt: string | null,
  now: string,
): Promise<void> => {
  await store.writeLocal({
    entityType: 'savingsPot',
    entityId: id,
    op: 'upsert',
    patch: { archivedAt },
    now,
  })
}

export interface SavingsEntryDraft {
  readonly potId: string
  readonly amount: number
  readonly kind: SavingsEntryKind
  readonly date: string
  readonly note: string | null
}

export const createSavingsEntryInMirror = async (
  store: LocalStore,
  draft: SavingsEntryDraft,
  id: string,
  now: string,
): Promise<string> => {
  const potId = requiredId(draft.potId, 'انتخاب صندوق پس‌انداز الزامی است')

  const amount = positiveAmount(
    draft.amount,
    'مبلغ پس‌انداز باید عدد صحیح مثبت باشد',
  )

  if (draft.kind !== 'deposit' && draft.kind !== 'withdrawal') {
    throw new Error('نوع تراکنش پس‌انداز باید واریز یا برداشت باشد')
  }

  const date = realDate(draft.date)

  if (draft.kind === 'withdrawal') {
    const balance = await potBalanceInStore(store, potId)

    if (amount > balance) {
      throw new Error('موجودی صندوق پس‌انداز کافی نیست')
    }
  }

  await store.writeLocal({
    entityType: 'savingsEntry',
    entityId: id,
    op: 'upsert',
    patch: {
      id,
      type: 'savingsEntry',
      ownerId: store.userId,
      potId,
      amount,
      kind: draft.kind,
      date,
      note: draft.note,
      sourceMonthKey: null,
      sourceGroupId: null,
      visibility: defaultVisibilityFor('savingsEntry'),
      createdAt: now,
    },
    now,
  })

  return id
}

export const deleteSavingsEntryInMirror = async (
  store: LocalStore,
  id: string,
  now: string,
): Promise<void> => {
  const existing = savingsEntryRowsFromMirror(
    await store.list('savingsEntry'),
  ).find(row => row.id === id)

  if (existing === undefined) {
    return
  }

  if (existing.sourceMonthKey !== null) {
    throw new Error('انتقال مانده فقط با بازگشایی ماه قابل تغییر است')
  }

  if (existing.kind === 'deposit') {
    const balance = await potBalanceInStore(store, existing.potId)

    if (balance - existing.amount < 0) {
      throw new Error('حذف این واریز موجودی صندوق را منفی می‌کند')
    }
  }

  await store.writeLocal({
    entityType: 'savingsEntry',
    entityId: id,
    op: 'delete',
    patch: {},
    now,
  })
}
