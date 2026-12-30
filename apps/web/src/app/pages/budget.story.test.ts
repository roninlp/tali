import { Effect, Option } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import {
  BudgetCategoryRow,
  BudgetGroupRow,
  BudgetMonthRow,
  SavingsPotRow,
  budgetMonthFingerprintOf,
} from '../../budget-model'
import { emptyMirrorSnapshot } from '../../mirror'
import { defaultPreferences } from '../../preferences-model'
import { initialSnapshot } from '../data/sync'
import type { SyncSnapshot } from '../data/sync'
import {
  BudgetMessage,
  BudgetPageNoDeps,
  MoveLeftover,
  SaveCategory,
  parseTomanInput,
} from './budget'

const CATEGORY_ID = 'category-1'
const GROUP_ID = 'group-1'
const POT_ID = 'pot-1'

const TODAY_NOW = Date.parse('2026-12-02T09:30:00.000Z')
const MONTH_KEY = '1405-09'

const category = BudgetCategoryRow.make({
  id: CATEGORY_ID,
  name: 'خواربار',
  kind: 'expense',
  color: '#3558b5',
  archivedAt: null,
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-01T08:00:00.000Z',
  version: 1,
  hasSyncError: false,
})

const group = BudgetGroupRow.make({
  id: GROUP_ID,
  name: 'خرج خانه',
  color: '#0f9d8f',
  defaultAmount: 1000000,
  categoryIds: [CATEGORY_ID],
  archivedAt: null,
  updatedAt: '2026-11-01T08:00:00.000Z',
  version: 1,
  hasSyncError: false,
})

const monthRow = BudgetMonthRow.make({
  id: 'month-1',
  monthKey: MONTH_KEY,
  status: 'open',
  closedAt: null,
  updatedAt: '2026-11-01T08:00:00.000Z',
  version: 1,
})

const pot = SavingsPotRow.make({
  id: POT_ID,
  name: 'پس‌انداز سفر',
  color: '#b45309',
  archivedAt: null,
  updatedAt: '2026-11-01T08:00:00.000Z',
  version: 1,
  hasSyncError: false,
})

const snapshot = (): SyncSnapshot => ({
  ...initialSnapshot(),
  status: 'ready',
  hasHousehold: true,
  isOnline: true,
  maybeUserId: Option.some('user-1'),
  mirror: {
    ...emptyMirrorSnapshot(),
    budgetCategories: [category],
    budgetGroups: [group],
    budgetMonths: [monthRow],
    savingsPots: [pot],
  },
})

const preferences = defaultPreferences('user-1', {
  timeZone: 'Asia/Tehran',
  weekStart: 'saturday',
  digits: 'persian',
})

it('parses toman amounts with Latin, Persian and grouped digits', () => {
  assert.strictEqual(parseTomanInput('125000'), 125000)
  assert.strictEqual(parseTomanInput('۱۲۵٬۰۰۰'), 125000)
  assert.strictEqual(parseTomanInput('1,250,000'), 1250000)
  assert.strictEqual(parseTomanInput('۰'), 0)
  assert.strictEqual(parseTomanInput(''), null)
  assert.strictEqual(parseTomanInput('۱۲٫۵'), null)
})

it.effect('renders the month view and opens the setup category dialog', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(BudgetPageNoDeps, { preferences })

    scene
      .loaded('mirror', snapshot())
      .expect(HtmlLocator.role('heading', { name: 'بودجه' }))
      .toBeAbsent()

    scene.subscription(
      'budget-clock',
      BudgetMessage.TickedClock({ now: TODAY_NOW }),
    )
    scene.expect(HtmlLocator.role('heading', { name: 'بودجه' }))
    scene
      .expect(
        HtmlLocator.role('list', {
          name: 'نمودار میله‌ای هزینه و سهمیهٔ هفته‌های ماه',
        }),
      )
      .toExist()
    scene
      .expect(HtmlLocator.role('region', { name: 'خلاصهٔ مالی ماه' }))
      .toExist()
    scene.expect(HtmlLocator.role('heading', { name: 'خرج خانه' }))
    assert.isUndefined(
      scene.query(HtmlLocator.role('button', { name: 'بستن ماه' })),
    )
    assert.isUndefined(
      scene.query(
        HtmlLocator.role('heading', { name: 'مانده‌های آمادهٔ انتقال' }),
      ),
    )
    scene.click(HtmlLocator.role('button', { name: 'مرور و تسویهٔ ماه' }))
    scene.expect(HtmlLocator.role('heading', { name: 'مانده‌های آمادهٔ انتقال' }))
    scene.expect(HtmlLocator.role('button', { name: 'بستن ماه' }))

    scene.click(HtmlLocator.role('button', { name: 'تنظیمات' }))
    scene.expect(HtmlLocator.role('heading', { name: 'دسته‌بندی‌ها' }))
    scene.click(HtmlLocator.role('button', { name: 'دستهٔ تازه' }))
    scene.expect(HtmlLocator.role('textbox', { name: 'نام دسته' }))
    scene.expect(HtmlLocator.role('radiogroup', { name: 'نوع دسته' }))
    scene.expect(HtmlLocator.role('radiogroup', { name: 'رنگ' }))
  }),
)

it.effect('issues a leftover move with the current month fingerprint', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(BudgetPageNoDeps, { preferences })
    const loaded = snapshot()

    story
      .given({ ...story.model, now: TODAY_NOW, selectedMonthKey: MONTH_KEY })
      .loaded('mirror', loaded)

    const expectedFingerprint = budgetMonthFingerprintOf({
      monthKey: MONTH_KEY,
      groups: loaded.mirror.budgetGroups,
      categories: loaded.mirror.budgetCategories,
      groupMonths: loaded.mirror.budgetGroupMonths,
      transactions: loaded.mirror.budgetTransactions,
      savingsEntries: loaded.mirror.savingsEntries,
      month: monthRow,
    })

    story
      .send(
        BudgetMessage.ClickedMoveLeftover({
          groupId: GROUP_ID,
          potId: POT_ID,
        }),
      )
      .expectExact(
        MoveLeftover.make({
          monthKey: MONTH_KEY,
          groupId: GROUP_ID,
          potId: POT_ID,
          expectedFingerprint,
        }),
      )

    assert.deepStrictEqual(story.model.maybeBusyKey, Option.some('settlement'))

    story.resolve(MoveLeftover, BudgetMessage.CompletedMoveLeftover())

    assert.deepStrictEqual(story.model.maybeBusyKey, Option.none())
  }),
)

it.effect('starts with category creation before amount or monthly review', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(BudgetPageNoDeps, { preferences })

    scene
      .loaded('mirror', { ...snapshot(), mirror: emptyMirrorSnapshot() })
      .subscription(
        'budget-clock',
        BudgetMessage.TickedClock({ now: TODAY_NOW }),
      )
    assert.isUndefined(
      scene.query(HtmlLocator.role('button', { name: 'مرور و تسویهٔ ماه' })),
    )
    assert.isUndefined(
      scene.query(HtmlLocator.role('region', { name: 'خلاصهٔ مالی ماه' })),
    )
    scene.click(HtmlLocator.role('button', { name: 'ساخت دسته و ثبت تراکنش' }))
    scene.expect(HtmlLocator.role('textbox', { name: 'نام دسته' }))
    assert.isUndefined(
      scene.query(HtmlLocator.role('textbox', { name: 'مبلغ (تومان)' })),
    )
  }),
)

it.effect(
  'keeps the transaction draft when creating a category inline and selects the saved category',
  () =>
    Effect.gen(function* () {
      const story = yield* Story.make(BudgetPageNoDeps, { preferences })
      story
        .given({ ...story.model, now: TODAY_NOW, selectedMonthKey: MONTH_KEY })
        .loaded('mirror', snapshot())

      story
        .send(BudgetMessage.RequestedOpenCreateTransaction())
        .send(BudgetMessage.UpdatedTxAmount({ value: '۳۰۰۰۰' }))
        .send(BudgetMessage.UpdatedTxNote({ value: 'نان' }))
        .send(BudgetMessage.PickedTxDate({ value: '2026-12-01' }))
        .send(BudgetMessage.RequestedOpenCreateCategory())
        .send(BudgetMessage.UpdatedCategoryName({ value: 'خوراک' }))
        .send(BudgetMessage.SubmittedCategoryForm())
        .resolve(
          SaveCategory,
          BudgetMessage.CompletedSaveCategory({
            name: 'خوراک',
            categoryId: 'new-category',
          }),
        )

      assert.isTrue(story.model.isTxFormOpen)
      assert.isFalse(story.model.isCategoryFormOpen)
      assert.strictEqual(story.model.txCategoryId, 'new-category')
      assert.strictEqual(story.model.txAmount, '۳۰۰۰۰')
      assert.strictEqual(story.model.txNote, 'نان')
      assert.strictEqual(story.model.txDate, '2026-12-01')
    }),
)
