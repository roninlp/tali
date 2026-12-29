import { describe, expect, it } from 'vite-plus/test'
import type { DatabaseSync } from 'node:sqlite'
import { Layer } from 'effect'
import {
  type BudgetGroupId,
  type BudgetMonthKey,
  type SavingsPotId,
  budgetGroupMonthIdOf,
  budgetMonthFingerprint,
  budgetMonthKeyOfDate,
  budgetMonthRange,
  localDateIn,
  uuidV7,
} from '@tali/domain'
import {
  BudgetService,
  BudgetServiceLive,
  type BudgetViewer,
} from '../src/budget-service.js'
import { SyncServiceLive } from '../src/sync-service.js'
import {
  HOUSEHOLD,
  NOW,
  TZ,
  USER_A,
  makeViewer,
} from './fixtures/identities.js'
import { makeServiceHarness, type HarnessEnv } from './harness.js'

const viewer = makeViewer<BudgetViewer>({ timeZone: TZ })
const TODAY = localDateIn(NOW, TZ)
const MONTH = budgetMonthKeyOfDate(TODAY) as BudgetMonthKey

const serviceLayer = ({ d1 }: HarnessEnv) =>
  Layer.mergeAll(BudgetServiceLive, SyncServiceLive).pipe(Layer.provide(d1))

const makeHarness = () => makeServiceHarness(serviceLayer, BudgetService)

const parseIds = (value: unknown): ReadonlyArray<string> => {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    return []
  }
}

const seedCategory = (
  db: DatabaseSync,
  input: { readonly id: string; readonly kind: 'expense' | 'income' },
): void => {
  db.prepare(
    `INSERT INTO budget_categories
      (id, type, name, kind, owner_id, household_id, visibility, created_at, updated_at, version)
     VALUES (?, 'budgetCategory', ?, ?, ?, ?, 'shared', ?, ?, 1)`,
  ).run(input.id, 'دسته', input.kind, USER_A, HOUSEHOLD, NOW, NOW)
}

const seedGroup = (
  db: DatabaseSync,
  input: {
    readonly id: string
    readonly name?: string
    readonly defaultAmount: number
    readonly categoryIds: ReadonlyArray<string>
    readonly archivedAt?: string | null
  },
): void => {
  db.prepare(
    `INSERT INTO budget_groups
      (id, type, name, color, default_amount, category_ids, archived_at,
       owner_id, household_id, visibility, created_at, updated_at, version)
     VALUES (?, 'budgetGroup', ?, NULL, ?, ?, ?, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    input.id,
    input.name ?? 'گروه',
    input.defaultAmount,
    JSON.stringify(input.categoryIds),
    input.archivedAt ?? null,
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
}

const seedGroupMonth = (
  db: DatabaseSync,
  input: {
    readonly monthKey: BudgetMonthKey
    readonly groupId: string
    readonly name?: string
    readonly allocation: number
    readonly categoryIds: ReadonlyArray<string>
  },
): void => {
  db.prepare(
    `INSERT INTO budget_group_months
      (id, type, group_id, month_key, name, color, allocation, category_ids,
       owner_id, household_id, visibility, created_at, updated_at, version)
     VALUES (?, 'budgetGroupMonth', ?, ?, ?, NULL, ?, ?, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    budgetGroupMonthIdOf(input.monthKey, input.groupId),
    input.groupId,
    input.monthKey,
    input.name ?? 'گروه ماه',
    input.allocation,
    JSON.stringify(input.categoryIds),
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
}

const seedTransaction = (
  db: DatabaseSync,
  input: {
    readonly id: string
    readonly amount: number
    readonly categoryId: string
    readonly date: string
    readonly note?: string | null
  },
): void => {
  db.prepare(
    `INSERT INTO budget_transactions
      (id, type, amount, category_id, card_id, date, note, color,
       owner_id, household_id, visibility, created_at, updated_at, version)
     VALUES (?, 'budgetTransaction', ?, ?, NULL, ?, ?, NULL, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    input.id,
    input.amount,
    input.categoryId,
    input.date,
    input.note ?? null,
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
}

const seedPot = (
  db: DatabaseSync,
  input: {
    readonly id: string
    readonly name?: string
    readonly archivedAt?: string | null
  },
): void => {
  db.prepare(
    `INSERT INTO savings_pots
      (id, type, name, color, archived_at, owner_id, household_id, visibility,
       created_at, updated_at, version)
     VALUES (?, 'savingsPot', ?, NULL, ?, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    input.id,
    input.name ?? 'قلک',
    input.archivedAt ?? null,
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
}

const seedSavingsEntry = (
  db: DatabaseSync,
  input: {
    readonly id: string
    readonly potId: string
    readonly amount: number
    readonly kind: 'deposit' | 'withdrawal'
    readonly date: string
    readonly sourceMonthKey?: string | null
    readonly sourceGroupId?: string | null
  },
): void => {
  db.prepare(
    `INSERT INTO savings_entries
      (id, type, pot_id, amount, kind, date, note, source_month_key,
       source_group_id, color, owner_id, household_id, visibility,
       created_at, updated_at, version)
     VALUES (?, 'savingsEntry', ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    input.id,
    input.potId,
    input.amount,
    input.kind,
    input.date,
    input.sourceMonthKey ?? null,
    input.sourceGroupId ?? null,
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
}

const seedMonth = (
  db: DatabaseSync,
  input: {
    readonly monthKey: string
    readonly status: 'open' | 'closed'
    readonly id?: string
  },
): void => {
  db.prepare(
    `INSERT INTO budget_months
      (id, type, month_key, status, closed_at, color, owner_id, household_id,
       visibility, created_at, updated_at, version)
     VALUES (?, 'budgetMonth', ?, ?, ?, NULL, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    input.id ?? uuidV7(),
    input.monthKey,
    input.status,
    input.status === 'closed' ? NOW : null,
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
}

const nullableText = (value: unknown): string | null =>
  typeof value === 'string' ? value : null

/** The same fingerprint the client sends, computed from the raw mirror rows. */
const fingerprintOf = (db: DatabaseSync, monthKey: string): string => {
  const range = budgetMonthRange(monthKey as BudgetMonthKey)
  const month = db
    .prepare(
      `SELECT * FROM budget_months
       WHERE household_id = ? AND month_key = ? AND deleted_at IS NULL
       ORDER BY id ASC LIMIT 1`,
    )
    .get(HOUSEHOLD, monthKey) as Record<string, unknown> | undefined
  const transactions = db
    .prepare(
      `SELECT * FROM budget_transactions
       WHERE household_id = ? AND date >= ? AND date <= ? AND deleted_at IS NULL
       ORDER BY id ASC`,
    )
    .all(HOUSEHOLD, range.start, range.end) as Record<string, unknown>[]
  const groupMonths = db
    .prepare(
      `SELECT * FROM budget_group_months
       WHERE household_id = ? AND month_key = ? AND deleted_at IS NULL
       ORDER BY id ASC`,
    )
    .all(HOUSEHOLD, monthKey) as Record<string, unknown>[]
  const groups = db
    .prepare(
      `SELECT * FROM budget_groups
       WHERE household_id = ? AND deleted_at IS NULL
       ORDER BY id ASC`,
    )
    .all(HOUSEHOLD) as Record<string, unknown>[]
  const savings = db
    .prepare(
      `SELECT * FROM savings_entries
       WHERE household_id = ? AND source_month_key = ? AND deleted_at IS NULL
       ORDER BY id ASC`,
    )
    .all(HOUSEHOLD, monthKey) as Record<string, unknown>[]
  const categories = db
    .prepare(
      `SELECT id, kind FROM budget_categories
       WHERE household_id = ? AND deleted_at IS NULL
       ORDER BY id ASC`,
    )
    .all(HOUSEHOLD) as Record<string, unknown>[]

  return budgetMonthFingerprint({
    monthKey,
    status: month === undefined ? null : String(month.status),
    transactions: transactions.map(row => ({
      id: String(row.id),
      amount: Number(row.amount),
      categoryId: String(row.category_id),
      cardId: nullableText(row.card_id),
      date: String(row.date),
      note: nullableText(row.note),
    })),
    groupMonths: groupMonths.map(row => ({
      id: String(row.id),
      groupId: String(row.group_id),
      monthKey: String(row.month_key),
      name: String(row.name),
      color: nullableText(row.color),
      allocation: Number(row.allocation),
      categoryIds: parseIds(row.category_ids),
    })),
    groups: groups.map(row => ({
      id: String(row.id),
      name: String(row.name),
      defaultAmount: Number(row.default_amount),
      categoryIds: parseIds(row.category_ids),
      archivedAt: nullableText(row.archived_at),
    })),
    categories: categories.map(row => ({
      id: String(row.id),
      kind: String(row.kind),
    })),
    savingsEntries: savings.map(row => ({
      id: String(row.id),
      potId: String(row.pot_id),
      amount: Number(row.amount),
      kind: String(row.kind),
      date: String(row.date),
      sourceMonthKey: nullableText(row.source_month_key),
      sourceGroupId: nullableText(row.source_group_id),
    })),
  })
}

const seedBasicMonth = (db: DatabaseSync) => {
  const expenseId = uuidV7()
  const incomeId = uuidV7()
  const groupId = uuidV7() as BudgetGroupId
  const potId = uuidV7() as SavingsPotId
  seedCategory(db, { id: expenseId, kind: 'expense' })
  seedCategory(db, { id: incomeId, kind: 'income' })
  seedGroup(db, {
    id: groupId,
    defaultAmount: 1_000_000,
    categoryIds: [expenseId, incomeId],
  })
  seedPot(db, { id: potId })
  return { expenseId, incomeId, groupId, potId }
}

describe('BudgetService', () => {
  it('moves the remaining allocation into a pot as a leftover deposit', async () => {
    const h = makeHarness()
    const { expenseId, incomeId, groupId, potId } = seedBasicMonth(h.db)
    const range = budgetMonthRange(MONTH)
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 300_000,
      categoryId: expenseId,
      date: range.start,
    })
    // Income transactions never reduce an expense group's remaining budget.
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 200_000,
      categoryId: incomeId,
      date: range.start,
    })
    const fingerprint = fingerprintOf(h.db, MONTH)

    const result = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprint,
          clientMutationId: 'move-1',
          groupId,
          potId,
        },
        NOW,
      ),
    )

    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({
      type: 'savingsEntry',
      potId,
      amount: 700_000,
      kind: 'deposit',
      date: TODAY,
      note: null,
      sourceMonthKey: MONTH,
      sourceGroupId: groupId,
      ownerId: USER_A,
      householdId: HOUSEHOLD,
      visibility: 'shared',
      version: 1,
      deletedAt: null,
    })
    const entryId = result.rows[0]!.id
    const row = h.db
      .prepare('SELECT * FROM savings_entries WHERE id = ?')
      .get(entryId) as Record<string, unknown>
    expect(row).toMatchObject({
      pot_id: potId,
      amount: 700_000,
      kind: 'deposit',
      source_month_key: MONTH,
      source_group_id: groupId,
    })
    const ledger = h.db
      .prepare(
        'SELECT entity_type AS entityType FROM applied_mutations WHERE client_mutation_id = ?',
      )
      .get('move-1') as { readonly entityType: string }
    expect(ledger.entityType).toBe('savingsEntry')
  })

  it('replays the same mutation id without creating a duplicate deposit', async () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    const input = {
      monthKey: MONTH,
      expectedFingerprint: fingerprintOf(h.db, MONTH),
      clientMutationId: 'move-replay',
      groupId,
      potId,
    }

    const first = await h.svc(svc => svc.moveLeftover(viewer(), input, NOW))
    const second = await h.svc(svc => svc.moveLeftover(viewer(), input, NOW))

    expect(second.rows).toEqual(first.rows)
    const count = h.db
      .prepare('SELECT COUNT(*) AS n FROM savings_entries')
      .get() as { readonly n: number }
    expect(count.n).toBe(1)
  })

  it('rejects a stale fingerprint', async () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    const stale = fingerprintOf(h.db, MONTH)
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 1_000,
      categoryId: uuidV7(),
      date: budgetMonthRange(MONTH).start,
    })

    const failure = await h
      .svc(svc =>
        svc.moveLeftover(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: stale,
            clientMutationId: 'move-stale',
            groupId,
            potId,
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)

    expect(failure).toMatchObject({
      _tag: 'BudgetMonthStale',
      monthKey: MONTH,
    })
  })

  it('rejects moving leftover in a closed month', async () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    seedMonth(h.db, { monthKey: MONTH, status: 'closed' })

    const failure = await h
      .svc(svc =>
        svc.moveLeftover(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'move-closed',
            groupId,
            potId,
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)

    expect(failure).toMatchObject({
      _tag: 'BudgetMonthClosed',
      monthKey: MONTH,
    })
  })

  it('rejects moving leftover when nothing remains', async () => {
    const h = makeHarness()
    const { expenseId, groupId, potId } = seedBasicMonth(h.db)
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 1_100_000,
      categoryId: expenseId,
      date: budgetMonthRange(MONTH).start,
    })

    const failure = await h
      .svc(svc =>
        svc.moveLeftover(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'move-none',
            groupId,
            potId,
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)

    expect(failure).toMatchObject({
      _tag: 'BudgetNoLeftover',
      monthKey: MONTH,
      groupId,
    })
  })

  it('prefers the month group snapshot over the group default', async () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    const monthCategory = uuidV7()
    seedCategory(h.db, { id: monthCategory, kind: 'expense' })
    seedGroupMonth(h.db, {
      monthKey: MONTH,
      groupId,
      allocation: 500_000,
      categoryIds: [monthCategory],
    })
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 100_000,
      categoryId: monthCategory,
      date: budgetMonthRange(MONTH).start,
    })

    const result = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-snapshot',
          groupId,
          potId,
        },
        NOW,
      ),
    )

    expect(result.rows[0]).toMatchObject({ amount: 400_000 })
  })

  it('requires leftovers moved before closing, then closes and replays safely', async () => {
    const h = makeHarness()
    const { expenseId, groupId, potId } = seedBasicMonth(h.db)
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 300_000,
      categoryId: expenseId,
      date: budgetMonthRange(MONTH).start,
    })

    const pending = await h
      .svc(svc =>
        svc.closeMonth(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'close-pending',
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)
    expect(pending).toMatchObject({
      _tag: 'BudgetLeftoverPending',
      monthKey: MONTH,
    })

    const moved = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-before-close',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    expect(moved.rows[0]).toMatchObject({ amount: 700_000 })

    const closeInput = {
      monthKey: MONTH,
      expectedFingerprint: fingerprintOf(h.db, MONTH),
      clientMutationId: 'close-1',
    }
    const closed = await h.svc(svc => svc.closeMonth(viewer(), closeInput, NOW))
    expect(closed.rows).toHaveLength(2)
    expect(closed.rows[0]).toMatchObject({
      type: 'budgetMonth',
      monthKey: MONTH,
      status: 'closed',
      closedAt: NOW,
      ownerId: USER_A,
      householdId: HOUSEHOLD,
      visibility: 'shared',
      version: 1,
      deletedAt: null,
    })
    expect(closed.rows[1]).toMatchObject({
      type: 'budgetGroupMonth',
      monthKey: MONTH,
      groupId,
      allocation: 1_000_000,
    })
    const monthId = closed.rows[0]!.id
    const row = h.db
      .prepare('SELECT * FROM budget_months WHERE id = ?')
      .get(monthId) as Record<string, unknown>
    expect(row.status).toBe('closed')
    expect(row.closed_at).toBe(NOW)

    const replayed = await h.svc(svc =>
      svc.closeMonth(viewer(), closeInput, NOW),
    )
    expect(replayed.rows).toEqual(closed.rows)
    const stored = h.db
      .prepare('SELECT version FROM budget_months WHERE id = ?')
      .get(monthId) as { readonly version: number }
    expect(stored.version).toBe(1)

    const again = await h
      .svc(svc =>
        svc.closeMonth(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'close-2',
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)
    expect(again).toMatchObject({
      _tag: 'BudgetMonthClosed',
      monthKey: MONTH,
    })
  })

  it('reopens a closed month and reverses its leftover deposits', async () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-reopen',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    const closed = await h.svc(svc =>
      svc.closeMonth(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'close-reopen',
        },
        NOW,
      ),
    )
    const monthId = closed.rows[0]!.id
    const reopenInput = {
      monthKey: MONTH,
      expectedFingerprint: fingerprintOf(h.db, MONTH),
      clientMutationId: 'reopen-1',
    }

    const reopened = await h.svc(svc =>
      svc.reopenMonth(viewer(), reopenInput, NOW),
    )

    expect(reopened.rows).toHaveLength(2)
    expect(reopened.rows[0]).toMatchObject({
      id: monthId,
      type: 'budgetMonth',
      status: 'open',
      closedAt: null,
      version: 2,
    })
    const tombstoned = reopened.rows[1]!
    expect(tombstoned).toMatchObject({
      type: 'savingsEntry',
      sourceMonthKey: MONTH,
      sourceGroupId: groupId,
      deletedAt: NOW,
      version: 2,
    })
    const entryRow = h.db
      .prepare('SELECT deleted_at, version FROM savings_entries WHERE id = ?')
      .get(tombstoned.id) as {
      readonly deleted_at: string | null
      readonly version: number
    }
    expect(entryRow).toEqual({ deleted_at: NOW, version: 2 })

    const replayed = await h.svc(svc =>
      svc.reopenMonth(viewer(), reopenInput, NOW),
    )
    expect(replayed.rows).toEqual(reopened.rows)

    const notClosed = await h
      .svc(svc =>
        svc.reopenMonth(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'reopen-2',
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)
    expect(notClosed).toMatchObject({
      _tag: 'BudgetMonthNotClosed',
      monthKey: MONTH,
    })
  })

  it('refuses to reopen when the pot balance no longer covers the reversal', async () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    const moved = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-insufficient',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    const entryId = moved.rows[0]!.id
    await h.svc(svc =>
      svc.closeMonth(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'close-insufficient',
        },
        NOW,
      ),
    )
    seedSavingsEntry(h.db, {
      id: uuidV7(),
      potId,
      amount: 800_000,
      kind: 'withdrawal',
      date: TODAY,
    })

    const failure = await h
      .svc(svc =>
        svc.reopenMonth(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'reopen-insufficient',
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)

    expect(failure).toMatchObject({
      _tag: 'BudgetPotInsufficient',
      potId,
    })
    const entry = h.db
      .prepare('SELECT deleted_at FROM savings_entries WHERE id = ?')
      .get(entryId) as { readonly deleted_at: string | null }
    expect(entry.deleted_at).toBeNull()
    const month = h.db
      .prepare('SELECT status FROM budget_months WHERE month_key = ?')
      .get(MONTH) as { readonly status: string }
    expect(month.status).toBe('closed')
  })

  it('rejects a stale leftover amount at close time', async () => {
    const h = makeHarness()
    const { expenseId, groupId, potId } = seedBasicMonth(h.db)
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 300_000,
      categoryId: expenseId,
      date: TODAY,
    })
    await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-before-stale-close',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 100_000,
      categoryId: expenseId,
      date: TODAY,
    })

    const failure = await h
      .svc(svc =>
        svc.closeMonth(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'close-stale-leftover',
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)

    expect(failure).toMatchObject({
      _tag: 'BudgetLeftoverPending',
      monthKey: MONTH,
    })
  })

  it('adjusts a leftover move after spending changes and removes it when overspent', async () => {
    const h = makeHarness()
    const { expenseId, groupId, potId } = seedBasicMonth(h.db)
    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 300_000,
      categoryId: expenseId,
      date: TODAY,
    })
    const first = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-adjust-1',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    expect(first.rows[0]).toMatchObject({ amount: 700_000, version: 1 })

    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 100_000,
      categoryId: expenseId,
      date: TODAY,
    })
    const adjusted = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-adjust-2',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    expect(adjusted.rows[0]).toMatchObject({
      id: first.rows[0]!.id,
      amount: 600_000,
      version: 2,
      deletedAt: null,
    })
    const liveCount = (
      h.db
        .prepare(
          `SELECT COUNT(*) AS n FROM savings_entries
           WHERE household_id = ? AND source_group_id = ? AND deleted_at IS NULL`,
        )
        .get(HOUSEHOLD, groupId) as { readonly n: number }
    ).n
    expect(liveCount).toBe(1)

    seedTransaction(h.db, {
      id: uuidV7(),
      amount: 1_000_000,
      categoryId: expenseId,
      date: TODAY,
    })
    const removed = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-adjust-3',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    expect(removed.rows[0]).toMatchObject({
      id: first.rows[0]!.id,
      deletedAt: NOW,
      version: 3,
    })

    const closed = await h.svc(svc =>
      svc.closeMonth(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'close-after-adjust',
        },
        NOW,
      ),
    )
    expect(closed.rows[0]).toMatchObject({ status: 'closed' })
  })

  it('refuses to replay a move with different parameters and archived pots', async () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    const otherPotId = uuidV7() as SavingsPotId
    seedPot(h.db, { id: otherPotId })
    const archivedPotId = uuidV7() as SavingsPotId
    seedPot(h.db, { id: archivedPotId, archivedAt: NOW })

    const moved = await h.svc(svc =>
      svc.moveLeftover(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'move-params',
          groupId,
          potId,
        },
        NOW,
      ),
    )
    expect(moved.rows[0]).toMatchObject({ potId })

    const mismatch = await h
      .svc(svc =>
        svc.moveLeftover(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'move-params',
            groupId,
            potId: otherPotId,
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)
    expect(mismatch).toMatchObject({ _tag: 'BudgetValidationError' })

    // A second group targeting an archived pot is refused.
    const archivedGroupId = uuidV7() as BudgetGroupId
    seedGroup(h.db, {
      id: archivedGroupId,
      defaultAmount: 100_000,
      categoryIds: [],
    })
    const archivedFailure = await h
      .svc(svc =>
        svc.moveLeftover(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'move-archived-pot',
            groupId: archivedGroupId,
            potId: archivedPotId,
          },
          NOW,
        ),
      )
      .catch((cause: unknown) => cause)
    expect(archivedFailure).toMatchObject({
      _tag: 'BudgetNotFound',
      id: archivedPotId,
    })
  })

  it('enforces one live leftover move per group and non-negative pot balances in SQLite', () => {
    const h = makeHarness()
    const { groupId, potId } = seedBasicMonth(h.db)
    seedSavingsEntry(h.db, {
      id: uuidV7(),
      potId,
      amount: 100_000,
      kind: 'deposit',
      date: TODAY,
      sourceMonthKey: MONTH,
      sourceGroupId: groupId,
    })
    expect(() =>
      seedSavingsEntry(h.db, {
        id: uuidV7(),
        potId,
        amount: 100_000,
        kind: 'deposit',
        date: TODAY,
        sourceMonthKey: MONTH,
        sourceGroupId: groupId,
      }),
    ).toThrow(/UNIQUE constraint failed/i)

    const otherPotId = uuidV7()
    seedPot(h.db, { id: otherPotId })
    expect(() =>
      seedSavingsEntry(h.db, {
        id: uuidV7(),
        potId: otherPotId,
        amount: 50_000,
        kind: 'withdrawal',
        date: TODAY,
      }),
    ).toThrow(/savings_pot_negative/i)

    seedSavingsEntry(h.db, {
      id: uuidV7(),
      potId: otherPotId,
      amount: 100_000,
      kind: 'deposit',
      date: TODAY,
    })
    const withdrawalId = uuidV7()
    seedSavingsEntry(h.db, {
      id: withdrawalId,
      potId: otherPotId,
      amount: 40_000,
      kind: 'withdrawal',
      date: TODAY,
    })
    const deposit = h.db
      .prepare(
        `SELECT id FROM savings_entries
         WHERE pot_id = ? AND kind = 'deposit' AND source_group_id IS NULL
         LIMIT 1`,
      )
      .get(otherPotId) as { readonly id: string }
    expect(() =>
      h.db
        .prepare('UPDATE savings_entries SET deleted_at = ? WHERE id = ?')
        .run(NOW, deposit.id),
    ).toThrow(/savings_pot_negative/i)
  })
})

describe('budget settlement integrity', () => {
  it('keeps an unresolved offline transaction editable and blocks settlement until the category arrives', async () => {
    const h = makeHarness()
    const categoryId = uuidV7()
    const transactionId = uuidV7()
    const scope = { householdId: HOUSEHOLD, userId: USER_A, timeZone: TZ }
    const created = await h.sync(sync =>
      sync.push({
        ...scope,
        entries: [
          {
            entityType: 'budgetTransaction',
            entityId: transactionId,
            clientMutationId: uuidV7(),
            op: 'upsert',
            baseVersion: 0,
            patch: { date: TODAY, amount: 100_000, categoryId },
            clientUpdatedAt: NOW,
          },
        ],
      }),
    )
    expect(created.results[0]?._tag).toBe('applied')
    const close = () =>
      h.svc(s =>
        s.closeMonth(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'close',
          },
          NOW,
        ),
      )
    await expect(close()).rejects.toMatchObject({
      _tag: 'BudgetCategoryUnresolved',
      categoryId,
    })
    const category = await h.sync(sync =>
      sync.push({
        ...scope,
        entries: [
          {
            entityType: 'budgetCategory',
            entityId: categoryId,
            clientMutationId: uuidV7(),
            op: 'upsert',
            baseVersion: 0,
            patch: { name: 'حقوق', kind: 'income' },
            clientUpdatedAt: NOW,
          },
        ],
      }),
    )
    expect(category.results[0]?._tag).toBe('applied')
    expect((await close()).rows[0]).toMatchObject({ status: 'closed' })
    const deleted = await h.sync(sync =>
      sync.push({
        ...scope,
        entries: [
          {
            entityType: 'budgetCategory',
            entityId: categoryId,
            clientMutationId: uuidV7(),
            op: 'delete',
            baseVersion: 1,
            patch: {},
            clientUpdatedAt: NOW,
          },
        ],
      }),
    )
    expect(deleted.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetCategoryKindLocked',
    })
  })

  it('rolls back the month, revision and feed if the snapshot write changes no rows', async () => {
    const h = makeHarness()
    const groupId = uuidV7()
    seedGroup(h.db, { id: groupId, defaultAmount: 0, categoryIds: [] })
    seedGroupMonth(h.db, {
      groupId,
      monthKey: MONTH,
      allocation: 0,
      categoryIds: [],
    })
    h.db.prepare('UPDATE budget_group_months SET deleted_at = ?').run(NOW)
    await expect(
      h.svc(s =>
        s.closeMonth(
          viewer(),
          {
            monthKey: MONTH,
            expectedFingerprint: fingerprintOf(h.db, MONTH),
            clientMutationId: 'close',
          },
          NOW,
        ),
      ),
    ).rejects.toMatchObject({ _tag: 'BudgetMonthStale' })
    for (const table of [
      'budget_months',
      'budget_revisions',
      'change_feed',
      'applied_mutations',
    ]) {
      expect(
        h.db.prepare(`SELECT count(*) AS n FROM ${table}`).get(),
      ).toMatchObject({ n: 0 })
    }
  })
})
