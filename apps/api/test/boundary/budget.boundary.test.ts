import { env } from 'cloudflare:workers'
import { D1Client } from '@effect/sql-d1'
import { Effect, Layer, String as Str } from 'effect'
import { describe, expect, it } from 'vite-plus/test'
import {
  type BudgetGroupId,
  type HouseholdId,
  type SavingsPotId,
  budgetMonthFingerprint,
  budgetGroupMonthIdOf,
  budgetMonthKeyOfDate,
  uuidV7,
} from '@tali/domain'
import { BudgetService, BudgetServiceLive } from '../../src/budget-service.js'
import { SyncService, SyncServiceLive } from '../../src/sync-service.js'
import { USER_A, USER_B, TZ, NOW } from '../fixtures/identities.js'

const date = '2026-10-20'
const monthKey = budgetMonthKeyOfDate(date)

// The driver sees a real workerd D1 binding. Intercept just the next batch
// so a second service can commit after validation but before the first write.
const fixture = async () => {
  const householdId = uuidV7() as HouseholdId
  const viewer = { userId: USER_A, householdId, timeZone: TZ }
  const partner = { ...viewer, userId: USER_B }
  let before: (() => Promise<void>) | undefined
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'batch')
        return async (statements: D1PreparedStatement[]) => {
          const run = before
          before = undefined
          await run?.()
          return target.batch(statements)
        }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const layer = Layer.mergeAll(BudgetServiceLive, SyncServiceLive).pipe(
    Layer.provide(
      D1Client.layer({
        db,
        transformQueryNames: Str.camelToSnake,
        transformResultNames: Str.snakeToCamel,
      }),
    ),
  )
  const run = <A, E>(
    effect: Effect.Effect<A, E, BudgetService | SyncService>,
  ) => Effect.runPromise(Effect.provide(effect, layer))

  const categoryId = uuidV7()
  const groupId = uuidV7() as BudgetGroupId
  const potId = uuidV7() as SavingsPotId
  const transaction = {
    id: uuidV7(),
    amount: 300_000,
    categoryId,
    date,
    cardId: null,
    note: null,
  }
  const group = {
    id: groupId,
    name: 'خانه',
    defaultAmount: 1_000_000,
    categoryIds: [categoryId],
    archivedAt: null,
  }
  const categories = [{ id: categoryId, kind: 'expense' }]
  const base = {
    monthKey,
    groups: [group],
    categories,
    transactions: [transaction],
    status: null,
    groupMonths: [],
    savingsEntries: [],
  }
  const seed = await run(
    SyncService.use(s =>
      s.push({
        ...viewer,
        entries: [
          {
            entityType: 'budgetCategory' as const,
            entityId: categoryId,
            patch: { name: 'خوراک', kind: 'expense' },
          },
          {
            entityType: 'budgetGroup' as const,
            entityId: groupId,
            patch: group,
          },
          {
            entityType: 'savingsPot' as const,
            entityId: potId,
            patch: { name: 'سفر' },
          },
          {
            entityType: 'budgetTransaction' as const,
            entityId: transaction.id,
            patch: transaction,
          },
        ].map(entry => ({
          ...entry,
          clientMutationId: uuidV7(),
          op: 'upsert',
          baseVersion: 0,
          clientUpdatedAt: NOW,
        })),
      }),
    ),
  )
  expect(seed.results.map(row => row._tag)).toEqual(Array(4).fill('applied'))

  const moved = await run(
    BudgetService.use(s =>
      s.moveLeftover(
        viewer,
        {
          monthKey,
          expectedFingerprint: budgetMonthFingerprint(base),
          clientMutationId: `${householdId}:move`,
          groupId,
          potId,
        },
        NOW,
      ),
    ),
  )
  expect(moved.rows[0]).toMatchObject({ amount: 700_000 })
  const state = {
    ...base,
    savingsEntries: [
      {
        id: moved.rows[0]!.id,
        potId,
        kind: 'deposit',
        amount: 700_000,
        date,
        sourceMonthKey: monthKey,
        sourceGroupId: groupId,
      },
    ],
  }
  const close = (clientMutationId = 'close') =>
    run(
      BudgetService.use(s =>
        s.closeMonth(
          viewer,
          {
            monthKey,
            expectedFingerprint: budgetMonthFingerprint(state),
            clientMutationId: `${householdId}:${clientMutationId}`,
          },
          NOW,
        ),
      ),
    )
  const reopen = () =>
    run(
      BudgetService.use(s =>
        s.reopenMonth(
          viewer,
          {
            monthKey,
            clientMutationId: `${householdId}:reopen`,
            expectedFingerprint: budgetMonthFingerprint({
              ...state,
              status: 'closed',
              groupMonths: [
                {
                  id: budgetGroupMonthIdOf(monthKey, groupId),
                  groupId,
                  monthKey,
                  name: group.name,
                  color: null,
                  allocation: group.defaultAmount,
                  categoryIds: group.categoryIds,
                },
              ],
            }),
          },
          NOW,
        ),
      ),
    )
  const expenses = [date, '2026-09-10'].map(day => ({
    entityType: 'budgetTransaction' as const,
    entityId: uuidV7(),
    clientMutationId: uuidV7(),
    op: 'upsert' as const,
    baseVersion: 0,
    clientUpdatedAt: NOW,
    patch: { amount: 100_000, categoryId, date: day, note: null },
  }))
  const spend = () =>
    run(SyncService.use(s => s.push({ ...partner, entries: expenses })))
  const withdraw = () =>
    run(
      SyncService.use(s =>
        s.push({
          ...partner,
          entries: [
            {
              entityType: 'savingsEntry',
              entityId: uuidV7(),
              clientMutationId: `${householdId}:withdraw`,
              op: 'upsert',
              baseVersion: 0,
              clientUpdatedAt: NOW,
              patch: { amount: 100_000, potId, kind: 'withdrawal', date },
            },
          ],
        }),
      ),
    )
  return {
    close,
    reopen,
    spend,
    withdraw,
    counts: () => counts(householdId),
    interleave: (f: () => Promise<void>) => {
      before = f
    },
  }
}

const counts = (id: string) =>
  env.DB.prepare(`
  SELECT (SELECT count(*) FROM change_feed WHERE household_id = ?1) AS feed,
         (SELECT count(*) FROM applied_mutations WHERE household_id = ?1) AS ledger,
         (SELECT count(*) FROM budget_months WHERE household_id = ?1 AND status = 'closed') AS closed,
         (SELECT count(*) FROM budget_group_months WHERE household_id = ?1) AS snapshots,
         (SELECT count(*) FROM budget_transactions WHERE household_id = ?1) AS expenses,
         (SELECT count(*) FROM savings_entries WHERE household_id = ?1 AND deleted_at IS NULL) AS savings,
         (SELECT revision FROM budget_revisions WHERE household_id = ?1) AS revision
`)
    .bind(id)
    .first()

describe('budget revision ordering in workerd', () => {
  it('refuses the whole close after a partner spends and dedupes the winning batch', async () => {
    const h = await fixture()
    h.interleave(async () => {
      expect((await h.spend()).results.map(x => x._tag)).toEqual([
        'applied',
        'applied',
      ])
    })
    await expect(h.close()).rejects.toMatchObject({ _tag: 'BudgetMonthStale' })
    expect((await h.spend()).results.map(x => x._tag)).toEqual([
      'alreadyApplied',
      'alreadyApplied',
    ])
    await expect(h.close()).rejects.toMatchObject({ _tag: 'BudgetMonthStale' })
    expect(await h.counts()).toEqual({
      feed: 7,
      ledger: 7,
      closed: 0,
      snapshots: 0,
      expenses: 3,
      savings: 1,
      revision: 3,
    })
  })

  it('rolls back both expenses if close wins, then rechecks each month on retry', async () => {
    const h = await fixture()
    h.interleave(async () => {
      await h.close()
    })
    await expect(h.spend()).rejects.toMatchObject({
      _tag: 'SyncContended',
      count: 2,
    })
    expect(await h.counts()).toEqual({
      feed: 7,
      ledger: 6,
      closed: 1,
      snapshots: 1,
      expenses: 1,
      savings: 1,
      revision: 3,
    })
    expect((await h.spend()).results).toMatchObject([
      { _tag: 'rejected', code: 'BudgetMonthClosed' },
      { _tag: 'applied' },
    ])
    expect(await h.counts()).toMatchObject({
      feed: 8,
      ledger: 7,
      expenses: 2,
      revision: 4,
    })
  })

  it('commits exactly one simultaneous close, with replay of the winner', async () => {
    const h = await fixture()
    h.interleave(async () => {
      await h.close('winner')
    })
    await expect(h.close()).rejects.toMatchObject({ _tag: 'BudgetMonthStale' })
    expect((await h.close('winner')).rows).toHaveLength(2)
    expect(await h.counts()).toMatchObject({
      feed: 7,
      ledger: 6,
      closed: 1,
      snapshots: 1,
      revision: 3,
    })
  })

  it('refuses a stale reopen and checks balance again on retry', async () => {
    const h = await fixture()
    await h.close()
    h.interleave(async () => {
      expect((await h.withdraw()).results[0]?._tag).toBe('applied')
    })
    await expect(h.reopen()).rejects.toMatchObject({ _tag: 'BudgetMonthStale' })
    await expect(h.reopen()).rejects.toMatchObject({
      _tag: 'BudgetPotInsufficient',
    })
    expect(await h.counts()).toMatchObject({
      feed: 8,
      ledger: 7,
      closed: 1,
      savings: 2,
      revision: 4,
    })
  })

  it('withdrawal retries against the empty pot when reopen wins', async () => {
    const h = await fixture()
    await h.close()
    h.interleave(async () => {
      await h.reopen()
    })
    await expect(h.withdraw()).rejects.toMatchObject({ _tag: 'SyncContended' })
    expect((await h.withdraw()).results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'SavingsPotInsufficient',
    })
    expect(await h.counts()).toMatchObject({
      feed: 9,
      ledger: 8,
      closed: 0,
      savings: 0,
      revision: 4,
    })
  })
})
