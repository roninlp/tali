import 'fake-indexeddb/auto'
import { Schema } from 'effect'
import { describe, expect, it } from 'vite-plus/test'

import {
  BudgetGroupId,
  BudgetLeftoverPending,
  BudgetMonthClosed,
  BudgetMonthNotClosed,
  BudgetMonthStale,
  BudgetNoLeftover,
  BudgetPotInsufficient,
  BudgetSettlementRow,
  SavingsPotId,
  budgetGroupMonthIdOf,
  budgetMonthFingerprint,
  budgetMonthRange,
  uuidV7,
} from '@tali/domain'
import { openLocalStore } from '@tali/sync-client'
import type { LocalStore, MirrorRecord } from '@tali/sync-client'

import {
  BudgetCategoryRow,
  BudgetGroupMonthRow,
  BudgetGroupRow,
  BudgetMonthRow,
  BudgetTransactionRow,
  SavingsEntryRow,
  budgetCardRowsFromMirror,
  budgetCategoryRowsFromMirror,
  budgetGroupById,
  budgetGroupMonthRowsFromMirror,
  budgetGroupRowsFromMirror,
  budgetMonthFingerprintOf,
  budgetMonthRowsFromMirror,
  budgetMonthTitle,
  budgetTransactionMonthKey,
  budgetTransactionRowsFromMirror,
  buildBudgetMonthView,
  currentBudgetMonthKey,
  moneyLabel,
  savingsEntryRowsFromMirror,
  savingsPotBalance,
  savingsPotRowsFromMirror,
  todayLocalDate,
  toBudgetCategoryRow,
} from './budget-model'
import {
  adoptBudgetSettlementRows,
  budgetSettlementErrorMessage,
} from './lib/budget-settlement'
import {
  createBudgetCardInMirror,
  createBudgetCategoryInMirror,
  createBudgetGroupInMirror,
  createBudgetTransactionInMirror,
  createSavingsEntryInMirror,
  createSavingsPotInMirror,
  deleteBudgetTransactionInMirror,
  deleteSavingsEntryInMirror,
  resetBudgetMonthAllocationInMirror,
  setBudgetMonthAllocationInMirror,
  setBudgetCategoryArchivedInMirror,
  syncMonthSnapshotsInMirror,
  updateBudgetCategoryInMirror,
  updateBudgetGroupInMirror,
  updateBudgetTransactionInMirror,
} from './lib/budget-writes'

/**
 * The budget read model, write helpers and settlement seam.
 *
 * All expectations use fixed instants/dates so the Jalali month and week
 * boundaries are pinned: 1404-01 runs 2025-03-21 (Friday) through 2025-04-20
 * (Sunday), 31 days.
 */

const NOW = '2025-03-21T10:00:00.000Z'
const MONTH_KEY = '1404-01'

const mirrorRecord = (
  entityType: MirrorRecord['entityType'],
  entityId: string,
  data: MirrorRecord['data'],
  overrides: Partial<MirrorRecord> = {},
): MirrorRecord => ({
  entityType,
  entityId,
  version: 1,
  updatedAt: '2025-03-25T10:00:00.000Z',
  deletedAt: null,
  data,
  ...overrides,
})

const categoryRow = (
  overrides: Partial<BudgetCategoryRow> = {},
): BudgetCategoryRow =>
  BudgetCategoryRow.make({
    id: 'cat-default',
    name: 'دسته',
    kind: 'expense',
    color: null,
    archivedAt: null,
    createdAt: '2025-03-01T08:00:00.000Z',
    updatedAt: '2025-03-01T08:00:00.000Z',
    version: 1,
    hasSyncError: false,
    ...overrides,
  })

const groupRow = (overrides: Partial<BudgetGroupRow> = {}): BudgetGroupRow =>
  BudgetGroupRow.make({
    id: 'group-default',
    name: 'گروه',
    color: null,
    defaultAmount: 0,
    categoryIds: [],
    archivedAt: null,
    updatedAt: '2025-03-01T08:00:00.000Z',
    version: 1,
    hasSyncError: false,
    ...overrides,
  })

const groupMonthRow = (
  overrides: Partial<BudgetGroupMonthRow> = {},
): BudgetGroupMonthRow =>
  BudgetGroupMonthRow.make({
    id: '1404-01:group-default',
    groupId: 'group-default',
    monthKey: MONTH_KEY,
    name: 'گروه',
    color: null,
    allocation: 0,
    categoryIds: [],
    updatedAt: '2025-03-01T08:00:00.000Z',
    version: 1,
    hasSyncError: false,
    ...overrides,
  })

const monthRow = (overrides: Partial<BudgetMonthRow> = {}): BudgetMonthRow =>
  BudgetMonthRow.make({
    id: 'month-default',
    monthKey: MONTH_KEY,
    status: 'open',
    closedAt: null,
    updatedAt: '2025-03-01T08:00:00.000Z',
    version: 1,
    ...overrides,
  })

const transactionRow = (
  overrides: Partial<BudgetTransactionRow> = {},
): BudgetTransactionRow =>
  BudgetTransactionRow.make({
    id: 'tx-default',
    amount: 1_000,
    categoryId: 'cat-default',
    cardId: null,
    date: '2025-03-21',
    note: null,
    updatedAt: '2025-03-21T08:00:00.000Z',
    version: 1,
    hasSyncError: false,
    ...overrides,
  })

const savingsEntryRow = (
  overrides: Partial<SavingsEntryRow> = {},
): SavingsEntryRow =>
  SavingsEntryRow.make({
    id: 'entry-default',
    potId: 'pot-default',
    amount: 1_000,
    kind: 'deposit',
    date: '2025-03-21',
    note: null,
    sourceMonthKey: null,
    sourceGroupId: null,
    updatedAt: '2025-03-21T08:00:00.000Z',
    version: 1,
    hasSyncError: false,
    ...overrides,
  })

const withStore = async (
  run: (store: LocalStore) => Promise<void>,
): Promise<void> => {
  const store = await openLocalStore(`budget-${uuidV7()}`)

  try {
    await run(store)
  } finally {
    store.close()
  }
}

describe('budget mirror projections', () => {
  it('projects rows from raw and JSON-encoded mirror fields', () => {
    const category = toBudgetCategoryRow(
      mirrorRecord('budgetCategory', 'cat-1', {
        name: 'حقوق',
        kind: 'income',
        color: '#2e9d57',
        archivedAt: null,
        createdAt: '2025-03-01T08:00:00.000Z',
      }),
    )

    expect(category).toMatchObject({
      id: 'cat-1',
      name: 'حقوق',
      kind: 'income',
      color: '#2e9d57',
      archivedAt: null,
      createdAt: '2025-03-01T08:00:00.000Z',
      version: 1,
      hasSyncError: false,
    })

    const groups = budgetGroupRowsFromMirror([
      mirrorRecord('budgetGroup', 'group-1', {
        name: 'خواروبار',
        defaultAmount: 20_000_000,
        categoryIds: JSON.stringify(['cat-1', 'cat-2']),
        archivedAt: null,
        color: null,
      }),
      mirrorRecord(
        'budgetGroup',
        'group-malformed',
        {
          name: 'خراب',
          defaultAmount: 'lots',
          categoryIds: '{not-json',
          kind: 'ignored',
        },
        {
          syncError: {
            code: 'Conflict',
            message: 'conflict',
            at: '2025-03-25T10:00:00.000Z',
            clientMutationId: 'mutation-1',
          },
        },
      ),
    ])

    expect(groups[0]).toMatchObject({
      id: 'group-1',
      defaultAmount: 20_000_000,
      categoryIds: ['cat-1', 'cat-2'],
    })
    expect(groups[1]).toMatchObject({
      id: 'group-malformed',
      defaultAmount: 0,
      categoryIds: [],
      hasSyncError: true,
    })

    const [snapshot] = budgetGroupMonthRowsFromMirror([
      mirrorRecord('budgetGroupMonth', '1404-01:group-1', {
        groupId: 'group-1',
        monthKey: MONTH_KEY,
        name: 'خواروبار',
        allocation: 18_000_000,
        categoryIds: JSON.stringify(['cat-1']),
      }),
    ])

    expect(snapshot).toMatchObject({
      id: '1404-01:group-1',
      groupId: 'group-1',
      monthKey: MONTH_KEY,
      allocation: 18_000_000,
      categoryIds: ['cat-1'],
    })

    expect(
      budgetMonthRowsFromMirror([
        mirrorRecord('budgetMonth', 'month-1', {
          monthKey: MONTH_KEY,
          status: 'closed',
          closedAt: '2025-04-21T00:00:00.000Z',
        }),
      ]),
    ).toEqual([
      {
        id: 'month-1',
        monthKey: MONTH_KEY,
        status: 'closed',
        closedAt: '2025-04-21T00:00:00.000Z',
        updatedAt: '2025-03-25T10:00:00.000Z',
        version: 1,
      },
    ])

    const [transaction] = budgetTransactionRowsFromMirror([
      mirrorRecord('budgetTransaction', 'tx-1', {
        amount: 4_000_000,
        categoryId: 'cat-1',
        cardId: 'card-1',
        date: '2025-03-22',
        note: 'هفتگی',
      }),
    ])

    expect(transaction).toMatchObject({
      id: 'tx-1',
      amount: 4_000_000,
      categoryId: 'cat-1',
      cardId: 'card-1',
      date: '2025-03-22',
      note: 'هفتگی',
    })

    expect(
      budgetCategoryRowsFromMirror([
        mirrorRecord('budgetCategory', 'cat-2', {
          name: 'هدیه',
          kind: 'not-a-kind',
          createdAt: '2025-03-01T08:00:00.000Z',
        }),
      ]),
    ).toEqual([])

    expect(
      budgetCardRowsFromMirror([
        mirrorRecord('budgetCard', 'card-1', {
          name: 'ملی',
          color: '#0369a1',
          archivedAt: null,
        }),
      ]),
    ).toEqual([
      expect.objectContaining({
        id: 'card-1',
        name: 'ملی',
        color: '#0369a1',
      }),
    ])

    expect(
      savingsPotRowsFromMirror([
        mirrorRecord('savingsPot', 'pot-1', {
          name: 'سفر',
          color: null,
          archivedAt: null,
        }),
      ]),
    ).toEqual([
      expect.objectContaining({
        id: 'pot-1',
        name: 'سفر',
      }),
    ])

    expect(
      savingsEntryRowsFromMirror([
        mirrorRecord('savingsEntry', 'entry-1', {
          potId: 'pot-1',
          amount: 5_000_000,
          kind: 'withdrawal',
          date: '2025-03-26',
          note: null,
          sourceMonthKey: MONTH_KEY,
          sourceGroupId: 'group-1',
        }),
      ]),
    ).toEqual([
      expect.objectContaining({
        id: 'entry-1',
        potId: 'pot-1',
        amount: 5_000_000,
        kind: 'withdrawal',
        sourceMonthKey: MONTH_KEY,
        sourceGroupId: 'group-1',
      }),
    ])
  })
})

describe('budget copy and date helpers', () => {
  it('formats money with grouping and localizes digits', () => {
    expect(moneyLabel(20_000_000, 'persian')).toBe('۲۰,۰۰۰,۰۰۰ تومان')
    expect(moneyLabel(20_000_000, 'latin')).toBe('20,000,000 تومان')
    expect(moneyLabel(0, 'persian')).toBe('۰ تومان')
  })

  it('titles a Jalali month key', () => {
    expect(budgetMonthTitle('1404-01', 'persian')).toBe('فروردین ۱۴۰۴')
    expect(budgetMonthTitle('1404-12', 'latin')).toBe('اسفند 1404')
    expect(budgetMonthTitle('bad', 'latin')).toBe('bad')
  })

  it('derives the current month and local date in the user zone', () => {
    expect(
      currentBudgetMonthKey(
        Date.parse('2025-03-20T19:00:00.000Z'),
        'Asia/Tehran',
      ),
    ).toBe('1403-12')
    expect(
      currentBudgetMonthKey(
        Date.parse('2025-03-20T20:30:00.000Z'),
        'Asia/Tehran',
      ),
    ).toBe('1404-01')

    expect(
      todayLocalDate(Date.parse('2025-03-20T20:30:00.000Z'), 'Asia/Tehran'),
    ).toBe('2025-03-21')
    expect(todayLocalDate(Date.parse('2025-03-20T20:30:00.000Z'), 'UTC')).toBe(
      '2025-03-20',
    )
  })

  it('maps a transaction date to its month and guards bad dates', () => {
    expect(budgetTransactionMonthKey({ date: '2025-03-21' })).toBe('1404-01')
    expect(budgetTransactionMonthKey({ date: '2025-03-20' })).toBe('1403-12')
    expect(budgetTransactionMonthKey({ date: 'not-a-date' })).toBeNull()
  })

  it('computes a pot balance from deposits and withdrawals', () => {
    const entries = [
      savingsEntryRow({
        id: 'e1',
        potId: 'pot-1',
        kind: 'deposit',
        amount: 5_000_000,
      }),
      savingsEntryRow({
        id: 'e2',
        potId: 'pot-1',
        kind: 'withdrawal',
        amount: 2_000_000,
      }),
      savingsEntryRow({
        id: 'e3',
        potId: 'pot-1',
        kind: 'deposit',
        amount: 1_000_000,
      }),
      savingsEntryRow({
        id: 'e4',
        potId: 'pot-2',
        kind: 'deposit',
        amount: 99_000_000,
      }),
    ]

    expect(savingsPotBalance('pot-1', entries)).toBe(4_000_000)
    expect(savingsPotBalance('pot-missing', entries)).toBe(0)
  })
})

describe('buildBudgetMonthView', () => {
  const categories = [
    categoryRow({ id: 'cat-food', name: 'خوراک', color: '#2e9d57' }),
    categoryRow({ id: 'cat-rent', name: 'اجاره' }),
    categoryRow({ id: 'cat-gift', name: 'هدیه' }),
    categoryRow({ id: 'cat-salary', name: 'حقوق', kind: 'income' }),
  ]

  const groups = [
    groupRow({
      id: 'group-groceries',
      name: 'خرید خواروبار',
      color: '#2e9d57',
      defaultAmount: 20_000_000,
      categoryIds: ['cat-food'],
    }),
    groupRow({
      id: 'group-rent',
      name: 'اجاره',
      defaultAmount: 10_000_000,
      categoryIds: ['cat-rent'],
    }),
    groupRow({
      id: 'group-transport',
      name: 'حمل‌ونقل',
      defaultAmount: 3_000_000,
    }),
    groupRow({
      id: 'group-archived',
      name: 'بایگانی‌شده',
      defaultAmount: 9_000_000,
      archivedAt: '2025-01-01T00:00:00.000Z',
    }),
  ]

  const groupMonths = [
    groupMonthRow({
      id: '1404-01:group-rent',
      groupId: 'group-rent',
      monthKey: MONTH_KEY,
      name: 'اجاره',
      allocation: 12_000_000,
      categoryIds: ['cat-rent'],
    }),
    groupMonthRow({
      id: '1404-02:group-groceries',
      groupId: 'group-groceries',
      monthKey: '1404-02',
      name: 'خرید خواروبار',
      allocation: 99_000_000,
      categoryIds: ['cat-food'],
    }),
  ]

  const transactions = [
    transactionRow({
      id: 'tx-food-1',
      amount: 4_000_000,
      categoryId: 'cat-food',
      date: '2025-03-22',
    }),
    transactionRow({
      id: 'tx-food-2',
      amount: 3_000_000,
      categoryId: 'cat-food',
      date: '2025-03-30',
    }),
    transactionRow({
      id: 'tx-food-3',
      amount: 2_000_000,
      categoryId: 'cat-food',
      date: '2025-04-15',
    }),
    transactionRow({
      id: 'tx-rent',
      amount: 13_000_000,
      categoryId: 'cat-rent',
      date: '2025-04-01',
    }),
    transactionRow({
      id: 'tx-gift',
      amount: 1_000_000,
      categoryId: 'cat-gift',
      date: '2025-04-03',
    }),
    transactionRow({
      id: 'tx-salary',
      amount: 50_000_000,
      categoryId: 'cat-salary',
      date: '2025-03-25',
    }),
    transactionRow({
      id: 'tx-next-month',
      amount: 999_000,
      categoryId: 'cat-food',
      date: '2025-04-21',
    }),
  ]

  const savingsEntries = [
    savingsEntryRow({
      id: 'entry-leftover',
      potId: 'pot-trip',
      amount: 11_000_000,
      kind: 'deposit',
      date: '2025-04-20',
      sourceMonthKey: MONTH_KEY,
      sourceGroupId: 'group-groceries',
    }),
    savingsEntryRow({
      id: 'entry-manual',
      potId: 'pot-trip',
      amount: 2_000_000,
      kind: 'deposit',
      date: '2025-03-24',
    }),
  ]

  const buildView = (overrides = {}) =>
    buildBudgetMonthView({
      monthKey: MONTH_KEY,
      weekStart: 'saturday',
      groups,
      groupMonths,
      categories,
      transactions,
      savingsEntries,
      month: undefined,
      ...overrides,
    })

  it('keeps unclassified transactions visible without counting them as spending', () => {
    const rows = [transactionRow({ categoryId: 'offline' })]
    const before = buildView({ transactions: rows })
    expect(before.transactions).toEqual(rows)
    expect(before.unresolvedCount).toBe(1)
    expect(before.totals).toMatchObject({ expense: 0, income: 0 })
    expect(before.weeklyTotals.every(row => row.spent === 0)).toBe(true)

    const after = buildView({
      transactions: rows,
      categories: [categoryRow({ id: 'offline', kind: 'income' })],
    })

    expect(after.transactions).toBe(before.transactions)
    expect(after.unresolvedCount).toBe(0)
    expect(after.totals).toMatchObject({ expense: 0, income: 1000 })
    expect(
      buildView({ transactions: rows, monthKey: '1404-02' }).transactions,
    ).toHaveLength(0)
  })

  it('builds group budgets, week quotas, breakdown and totals for a month', () => {
    const view = buildView()

    expect(view.range).toEqual({
      start: '2025-03-21',
      end: '2025-04-20',
      daysInMonth: 31,
    })
    expect(view.status).toBe('open')
    expect(view.closedAt).toBeNull()

    // The archived group has no snapshot for this month, so it is skipped.
    expect(view.groups.map(group => group.groupId)).toEqual([
      'group-rent',
      'group-groceries',
      'group-transport',
    ])

    const groceries = budgetGroupById(view, 'group-groceries')!
    expect(groceries.allocation).toBe(20_000_000)
    expect(groceries.spent).toBe(9_000_000)
    expect(groceries.remaining).toBe(11_000_000)
    expect(groceries.overBudget).toBe(false)
    expect(groceries.leftoverMoved).toBe(true)
    expect(groceries.leftoverEntryId).toBe('entry-leftover')
    expect(groceries.weeks.map(week => week.daysInMonth)).toEqual([
      1, 7, 7, 7, 7, 2,
    ])
    expect(groceries.weeks[0]).toMatchObject({
      start: '2025-03-21',
      end: '2025-03-21',
      quota: 645_161,
      spent: 0,
      remaining: 645_161,
      overBudget: false,
    })
    expect(groceries.weeks[1]).toMatchObject({
      start: '2025-03-22',
      end: '2025-03-28',
      quota: 4_516_129,
      spent: 4_000_000,
      remaining: 516_129,
    })
    expect(groceries.weeks[2]).toMatchObject({
      start: '2025-03-29',
      end: '2025-04-04',
      quota: 4_516_129,
      spent: 3_000_000,
      remaining: 1_516_129,
    })
    expect(groceries.weeks[4]).toMatchObject({
      start: '2025-04-12',
      end: '2025-04-18',
      quota: 4_516_129,
      spent: 2_000_000,
      remaining: 2_516_129,
    })
    expect(groceries.weeks[5]).toMatchObject({
      start: '2025-04-19',
      end: '2025-04-20',
      quota: 1_290_323,
      spent: 0,
    })

    const rent = budgetGroupById(view, 'group-rent')!
    expect(rent.allocation).toBe(12_000_000)
    expect(rent.spent).toBe(13_000_000)
    expect(rent.remaining).toBe(-1_000_000)
    expect(rent.overBudget).toBe(true)
    expect(rent.leftoverMoved).toBe(false)
    expect(rent.weeks[2]).toMatchObject({
      quota: 2_709_677,
      spent: 13_000_000,
      overBudget: true,
    })

    const transport = budgetGroupById(view, 'group-transport')!
    expect(transport.allocation).toBe(3_000_000)
    expect(transport.spent).toBe(0)
    expect(transport.remaining).toBe(3_000_000)

    expect(
      view.categoryBreakdown.map(item => ({
        categoryId: item.categoryId,
        spent: item.spent,
        groupId: item.groupId,
        isBudgeted: item.isBudgeted,
      })),
    ).toEqual([
      {
        categoryId: 'cat-rent',
        spent: 13_000_000,
        groupId: 'group-rent',
        isBudgeted: true,
      },
      {
        categoryId: 'cat-food',
        spent: 9_000_000,
        groupId: 'group-groceries',
        isBudgeted: true,
      },
      {
        categoryId: 'cat-gift',
        spent: 1_000_000,
        groupId: null,
        isBudgeted: false,
      },
    ])
    expect(view.categoryBreakdown[1]?.name).toBe('خوراک')
    expect(view.categoryBreakdown[1]?.color).toBe('#2e9d57')

    expect(view.weeklyTotals).toHaveLength(6)
    expect(view.weeklyTotals[0]).toMatchObject({
      start: '2025-03-21',
      end: '2025-03-21',
      daysInMonth: 1,
      quota: 1_129_032,
      spent: 0,
      overBudget: false,
    })
    expect(view.weeklyTotals[1]).toMatchObject({
      start: '2025-03-22',
      end: '2025-03-28',
      quota: 7_903_225,
      spent: 4_000_000,
      overBudget: false,
    })
    expect(view.weeklyTotals[2]).toMatchObject({
      quota: 7_903_225,
      spent: 17_000_000,
      overBudget: true,
    })
    expect(view.weeklyTotals[5]).toMatchObject({
      start: '2025-04-19',
      end: '2025-04-20',
      quota: 2_258_065,
      spent: 0,
    })

    expect(view.totals).toEqual({
      allocated: 35_000_000,
      spent: 23_000_000,
      remaining: 12_000_000,
      income: 50_000_000,
      expense: 23_000_000,
      net: 27_000_000,
    })

    expect(view.pendingLeftoverGroups.map(group => group.groupId)).toEqual([
      'group-transport',
    ])
    expect(view.hasPendingLeftovers).toBe(true)
    expect(view.overspentGroups.map(group => group.groupId)).toEqual([
      'group-rent',
    ])
  })

  it('uses live snapshots for archived groups and suppresses pending leftovers when closed', () => {
    const view = buildBudgetMonthView({
      monthKey: MONTH_KEY,
      weekStart: 'saturday',
      groups: [
        groupRow({
          id: 'group-live',
          defaultAmount: 5_000_000,
          categoryIds: [],
        }),
        groupRow({
          id: 'group-archived-missing',
          defaultAmount: 7_000_000,
          archivedAt: '2025-01-01T00:00:00.000Z',
        }),
        groupRow({
          id: 'group-archived-snapshot',
          defaultAmount: 9_000_000,
          archivedAt: '2025-01-01T00:00:00.000Z',
        }),
      ],
      groupMonths: [
        groupMonthRow({
          id: '1404-01:group-archived-snapshot',
          groupId: 'group-archived-snapshot',
          monthKey: MONTH_KEY,
          name: 'بایگانی با سهمیه',
          allocation: 2_000_000,
        }),
      ],
      categories: [],
      transactions: [],
      savingsEntries: [],
      month: monthRow({
        status: 'closed',
        closedAt: '2025-04-21T00:00:00.000Z',
      }),
    })

    expect(view.status).toBe('closed')
    expect(view.closedAt).toBe('2025-04-21T00:00:00.000Z')
    expect(view.groups.map(group => group.groupId)).toEqual([
      'group-archived-snapshot',
      'group-live',
    ])
    expect(budgetGroupById(view, 'group-live')?.allocation).toBe(5_000_000)
    expect(budgetGroupById(view, 'group-archived-snapshot')?.allocation).toBe(
      2_000_000,
    )
    expect(budgetGroupById(view, 'group-archived-missing')).toBeUndefined()

    // Live groups with leftover still appear, but a closed month cannot move.
    expect(view.pendingLeftoverGroups).toEqual([])
    expect(view.hasPendingLeftovers).toBe(false)
    expect(view.totals.remaining).toBe(7_000_000)
  })

  it('requires the leftover move to match what is still remaining', () => {
    const input = {
      monthKey: MONTH_KEY,
      weekStart: 'saturday' as const,
      groups: [
        groupRow({
          id: 'group-1',
          defaultAmount: 10_000,
          categoryIds: ['cat-1'],
        }),
      ],
      groupMonths: [],
      categories: [categoryRow({ id: 'cat-1', kind: 'expense' as const })],
      transactions: [
        transactionRow({
          id: 'tx-1',
          amount: 4_000,
          categoryId: 'cat-1',
          date: '2025-03-22',
        }),
      ],
      savingsEntries: [
        savingsEntryRow({
          id: 'entry-1',
          potId: 'pot-1',
          amount: 5_000,
          kind: 'deposit',
          date: '2025-04-01',
          sourceMonthKey: MONTH_KEY,
          sourceGroupId: 'group-1',
        }),
      ],
      month: monthRow({ status: 'open' }),
    }

    const stale = buildBudgetMonthView(input)
    const staleGroup = stale.groups[0]!
    expect(staleGroup.remaining).toBe(6_000)
    expect(staleGroup.leftoverAmount).toBe(5_000)
    expect(staleGroup.leftoverMoved).toBe(false)
    expect(stale.pendingLeftoverGroups.map(group => group.groupId)).toEqual([
      'group-1',
    ])

    const matching = buildBudgetMonthView({
      ...input,
      savingsEntries: input.savingsEntries.map(entry => ({
        ...entry,
        amount: 6_000,
      })),
    })

    expect(matching.groups[0]).toMatchObject({
      leftoverAmount: 6_000,
      leftoverMoved: true,
    })
    expect(matching.pendingLeftoverGroups).toEqual([])

    const overspent = buildBudgetMonthView({
      ...input,
      transactions: [
        transactionRow({
          id: 'tx-2',
          amount: 12_000,
          categoryId: 'cat-1',
          date: '2025-03-22',
        }),
      ],
    })

    const overspentGroup = overspent.groups[0]!
    expect(overspentGroup.remaining).toBe(-2_000)
    expect(overspentGroup.leftoverMoved).toBe(false)
    expect(overspent.pendingLeftoverGroups.map(group => group.groupId)).toEqual(
      ['group-1'],
    )
  })
})

describe('budgetMonthFingerprintOf', () => {
  const source = () => ({
    monthKey: MONTH_KEY,
    categories: [
      categoryRow({ id: 'cat-food', name: 'خوراک', kind: 'expense' }),
      categoryRow({ id: 'cat-salary', name: 'حقوق', kind: 'income' }),
    ],
    groups: [
      groupRow({
        id: 'group-groceries',
        name: 'خواروبار',
        defaultAmount: 20_000_000,
        categoryIds: ['cat-food'],
      }),
      groupRow({
        id: 'group-archived',
        name: 'قدیمی',
        defaultAmount: 1_000_000,
        archivedAt: '2025-01-01T00:00:00.000Z',
      }),
    ],
    groupMonths: [
      groupMonthRow({
        id: '1404-01:group-groceries',
        groupId: 'group-groceries',
        monthKey: MONTH_KEY,
        name: 'خواروبار',
        allocation: 20_000_000,
        categoryIds: ['cat-food'],
      }),
      groupMonthRow({
        id: '1404-02:group-groceries',
        groupId: 'group-groceries',
        monthKey: '1404-02',
        name: 'خواروبار',
        allocation: 21_000_000,
        categoryIds: ['cat-food'],
      }),
    ],
    transactions: [
      transactionRow({
        id: 'tx-food',
        amount: 4_000_000,
        categoryId: 'cat-food',
        date: '2025-03-22',
      }),
      transactionRow({
        id: 'tx-salary',
        amount: 50_000_000,
        categoryId: 'cat-salary',
        date: '2025-03-25',
      }),
    ],
    savingsEntries: [
      savingsEntryRow({
        id: 'entry-leftover',
        potId: 'pot-trip',
        amount: 11_000_000,
        kind: 'deposit',
        sourceMonthKey: MONTH_KEY,
        sourceGroupId: 'group-groceries',
        date: '2025-04-20',
      }),
      savingsEntryRow({
        id: 'entry-manual',
        potId: 'pot-trip',
        amount: 2_000_000,
        kind: 'deposit',
        date: '2025-03-24',
      }),
    ],
    month: monthRow({ status: 'open', closedAt: null }),
  })

  it('matches the domain fingerprint over the same live rows', () => {
    const input = source()
    const range = budgetMonthRange(MONTH_KEY)

    const expected = budgetMonthFingerprint({
      monthKey: MONTH_KEY,
      status: 'open',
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
        .filter(row => row.monthKey === MONTH_KEY)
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
        .filter(row => row.sourceMonthKey === MONTH_KEY)
        .map(row => ({
          id: row.id,
          potId: row.potId,
          amount: row.amount,
          kind: row.kind,
          date: row.date,
          sourceMonthKey: row.sourceMonthKey,
          sourceGroupId: row.sourceGroupId,
        })),
    })

    expect(budgetMonthFingerprintOf(input)).toBe(expected)
  })

  it('changes when a row inside the month changes and ignores outside rows', () => {
    const base = budgetMonthFingerprintOf(source())

    const nextMonthOnly = {
      ...source(),
      transactions: [
        ...source().transactions,
        transactionRow({
          id: 'tx-next-month',
          amount: 5_000,
          categoryId: 'cat-food',
          date: '2025-04-21',
        }),
      ],
    }

    expect(budgetMonthFingerprintOf(nextMonthOnly)).toBe(base)

    const manualEntryOnly = {
      ...source(),
      savingsEntries: [
        ...source().savingsEntries,
        savingsEntryRow({
          id: 'entry-other',
          potId: 'pot-trip',
          amount: 9_000,
          sourceMonthKey: null,
        }),
      ],
    }

    expect(budgetMonthFingerprintOf(manualEntryOnly)).toBe(base)

    const transactionChanged = {
      ...source(),
      transactions: source().transactions.map(transaction =>
        transaction.id === 'tx-food'
          ? { ...transaction, amount: 4_500_000 }
          : transaction,
      ),
    }

    expect(budgetMonthFingerprintOf(transactionChanged)).not.toBe(base)

    const groupChanged = {
      ...source(),
      groups: source().groups.map(group =>
        group.id === 'group-archived'
          ? { ...group, defaultAmount: 2_000_000 }
          : group,
      ),
    }

    expect(budgetMonthFingerprintOf(groupChanged)).not.toBe(base)

    const snapshotChanged = {
      ...source(),
      groupMonths: source().groupMonths.map(row =>
        row.monthKey === MONTH_KEY ? { ...row, allocation: 19_000_000 } : row,
      ),
    }

    expect(budgetMonthFingerprintOf(snapshotChanged)).not.toBe(base)

    const leftoverChanged = {
      ...source(),
      savingsEntries: source().savingsEntries.map(entry =>
        entry.id === 'entry-leftover' ? { ...entry, amount: 2_000_000 } : entry,
      ),
    }

    expect(budgetMonthFingerprintOf(leftoverChanged)).not.toBe(base)

    const statusChanged = {
      ...source(),
      month: monthRow({
        status: 'closed',
        closedAt: '2025-04-21T00:00:00.000Z',
      }),
    }

    expect(budgetMonthFingerprintOf(statusChanged)).not.toBe(base)
  })

  it('changes when a category kind changes', () => {
    const base = budgetMonthFingerprintOf(source())

    const changed = {
      ...source(),
      categories: source().categories.map(category =>
        category.id === 'cat-food'
          ? { ...category, kind: 'income' as const }
          : category,
      ),
    }

    expect(budgetMonthFingerprintOf(changed)).not.toBe(base)
  })
})

describe('budget mirror writes', () => {
  it('creates a group with its current-month snapshot', async () => {
    await withStore(async store => {
      const groupId = 'group-groceries'
      await createBudgetGroupInMirror(
        store,
        {
          name: '  خرید خواروبار ',
          color: '#2e9d57',
          defaultAmount: 20_000_000,
          categoryIds: ['cat-food'],
        },
        groupId,
        MONTH_KEY,
        NOW,
      )

      expect(await store.get('budgetGroup', groupId)).toMatchObject({
        data: {
          id: groupId,
          type: 'budgetGroup',
          ownerId: store.userId,
          name: 'خرید خواروبار',
          color: '#2e9d57',
          defaultAmount: 20_000_000,
          categoryIds: ['cat-food'],
          archivedAt: null,
          createdAt: NOW,
        },
      })

      const snapshotId = budgetGroupMonthIdOf(MONTH_KEY, groupId)

      expect(await store.get('budgetGroupMonth', snapshotId)).toMatchObject({
        data: {
          id: snapshotId,
          type: 'budgetGroupMonth',
          ownerId: store.userId,
          groupId,
          monthKey: MONTH_KEY,
          name: 'خرید خواروبار',
          color: '#2e9d57',
          allocation: 20_000_000,
          categoryIds: ['cat-food'],
          createdAt: NOW,
        },
      })

      const pending = await store.pending()
      expect(pending.map(entry => entry.entityType)).toEqual([
        'budgetGroup',
        'budgetGroupMonth',
      ])
    })
  })

  it('keeps the current-month allocation override while syncing group fields', async () => {
    await withStore(async store => {
      const groupId = 'group-groceries'
      await createBudgetGroupInMirror(
        store,
        {
          name: 'خواروبار',
          defaultAmount: 20_000_000,
          categoryIds: ['cat-food'],
        },
        groupId,
        MONTH_KEY,
        NOW,
      )

      const [group] = budgetGroupRowsFromMirror(await store.list('budgetGroup'))

      const [currentSnapshot] = budgetGroupMonthRowsFromMirror(
        await store.list('budgetGroupMonth'),
      )

      await setBudgetMonthAllocationInMirror(
        store,
        {
          monthKey: MONTH_KEY,
          group: group!,
          existing: currentSnapshot!,
          allocation: 18_000_000,
        },
        '2025-03-21T11:00:00.000Z',
      )

      // A past month's snapshot exists before the group edit and stays frozen.
      await setBudgetMonthAllocationInMirror(
        store,
        { monthKey: '1403-12', group: group!, allocation: 20_000_000 },
        '2025-03-21T11:05:00.000Z',
      )

      await updateBudgetGroupInMirror(
        store,
        group!,
        {
          name: 'خوراک خانه',
          defaultAmount: 25_000_000,
          categoryIds: ['cat-food', 'cat-gift'],
        },
        MONTH_KEY,
        '2025-03-21T12:00:00.000Z',
      )

      expect((await store.get('budgetGroup', groupId))?.data).toMatchObject({
        name: 'خوراک خانه',
        defaultAmount: 25_000_000,
        categoryIds: ['cat-food', 'cat-gift'],
      })

      const current = await store.get(
        'budgetGroupMonth',
        budgetGroupMonthIdOf(MONTH_KEY, groupId),
      )

      expect(current?.data).toMatchObject({
        name: 'خوراک خانه',
        allocation: 18_000_000,
        categoryIds: ['cat-food', 'cat-gift'],
      })

      const past = await store.get(
        'budgetGroupMonth',
        budgetGroupMonthIdOf('1403-12', groupId),
      )

      expect(past?.data).toMatchObject({
        name: 'خواروبار',
        allocation: 20_000_000,
        categoryIds: ['cat-food'],
      })

      const [updatedGroup] = budgetGroupRowsFromMirror(
        await store.list('budgetGroup'),
      )

      const updatedSnapshot = budgetGroupMonthRowsFromMirror(
        await store.list('budgetGroupMonth'),
      ).find(row => row.monthKey === MONTH_KEY)

      await resetBudgetMonthAllocationInMirror(
        store,
        {
          monthKey: MONTH_KEY,
          group: updatedGroup!,
          existingMonth: updatedSnapshot!,
        },
        '2025-03-21T12:30:00.000Z',
      )

      expect(
        (
          await store.get(
            'budgetGroupMonth',
            budgetGroupMonthIdOf(MONTH_KEY, groupId),
          )
        )?.data.allocation,
      ).toBe(25_000_000)
    })
  })

  it('materializes missing current-month snapshots idempotently', async () => {
    await withStore(async store => {
      await createBudgetGroupInMirror(
        store,
        { name: 'حمل‌ونقل', defaultAmount: 3_000_000, categoryIds: [] },
        'group-transport',
        MONTH_KEY,
        NOW,
      )

      const groups = budgetGroupRowsFromMirror(await store.list('budgetGroup'))

      const groupMonths = budgetGroupMonthRowsFromMirror(
        await store.list('budgetGroupMonth'),
      )

      await syncMonthSnapshotsInMirror(
        store,
        { monthKey: '1404-02', groups, groupMonths },
        '2025-04-21T10:00:00.000Z',
      )

      const snapshotId = budgetGroupMonthIdOf('1404-02', 'group-transport')

      expect(await store.get('budgetGroupMonth', snapshotId)).toMatchObject({
        data: {
          monthKey: '1404-02',
          allocation: 3_000_000,
          categoryIds: [],
        },
      })

      const pendingBefore = (await store.pending()).length

      const nextGroupMonths = budgetGroupMonthRowsFromMirror(
        await store.list('budgetGroupMonth'),
      )

      await syncMonthSnapshotsInMirror(
        store,
        { monthKey: '1404-02', groups, groupMonths: nextGroupMonths },
        '2025-04-21T10:01:00.000Z',
      )

      expect((await store.pending()).length).toBe(pendingBefore)
    })
  })

  it('creates, edits, archives and deletes budget rows locally', async () => {
    await withStore(async store => {
      const categoryId = await createBudgetCategoryInMirror(
        store,
        { name: 'خوراک', kind: 'expense', color: '#2e9d57' },
        'cat-food',
        NOW,
      )

      expect(await store.get('budgetCategory', categoryId)).toMatchObject({
        data: {
          name: 'خوراک',
          kind: 'expense',
          color: '#2e9d57',
          ownerId: store.userId,
          createdAt: NOW,
        },
      })

      await setBudgetCategoryArchivedInMirror(
        store,
        categoryId,
        '2025-03-22T10:00:00.000Z',
        '2025-03-22T10:00:00.000Z',
      )

      expect(
        (await store.get('budgetCategory', categoryId))?.data.archivedAt,
      ).toBe('2025-03-22T10:00:00.000Z')

      const cardId = await createBudgetCardInMirror(
        store,
        { name: 'ملی' },
        'card-1',
        NOW,
      )

      expect(await store.get('budgetCard', cardId)).toMatchObject({
        data: {
          name: 'ملی',
          color: null,
          archivedAt: null,
        },
      })

      const transactionId = await createBudgetTransactionInMirror(
        store,
        {
          amount: 50_000,
          categoryId,
          cardId,
          date: '2025-03-21',
          note: 'نان',
        },
        'tx-1',
        NOW,
      )

      expect(await store.get('budgetTransaction', transactionId)).toMatchObject(
        {
          data: {
            amount: 50_000,
            categoryId,
            cardId,
            date: '2025-03-21',
            note: 'نان',
            ownerId: store.userId,
            createdAt: NOW,
          },
        },
      )

      await updateBudgetTransactionInMirror(
        store,
        transactionId,
        { amount: 60_000, cardId: null, note: null },
        '2025-03-21T11:00:00.000Z',
      )

      expect(
        (await store.get('budgetTransaction', transactionId))?.data,
      ).toMatchObject({ amount: 60_000, cardId: null, note: null })

      await deleteBudgetTransactionInMirror(
        store,
        transactionId,
        '2025-03-21T12:00:00.000Z',
      )

      expect(await store.list('budgetTransaction')).toHaveLength(0)
      expect(await store.listTrashed('budgetTransaction')).toHaveLength(1)

      const potId = await createSavingsPotInMirror(
        store,
        { name: 'سفر', color: '#0369a1' },
        'pot-trip',
        NOW,
      )

      expect(await store.get('savingsPot', potId)).toMatchObject({
        data: {
          name: 'سفر',
          color: '#0369a1',
          archivedAt: null,
        },
      })

      const entryId = await createSavingsEntryInMirror(
        store,
        {
          potId,
          amount: 2_000_000,
          kind: 'deposit',
          date: '2025-03-21',
          note: null,
        },
        'entry-1',
        NOW,
      )

      expect(await store.get('savingsEntry', entryId)).toMatchObject({
        data: {
          potId,
          amount: 2_000_000,
          kind: 'deposit',
          date: '2025-03-21',
          note: null,
          sourceMonthKey: null,
          sourceGroupId: null,
          ownerId: store.userId,
          createdAt: NOW,
        },
      })
    })
  })

  it('does not send visibility for household budget aggregates', async () => {
    await withStore(async store => {
      const categoryId = await createBudgetCategoryInMirror(
        store,
        { name: 'خوراک', kind: 'expense' },
        'cat-food',
        NOW,
      )

      await createBudgetCardInMirror(store, { name: 'ملی' }, 'card-1', NOW)

      await createBudgetGroupInMirror(
        store,
        { name: 'خانه', defaultAmount: 5_000_000, categoryIds: [categoryId] },
        'group-home',
        MONTH_KEY,
        NOW,
      )

      await createBudgetTransactionInMirror(
        store,
        {
          amount: 50_000,
          categoryId,
          cardId: 'card-1',
          date: '2025-03-21',
          note: null,
        },
        'tx-1',
        NOW,
      )

      const potId = await createSavingsPotInMirror(
        store,
        { name: 'سفر' },
        'pot-trip',
        NOW,
      )

      await createSavingsEntryInMirror(
        store,
        {
          potId,
          amount: 2_000_000,
          kind: 'deposit',
          date: '2025-03-21',
          note: null,
        },
        'entry-1',
        NOW,
      )

      const pending = await store.pending()

      expect(pending.length).toBeGreaterThan(0)

      for (const entry of pending) {
        expect(entry.patch).not.toHaveProperty('visibility')
      }
    })
  })

  it('skips snapshot writes for a closed current month', async () => {
    await withStore(async store => {
      const groupId = 'group-open'
      await createBudgetGroupInMirror(
        store,
        {
          name: 'قدیمی',
          defaultAmount: 10_000,
          categoryIds: [],
        },
        groupId,
        MONTH_KEY,
        NOW,
      )

      const monthId = uuidV7()
      await store.writeLocal({
        entityType: 'budgetMonth',
        entityId: monthId,
        op: 'upsert',
        patch: {
          id: monthId,
          type: 'budgetMonth',
          ownerId: store.userId,
          monthKey: MONTH_KEY,
          status: 'closed',
          closedAt: NOW,
          color: null,
          visibility: 'shared',
          createdAt: NOW,
        },
        now: NOW,
      })

      const [group] = budgetGroupRowsFromMirror(await store.list('budgetGroup'))
      await updateBudgetGroupInMirror(
        store,
        group!,
        { name: 'تازه', defaultAmount: 20_000 },
        MONTH_KEY,
        '2025-03-22T10:00:00.000Z',
      )
      expect((await store.get('budgetGroup', groupId))?.data).toMatchObject({
        name: 'تازه',
        defaultAmount: 20_000,
      })

      const snapshotId = budgetGroupMonthIdOf(MONTH_KEY, groupId)
      expect(
        (await store.get('budgetGroupMonth', snapshotId))?.data,
      ).toMatchObject({
        name: 'قدیمی',
        allocation: 10_000,
      })

      const newGroupId = 'group-closed-create'
      await createBudgetGroupInMirror(
        store,
        {
          name: 'گروه تازه',
          defaultAmount: 30_000,
          categoryIds: [],
        },
        newGroupId,
        MONTH_KEY,
        NOW,
      )
      expect(await store.get('budgetGroup', newGroupId)).toBeDefined()
      expect(
        await store.get(
          'budgetGroupMonth',
          budgetGroupMonthIdOf(MONTH_KEY, newGroupId),
        ),
      ).toBeUndefined()

      await syncMonthSnapshotsInMirror(
        store,
        {
          monthKey: MONTH_KEY,
          groups: budgetGroupRowsFromMirror(await store.list('budgetGroup')),
          groupMonths: [],
        },
        NOW,
      )
      expect(
        await store.get(
          'budgetGroupMonth',
          budgetGroupMonthIdOf(MONTH_KEY, newGroupId),
        ),
      ).toBeUndefined()
    })
  })

  it('locks category kind locally once transactions exist', async () => {
    await withStore(async store => {
      await createBudgetCategoryInMirror(
        store,
        { name: 'خوراک', kind: 'expense' },
        'cat-food',
        NOW,
      )
      await createBudgetTransactionInMirror(
        store,
        {
          amount: 1_000,
          categoryId: 'cat-food',
          cardId: null,
          date: '2025-03-21',
          note: null,
        },
        'tx-kind',
        NOW,
      )

      await expect(
        updateBudgetCategoryInMirror(
          store,
          'cat-food',
          { kind: 'income' },
          '2025-03-22T10:00:00.000Z',
        ),
      ).rejects.toThrow()

      await createBudgetCategoryInMirror(
        store,
        { name: 'حقوق', kind: 'expense' },
        'cat-free',
        NOW,
      )
      await updateBudgetCategoryInMirror(
        store,
        'cat-free',
        { kind: 'income' },
        '2025-03-22T10:00:00.000Z',
      )
      expect((await store.get('budgetCategory', 'cat-free'))?.data.kind).toBe(
        'income',
      )
    })
  })

  it('prevents local savings operations from making a pot negative', async () => {
    await withStore(async store => {
      await createSavingsPotInMirror(store, { name: 'سفر' }, 'pot-1', NOW)

      await expect(
        createSavingsEntryInMirror(
          store,
          {
            potId: 'pot-1',
            amount: 10_000,
            kind: 'withdrawal',
            date: '2025-03-21',
            note: null,
          },
          'withdrawal-1',
          NOW,
        ),
      ).rejects.toThrow()

      await createSavingsEntryInMirror(
        store,
        {
          potId: 'pot-1',
          amount: 100_000,
          kind: 'deposit',
          date: '2025-03-21',
          note: null,
        },
        'deposit-1',
        NOW,
      )
      await createSavingsEntryInMirror(
        store,
        {
          potId: 'pot-1',
          amount: 50_000,
          kind: 'withdrawal',
          date: '2025-03-21',
          note: null,
        },
        'withdrawal-2',
        NOW,
      )

      await expect(
        deleteSavingsEntryInMirror(
          store,
          'deposit-1',
          '2025-03-22T10:00:00.000Z',
        ),
      ).rejects.toThrow()

      await deleteSavingsEntryInMirror(
        store,
        'withdrawal-2',
        '2025-03-22T10:00:00.000Z',
      )
      await deleteSavingsEntryInMirror(
        store,
        'deposit-1',
        '2025-03-22T10:00:00.000Z',
      )
    })
  })

  it('rejects invalid names, amounts, categories and dates', async () => {
    await withStore(async store => {
      await expect(
        createBudgetCategoryInMirror(
          store,
          { name: '  ', kind: 'expense' },
          'cat-bad',
          NOW,
        ),
      ).rejects.toThrow()

      await expect(
        createBudgetTransactionInMirror(
          store,
          {
            amount: 0,
            categoryId: 'cat-food',
            cardId: null,
            date: '2025-03-21',
            note: null,
          },
          'tx-bad',
          NOW,
        ),
      ).rejects.toThrow()

      await expect(
        createBudgetTransactionInMirror(
          store,
          {
            amount: 1_000,
            categoryId: ' ',
            cardId: null,
            date: '2025-03-21',
            note: null,
          },
          'tx-bad',
          NOW,
        ),
      ).rejects.toThrow()

      await expect(
        createBudgetTransactionInMirror(
          store,
          {
            amount: 1_000,
            categoryId: 'cat-food',
            cardId: null,
            date: '2025-02-30',
            note: null,
          },
          'tx-bad',
          NOW,
        ),
      ).rejects.toThrow()
    })
  })
})

describe('budget settlement adoption and copy', () => {
  it('adopts settlement rows into the mirror and projects them back', async () => {
    await withStore(async store => {
      const row = Schema.decodeSync(BudgetSettlementRow)({
        id: uuidV7(),
        type: 'budgetMonth',
        monthKey: MONTH_KEY,
        status: 'closed',
        closedAt: '2025-04-21T00:00:00.000Z',
        color: null,
        ownerId: store.userId,
        householdId: uuidV7(),
        visibility: 'shared',
        createdAt: NOW,
        updatedAt: '2025-04-21T10:00:00.000Z',
        version: 4,
        deletedAt: null,
      })

      await adoptBudgetSettlementRows(store, [row])

      const stored = await store.get('budgetMonth', row.id)

      expect(stored).toMatchObject({
        entityType: 'budgetMonth',
        entityId: row.id,
        version: 4,
        updatedAt: '2025-04-21T10:00:00.000Z',
        deletedAt: null,
      })
      expect(stored?.data.status).toBe('closed')
      expect(budgetMonthRowsFromMirror([stored!])[0]).toMatchObject({
        id: row.id,
        monthKey: MONTH_KEY,
        status: 'closed',
        closedAt: '2025-04-21T00:00:00.000Z',
        version: 4,
      })

      await adoptBudgetSettlementRows(store, [])
    })
  })

  it('maps settlement error tags to Persian copy', () => {
    expect(
      budgetSettlementErrorMessage(
        new BudgetMonthStale({ monthKey: MONTH_KEY }),
      ),
    ).toBe('این ماه تغییر کرده است؛ دوباره بررسی کنید.')
    expect(
      budgetSettlementErrorMessage(
        new BudgetMonthClosed({ monthKey: MONTH_KEY }),
      ),
    ).toContain('بسته')
    expect(
      budgetSettlementErrorMessage(
        new BudgetMonthNotClosed({ monthKey: MONTH_KEY }),
      ),
    ).toContain('بسته نشده')
    expect(
      budgetSettlementErrorMessage(
        new BudgetLeftoverPending({ monthKey: MONTH_KEY }),
      ),
    ).toContain('باقی‌مانده')
    expect(
      budgetSettlementErrorMessage(
        new BudgetNoLeftover({
          monthKey: MONTH_KEY,
          groupId: BudgetGroupId.make(uuidV7()),
        }),
      ),
    ).toContain('باقی‌مانده‌ای')
    expect(
      budgetSettlementErrorMessage(
        new BudgetPotInsufficient({ potId: SavingsPotId.make(uuidV7()) }),
      ),
    ).toContain('صندوق')
    expect(budgetSettlementErrorMessage(new Error('boom'))).toBe(
      'ارتباط با سرور برقرار نشد؛ دوباره تلاش کنید.',
    )
  })
})
