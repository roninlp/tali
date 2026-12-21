import { describe, expect, it } from 'vite-plus/test'
import {
  budgetGroupMonthIdOf,
  budgetMonthFingerprint,
  budgetMonthKeyOfDate,
  budgetMonthKeyOfInstant,
  budgetMonthRange,
  budgetWeeklyQuota,
  budgetWeeksOfMonth,
  isBudgetMonthKey,
  shiftBudgetMonthKey,
  validateBudgetTransaction,
} from './budget.js'

describe('budget helpers', () => {
  it('maps local dates and instants to Jalali month keys', () => {
    expect(budgetMonthKeyOfDate('2026-03-21')).toBe('1405-01')
    expect(
      budgetMonthKeyOfInstant('2026-03-20T20:31:00.000Z', 'Asia/Tehran'),
    ).toBe('1405-01')
    expect(shiftBudgetMonthKey('1404-12', 1)).toBe('1405-01')
    expect(shiftBudgetMonthKey('1405-01', -1)).toBe('1404-12')
    expect(isBudgetMonthKey('1405-13')).toBe(false)
    expect(budgetGroupMonthIdOf('1405-01', 'group-a')).toBe('1405-01:group-a')
  })

  it('derives the month range and days in month', () => {
    const range = budgetMonthRange('1403-12')
    expect(range.daysInMonth).toBe(30)
    expect(range.start).toBe('2025-02-19')
    expect(range.end).toBe('2025-03-20')
  })

  it('clips and day-prorates calendar weeks to the Jalali month', () => {
    const weeks = budgetWeeksOfMonth('1404-01', 'saturday')
    expect(weeks.length).toBeGreaterThanOrEqual(4)
    expect(weeks[0]!.start).toBe(budgetMonthRange('1404-01').start)
    expect(weeks.at(-1)!.end).toBe(budgetMonthRange('1404-01').end)
    expect(weeks.reduce((sum, week) => sum + week.daysInMonth, 0)).toBe(31)
    expect(weeks.reduce((sum, week) => sum + week.share, 0)).toBeCloseTo(1)
    expect(budgetWeeklyQuota(20_000_000, 7, 31)).toBe(4_516_129)
  })

  it('hashes month inputs stably and changes with real inputs', () => {
    const base = {
      monthKey: '1405-01',
      status: 'open',
      transactions: [
        {
          id: 't1',
          amount: 1000,
          categoryId: 'c1',
          cardId: null,
          date: '2026-03-22',
          note: null,
        },
      ],
      groupMonths: [],
      groups: [],
      categories: [],
      savingsEntries: [],
    }
    const hash = budgetMonthFingerprint(base)
    expect(hash).toMatch(/^[0-9a-f]{16}$/)
    expect(
      budgetMonthFingerprint({ ...base, transactions: [...base.transactions] }),
    ).toBe(hash)
    expect(
      budgetMonthFingerprint({
        ...base,
        transactions: [{ ...base.transactions[0]!, amount: 1001 }],
      }),
    ).not.toBe(hash)
  })

  it('validates transaction amounts and dates', () => {
    expect(
      validateBudgetTransaction({
        amount: 1000,
        categoryId: 'category-a',
        date: '2026-03-21',
        note: null,
      }),
    ).toBeUndefined()
    expect(
      validateBudgetTransaction({
        amount: 0,
        categoryId: 'category-a',
        date: '2026-03-21',
        note: null,
      })?.field,
    ).toBe('amount')
    expect(
      validateBudgetTransaction({
        amount: 1000,
        categoryId: 'category-a',
        date: '2026-02-30',
        note: null,
      })?.field,
    ).toBe('date')
  })
})
