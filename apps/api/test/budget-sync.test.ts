import { describe, expect, it } from 'vite-plus/test'
import { Effect, Layer } from 'effect'
import {
  type BudgetMonthKey,
  budgetMonthKeyOfDate,
  type SyncPullResponse,
  type SyncPushEntry,
  uuidV7,
} from '@tali/domain'
import { SyncService, SyncServiceLive } from '../src/sync-service.js'
import { NOW } from './fixtures/identities.js'
import { makeHarnessCore, type HarnessEnv } from './harness.js'

const HOUSEHOLD = 'household-a'
const USER_A = 'user-a'

const serviceLayer = ({ d1 }: HarnessEnv) =>
  SyncServiceLive.pipe(Layer.provide(d1))

const makeHarness = () => makeHarnessCore(serviceLayer)

type Harness = ReturnType<typeof makeHarness>

const pull = (
  harness: Harness,
  input: {
    readonly userId: string
    readonly householdId: string
    readonly cursor: number
  },
): Promise<SyncPullResponse> =>
  harness.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      return yield* sync.pull(input)
    }),
  )

const push = (
  harness: Harness,
  input: {
    readonly userId: string
    readonly householdId: string
    readonly entries: ReadonlyArray<SyncPushEntry>
  },
) =>
  harness.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      return yield* sync.push(input)
    }),
  )

const entry = (input: {
  readonly entityType:
    | 'budgetCategory'
    | 'budgetGroup'
    | 'budgetGroupMonth'
    | 'budgetTransaction'
    | 'budgetMonth'
    | 'savingsEntry'
    | 'savingsPot'
  readonly entityId: string
  readonly baseVersion: number
  readonly patch?: Record<string, unknown>
  readonly op?: 'upsert' | 'delete'
  readonly clientMutationId?: string
  readonly clientUpdatedAt?: string
}): SyncPushEntry => ({
  clientMutationId: input.clientMutationId ?? uuidV7(),
  entityType: input.entityType,
  entityId: input.entityId,
  baseVersion: input.baseVersion,
  op: input.op ?? 'upsert',
  patch: input.patch ?? {},
  clientUpdatedAt: input.clientUpdatedAt ?? NOW,
})

const seedClosedMonth = (
  db: Harness['db'],
  monthKey: string,
  status: 'open' | 'closed',
): void => {
  db.prepare(
    `INSERT INTO budget_months
      (id, type, month_key, status, closed_at, color, owner_id, household_id,
       visibility, created_at, updated_at, version)
     VALUES (?, 'budgetMonth', ?, ?, ?, NULL, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    uuidV7(),
    monthKey,
    status,
    status === 'closed' ? NOW : null,
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
}

const seedLeftoverEntry = (
  db: Harness['db'],
  input: {
    readonly potId: string
    readonly monthKey: string
    readonly groupId: string
  },
): string => {
  const id = uuidV7()
  db.prepare(
    `INSERT INTO savings_entries
      (id, type, pot_id, amount, kind, date, note, source_month_key,
       source_group_id, color, owner_id, household_id, visibility,
       created_at, updated_at, version)
     VALUES (?, 'savingsEntry', ?, 500000, 'deposit', '2026-10-20', NULL, ?,
             ?, NULL, ?, ?, 'shared', ?, ?, 1)`,
  ).run(
    id,
    input.potId,
    input.monthKey,
    input.groupId,
    USER_A,
    HOUSEHOLD,
    NOW,
    NOW,
  )
  return id
}

describe('budget sync guards', () => {
  it('applies a transaction in an open month and rejects one in a closed month', async () => {
    const h = makeHarness()
    const date = '2026-10-20'
    const monthKey = budgetMonthKeyOfDate(date) as BudgetMonthKey

    const open = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetTransaction',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            amount: 12_000,
            categoryId: uuidV7(),
            date,
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(open.results[0]).toMatchObject({
      _tag: 'applied',
      entityType: 'budgetTransaction',
      version: 1,
    })

    seedClosedMonth(h.db, monthKey, 'closed')
    const closed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetTransaction',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            amount: 8_000,
            categoryId: uuidV7(),
            date,
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(closed.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetMonthClosed',
    })
  })

  it('rejects client-authored budgetMonth writes and deletes', async () => {
    const h = makeHarness()
    const monthKey = budgetMonthKeyOfDate('2026-10-20') as BudgetMonthKey
    const monthId = uuidV7()

    const inserted = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetMonth',
          entityId: monthId,
          baseVersion: 0,
          patch: { monthKey, status: 'closed', createdAt: NOW },
        }),
      ],
    })
    expect(inserted.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetMonthServerOnly',
    })

    seedClosedMonth(h.db, monthKey, 'closed')
    const existingId = (
      h.db
        .prepare('SELECT id FROM budget_months WHERE month_key = ?')
        .get(monthKey) as {
        readonly id: string
      }
    ).id
    const deleted = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetMonth',
          entityId: existingId,
          baseVersion: 1,
          op: 'delete',
        }),
      ],
    })
    expect(deleted.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetMonthServerOnly',
    })
  })

  it('ignores client source fields and rejects edits/deletes of leftover entries', async () => {
    const h = makeHarness()
    const potId = uuidV7()
    const monthKey = budgetMonthKeyOfDate('2026-10-20') as BudgetMonthKey
    const groupId = uuidV7()

    const clientEntryId = uuidV7()
    const created = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: clientEntryId,
          baseVersion: 0,
          patch: {
            potId,
            amount: 50_000,
            kind: 'deposit',
            date: '2026-10-20',
            note: null,
            sourceMonthKey: monthKey,
            sourceGroupId: groupId,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(created.results[0]).toMatchObject({
      _tag: 'applied',
      entityType: 'savingsEntry',
      version: 1,
    })
    const pulled = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    const clientRow = pulled.items.find(row => row.entityId === clientEntryId)
    expect(clientRow?.data).toMatchObject({
      sourceMonthKey: null,
      sourceGroupId: null,
    })

    const leftoverId = seedLeftoverEntry(h.db, {
      potId,
      monthKey,
      groupId,
    })
    const edited = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: leftoverId,
          baseVersion: 1,
          patch: { amount: 1234 },
        }),
      ],
    })
    expect(edited.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetSettlementEntryReadOnly',
    })
    const deleted = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: leftoverId,
          baseVersion: 1,
          op: 'delete',
        }),
      ],
    })
    expect(deleted.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetSettlementEntryReadOnly',
    })
  })

  it('rejects future-dated transactions and savings entries', async () => {
    const h = makeHarness()
    const future = '2999-01-01'
    const transaction = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetTransaction',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            amount: 10_000,
            categoryId: uuidV7(),
            date: future,
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(transaction.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetFutureDate',
    })

    const savings = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            potId: uuidV7(),
            amount: 10_000,
            kind: 'deposit',
            date: future,
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(savings.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetFutureDate',
    })

    const today = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetTransaction',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            amount: 10_000,
            categoryId: uuidV7(),
            date: '2026-10-20',
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(today.results[0]).toMatchObject({ _tag: 'applied' })
  })

  it('locks a category kind once transactions reference it', async () => {
    const h = makeHarness()
    const categoryId = uuidV7()
    const created = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetCategory',
          entityId: categoryId,
          baseVersion: 0,
          patch: {
            name: 'خوراک',
            kind: 'expense',
            color: null,
            archivedAt: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(created.results[0]).toMatchObject({ _tag: 'applied' })

    const relabelled = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetCategory',
          entityId: categoryId,
          baseVersion: 1,
          patch: { kind: 'income' },
        }),
      ],
    })
    expect(relabelled.results[0]).toMatchObject({ _tag: 'applied', version: 2 })

    // A transaction referencing the now-income category locks the kind.
    h.db
      .prepare(
        `INSERT INTO budget_transactions
          (id, type, amount, category_id, card_id, date, note, color,
           owner_id, household_id, visibility, created_at, updated_at, version)
         VALUES (?, 'budgetTransaction', 1000, ?, NULL, '2026-10-20', NULL, NULL,
                 ?, ?, 'shared', ?, ?, 1)`,
      )
      .run(uuidV7(), categoryId, USER_A, HOUSEHOLD, NOW, NOW)

    const locked = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetCategory',
          entityId: categoryId,
          baseVersion: 2,
          patch: { kind: 'expense' },
        }),
      ],
    })
    expect(locked.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetCategoryKindLocked',
    })
  })

  it('enforces one expense group per category in templates and snapshots', async () => {
    const h = makeHarness()
    const expenseId = uuidV7()
    const incomeId = uuidV7()
    const missingId = uuidV7()
    for (const [id, kind] of [
      [expenseId, 'expense'],
      [incomeId, 'income'],
    ] as const) {
      h.db
        .prepare(
          `INSERT INTO budget_categories
            (id, type, name, kind, owner_id, household_id, visibility,
             created_at, updated_at, version)
           VALUES (?, 'budgetCategory', 'دسته', ?, ?, ?, 'shared', ?, ?, 1)`,
        )
        .run(id, kind, USER_A, HOUSEHOLD, NOW, NOW)
    }

    const groupA = uuidV7()
    const first = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetGroup',
          entityId: groupA,
          baseVersion: 0,
          patch: {
            name: 'گروه الف',
            color: null,
            defaultAmount: 100_000,
            categoryIds: [expenseId],
            archivedAt: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(first.results[0]).toMatchObject({ _tag: 'applied' })

    const duplicate = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetGroup',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            name: 'گروه ب',
            color: null,
            defaultAmount: 50_000,
            categoryIds: [expenseId],
            archivedAt: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(duplicate.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetCategoryInMultipleGroups',
    })

    const incomeGroup = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetGroup',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            name: 'درآمد',
            color: null,
            defaultAmount: 1_000,
            categoryIds: [incomeId],
            archivedAt: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(incomeGroup.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetCategoryInvalid',
    })

    const missingGroup = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'budgetGroup',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            name: 'گمشده',
            color: null,
            defaultAmount: 1_000,
            categoryIds: [missingId],
            archivedAt: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(missingGroup.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetCategoryInvalid',
    })

    const monthKey = budgetMonthKeyOfDate('2026-10-20') as BudgetMonthKey
    const snapshot = (groupId: string) =>
      entry({
        entityType: 'budgetGroupMonth',
        entityId: `${monthKey}:${groupId}`,
        baseVersion: 0,
        patch: {
          groupId,
          monthKey,
          name: 'ماه',
          color: null,
          allocation: 100_000,
          categoryIds: [expenseId],
          createdAt: NOW,
        },
      })
    const snapA = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [snapshot(groupA)],
    })
    expect(snapA.results[0]).toMatchObject({ _tag: 'applied' })

    const snapB = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [snapshot(uuidV7())],
    })
    expect(snapB.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'BudgetCategoryInMultipleGroups',
    })
  })

  it('prevents a savings pot balance from going negative', async () => {
    const h = makeHarness()
    const potId = uuidV7()
    const depositId = uuidV7()
    const withdrawalId = uuidV7()

    const overdrawn = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: withdrawalId,
          baseVersion: 0,
          patch: {
            potId,
            amount: 50_000,
            kind: 'withdrawal',
            date: '2026-10-20',
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(overdrawn.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'SavingsPotInsufficient',
    })

    const deposit = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: depositId,
          baseVersion: 0,
          patch: {
            potId,
            amount: 50_000,
            kind: 'deposit',
            date: '2026-10-20',
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(deposit.results[0]).toMatchObject({ _tag: 'applied' })

    const withdrawal = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: withdrawalId,
          baseVersion: 0,
          patch: {
            potId,
            amount: 20_000,
            kind: 'withdrawal',
            date: '2026-10-20',
            note: null,
            createdAt: NOW,
          },
        }),
      ],
    })
    expect(withdrawal.results[0]).toMatchObject({ _tag: 'applied' })

    const deleteDeposit = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'savingsEntry',
          entityId: depositId,
          baseVersion: 1,
          op: 'delete',
        }),
      ],
    })
    expect(deleteDeposit.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'SavingsPotInsufficient',
    })
  })
})

describe('offline budget batches', () => {
  const scope = { householdId: HOUSEHOLD, userId: USER_A }
  const date = '2026-10-20'
  const otherDate = '2026-09-10'
  const transaction = (day: string) =>
    entry({
      entityType: 'budgetTransaction',
      entityId: uuidV7(),
      baseVersion: 0,
      patch: { amount: 12_000, categoryId: uuidV7(), date: day, note: null },
    })

  it.each([1, 50, 200])(
    'checks all affected months once for %i expenses and replays without writes',
    async size => {
      const h = makeHarness()
      const entries = Array.from({ length: size }, (_, i) =>
        transaction(i % 2 === 0 ? date : otherDate),
      )
      const result = await push(h, { ...scope, entries })
      expect(result.results.every(row => row._tag === 'applied')).toBe(true)
      expect(
        h.fake.executedSql.filter(sql => sql.includes('FROM budget_months')),
      ).toHaveLength(1)
      expect(h.fake.batchStatementCounts).toEqual([size * 3 + 1])
      expect(h.fake.statementCalls - (size * 3 + 1)).toBeLessThanOrEqual(14)
      const replay = await push(h, { ...scope, entries })
      expect(replay.results.every(row => row._tag === 'alreadyApplied')).toBe(
        true,
      )
      expect(h.fake.batchCalls).toBe(1)
    },
  )

  it('refuses moves out of and into closed months, including the default date of a create', async () => {
    const h = makeHarness()
    const a = transaction(date)
    const b = transaction(otherDate)
    await push(h, { ...scope, entries: [a, b] })
    seedClosedMonth(h.db, budgetMonthKeyOfDate(date), 'closed')
    const result = await push(h, {
      ...scope,
      entries: [
        entry({
          entityType: 'budgetTransaction',
          entityId: a.entityId,
          baseVersion: 1,
          patch: { date: otherDate },
        }),
        entry({
          entityType: 'budgetTransaction',
          entityId: b.entityId,
          baseVersion: 1,
          patch: { date },
        }),
        entry({
          entityType: 'budgetTransaction',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: { amount: 200, categoryId: uuidV7() },
        }),
        transaction(otherDate),
      ],
    })
    expect(result.results).toMatchObject([
      { code: 'BudgetMonthClosed' },
      { code: 'BudgetMonthClosed' },
      { code: 'BudgetMonthClosed' },
      { _tag: 'applied' },
    ])
  })

  it('resolves categories, groups and pot balances within the same push', async () => {
    const h = makeHarness()
    const categoryId = uuidV7()
    const potId = uuidV7()
    const group = () =>
      entry({
        entityType: 'budgetGroup',
        entityId: uuidV7(),
        baseVersion: 0,
        patch: { name: 'خرید', categoryIds: [categoryId], defaultAmount: 100 },
      })
    const savings = (kind: string, amount: number) =>
      entry({
        entityType: 'savingsEntry',
        entityId: uuidV7(),
        baseVersion: 0,
        patch: { potId, date, kind, amount },
      })
    const result = await push(h, {
      ...scope,
      entries: [
        entry({
          entityType: 'budgetCategory',
          entityId: categoryId,
          baseVersion: 0,
          patch: { name: 'غذا', kind: 'expense' },
        }),
        group(),
        group(),
        savings('deposit', 100),
        savings('withdrawal', 90),
        savings('withdrawal', 20),
      ],
    })
    expect(result.results).toMatchObject([
      { _tag: 'applied' },
      { _tag: 'applied' },
      { code: 'BudgetCategoryInMultipleGroups' },
      { _tag: 'applied' },
      { _tag: 'applied' },
      { code: 'SavingsPotInsufficient' },
    ])
    expect(
      h.fake.executedSql.filter(sql =>
        sql.includes('FROM savings_entries WHERE household_id'),
      ),
    ).toHaveLength(1)
  })
})
