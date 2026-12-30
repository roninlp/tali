import { Effect, Option } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { RadioGroup, RadioGroupEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import {
  DEFAULT_HABIT_COLOR,
  DEFAULT_HABIT_ICON,
  HabitEntryRow,
  HabitFrequency,
  HabitRow,
  habitHeatmapMonth,
} from '../../habits-model'
import { emptyMirrorSnapshot } from '../../mirror'
import { defaultPreferences } from '../../preferences-model'
import { initialSnapshot } from '../data/sync'
import type { SyncSnapshot } from '../data/sync'
import {
  CreateHabit,
  DeleteHabit,
  HabitsMessage,
  HabitsPageNoDeps,
  TapHabit,
} from './habits'

/**
 * Story tests for the habits page: a tap logs today through `TapHabit`, the
 * create dialog issues `CreateHabit` with the legacy presets, and delete asks
 * for confirmation before issuing `DeleteHabit`. The heatmap test calls the
 * pure projection the view renders.
 *
 * The fixed instant is 2026-12-02T09:30Z, which is 11 Azar 1405 in Tehran, so
 * the local date and Jalali month stay stable.
 */

const HABIT_ID = 'habit-1'

const TODAY_NOW = Date.parse('2026-12-02T09:30:00.000Z')

const habit = HabitRow.make({
  id: HABIT_ID,
  title: 'کتاب خواندن',
  description: null,
  icon: '📚',
  color: '#2f5fe0',
  frequency: HabitFrequency.daily(),
  frequencyHistory: [
    {
      effectiveFrom: '2026-11-01',
      frequency: HabitFrequency.daily(),
    },
  ],
  startedOn: '2026-11-01',
  reminderTime: null,
  timeZone: 'Asia/Tehran',
  ownerId: 'user-1',
  visibility: 'shared',
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-01T08:00:00.000Z',
  version: 1,
  hasSyncError: false,
})

const entry = HabitEntryRow.make({
  id: 'entry-1',
  habitId: HABIT_ID,
  localDate: '2026-12-01',
  status: 'done',
  timeZone: 'Asia/Tehran',
  updatedAt: '2026-12-01T08:00:00.000Z',
  version: 1,
})

const snapshot = (): SyncSnapshot => ({
  ...initialSnapshot(),
  status: 'ready',
  hasHousehold: true,
  isOnline: true,
  maybeUserId: Option.some('user-1'),
  mirror: {
    ...emptyMirrorSnapshot(),
    habits: [habit],
    habitEntries: [entry],
  },
})

const preferences = defaultPreferences('user-1', {
  timeZone: 'Asia/Tehran',
  weekStart: 'saturday',
  digits: 'persian',
})

const loadedStory = Effect.gen(function* () {
  const story = yield* Story.make(HabitsPageNoDeps, { preferences })

  story
    .given({ ...story.model, now: TODAY_NOW, timeZone: 'Asia/Tehran' })
    .loaded('mirror', snapshot())

  return story
})

it.effect('logs today with a tap and clears the busy row', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story
      .send(
        HabitsMessage.ClickedTapHabit({
          status: 'partial',
          habitId: HABIT_ID,
          title: habit.title,
        }),
      )
      .expectExact(
        TapHabit.make({
          status: 'partial',
          habitId: HABIT_ID,
          title: habit.title,
          localDate: '2026-12-02',
          timeZone: 'Asia/Tehran',
        }),
      )

    assert.deepStrictEqual(story.model.maybeBusyId, Option.some(HABIT_ID))

    story.resolve(
      TapHabit,
      HabitsMessage.CompletedTapHabit({
        habitId: HABIT_ID,
        title: habit.title,
        status: 'partial',
      }),
    )

    assert.deepStrictEqual(story.model.maybeBusyId, Option.none())
    assert.strictEqual(story.model.announcement, `${habit.title}: نیمه`)
  }),
)

it.effect(
  'prefills the suggested icon and keeps it editable for a new habit',
  () =>
    Effect.gen(function* () {
      const story = yield* loadedStory
      story.send(HabitsMessage.RequestedOpenCreate({ title: 'مطالعه' }))
      assert.strictEqual(story.model.icon, '📚')
      story.send(HabitsMessage.SelectedHabitIcon({ icon: '✍️' }))
      assert.strictEqual(story.model.icon, '✍️')
    }),
)

it.effect('creates a habit with the form preset and closes the dialog', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(HabitsMessage.RequestedOpenCreate({ title: 'نمونه' }))
    assert.strictEqual(story.model.title, 'نمونه')
    assert.strictEqual(story.model.isFormOpen, true)
    assert.deepStrictEqual(story.model.maybeEditingId, Option.none())

    story
      .send(HabitsMessage.UpdatedHabitTitle({ value: 'ورزش صبح' }))
      .send(HabitsMessage.SelectedFrequencyMode({ mode: 'weekly' }))
      .send(HabitsMessage.UpdatedTimesPerWeek({ times: 4 }))
      .send(HabitsMessage.SubmittedHabitForm())
      .expectExact(
        CreateHabit.make({
          title: 'ورزش صبح',
          description: null,
          reminderTime: null,
          frequency: HabitFrequency.weekly({ times: 4 }),
          icon: DEFAULT_HABIT_ICON,
          color: DEFAULT_HABIT_COLOR,
          timeZone: 'Asia/Tehran',
        }),
      )

    assert.strictEqual(story.model.isSaving, true)

    story.resolve(
      CreateHabit,
      HabitsMessage.CompletedCreateHabit({
        habitId: 'habit-2',
        title: 'ورزش صبح',
      }),
    )

    assert.strictEqual(story.model.isFormOpen, false)
    assert.strictEqual(story.model.title, '')
    assert.strictEqual(story.model.announcement, 'عادت تازه: ورزش صبح')
  }),
)

it.effect('confirms before deleting a habit', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(
      HabitsMessage.ClickedDeleteHabit({
        habitId: HABIT_ID,
        title: habit.title,
      }),
    )

    assert.deepStrictEqual(
      story.model.maybePendingDelete,
      Option.some({ habitId: HABIT_ID, title: habit.title }),
    )
    assert.strictEqual(story.pending.length, 0)

    story
      .send(HabitsMessage.ConfirmedDeleteHabit())
      .expectExact(DeleteHabit.make({ habitId: HABIT_ID, title: habit.title }))

    assert.deepStrictEqual(story.model.maybePendingDelete, Option.none())

    story.resolve(
      DeleteHabit,
      HabitsMessage.CompletedDeleteHabit({
        habitId: HABIT_ID,
        title: habit.title,
      }),
    )

    assert.strictEqual(story.model.announcement, `حذف شد: ${habit.title}`)
  }),
)

it('renders the raw entry status in the monthly heatmap projection', () => {
  const month = habitHeatmapMonth({
    habitId: HABIT_ID,
    entries: [entry],
    year: 1405,
    month: 9,
    digits: 'persian',
    weekStart: 'saturday',
  })

  const cells = month.weeks.flatMap(week => week)

  const cell = cells.find(value => value.date === '2026-12-01')

  assert.strictEqual(month.label, '۱ آذر ۱۴۰۵')
  assert.strictEqual(cell?.inMonth, true)
  assert.strictEqual(cell?.status, 'done')
  assert.strictEqual(
    cells.find(value => value.date === '2026-12-02')?.status,
    null,
  )
})

it.effect('renders the list and opens the heatmap', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(HabitsPageNoDeps, { preferences })

    scene
      .loaded('mirror', snapshot())
      .expect(HtmlLocator.role('heading', { name: 'عادت‌ها' }))
      .toBeAbsent()

    scene.subscription(
      'habits-clock',
      HabitsMessage.TickedClock({ now: TODAY_NOW }),
    )
    scene.expect(HtmlLocator.role('heading', { name: 'عادت‌ها' }))
    scene.click(HtmlLocator.role('button', { name: /نقشه/ }))
    scene.expect(HtmlLocator.role('grid', { name: /^روزهای / }))
    scene.expect(HtmlLocator.role('gridcell', { name: /: / }))
  }),
)

it.effect(
  'opens the create dialog with its named frequency, icon and colour groups',
  () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(HabitsPageNoDeps, { preferences })

      scene
        .loaded('mirror', snapshot())
        .subscription(
          'habits-clock',
          HabitsMessage.TickedClock({ now: TODAY_NOW }),
        )
      scene.click(HtmlLocator.role('button', { name: 'عادت تازه' }))
      scene.expect(HtmlLocator.role('textbox', { name: 'عنوان' }))
      scene.expect(HtmlLocator.role('radiogroup', { name: 'فراوانی' }))
      scene.expect(HtmlLocator.role('radiogroup', { name: 'نشان عادت' }))
      scene.expect(HtmlLocator.role('radiogroup', { name: 'رنگ عادت' }))

      scene
        .childEmit(
          RadioGroup,
          'habit-frequency',
          RadioGroupEvents.Picked({ value: 'weekdays' }),
        )
        .expect(HtmlLocator.role('group', { name: 'روزهای هفته' }))
    }),
)

it.effect('adopts the live display preferences', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(HabitsPageNoDeps, {
      preferences: defaultPreferences('user-1', {
        timeZone: 'Europe/Berlin',
        weekStart: 'sunday',
        digits: 'latin',
      }),
    })

    story.loaded('mirror', snapshot())

    assert.strictEqual(story.model.timeZone, 'Europe/Berlin')
    assert.strictEqual(story.model.weekStart, 'sunday')
    assert.strictEqual(story.model.digits, 'latin')
  }),
)
