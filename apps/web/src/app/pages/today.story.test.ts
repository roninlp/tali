import { Effect, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { RadioGroup, RadioGroupEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import {
  mirrorHabit,
  mirrorList,
  mirrorNote,
  mirrorSnapshot,
  mirrorTask,
} from '../../mirror-fixtures'
import { defaultPreferences } from '../../preferences-model'
import { USER_ID } from '../../test-fixtures'
import type { SyncSnapshot } from '../data/sync'
import {
  CompleteTask,
  CreateTask,
  NotifyCreated,
  RefreshTodayServer,
  TapHabit,
  TodayMessage,
  TodayPageNoDeps,
  UndoCompleteTask,
  currentServerRead,
} from './today'

/**
 * Story tests for the Today dashboard and its floating create overlay.
 *
 * The fixed instant is a Friday morning in Tehran, matching the shared page
 * fixtures, so the mirror rows bucket into today without a machine clock.
 */

const TODAY = Date.parse('2026-10-30T09:30:00.000Z')

const snapshot: SyncSnapshot = {
  status: 'ready',
  maybeUserId: Option.some(USER_ID),
  hasHousehold: true,
  isOnline: true,
  isVisible: true,
  isSyncing: false,
  isHalted: false,
  hasSyncedOnce: true,
  pending: 0,
  failed: 0,
  pendingKeys: [],
  ackedAt: 0,
  mirror: mirrorSnapshot({
    tasks: [
      mirrorTask({
        id: 'task-1',
        title: 'خرید نان',
        dueDate: '2026-10-30',
      }),
    ],
    habits: [mirrorHabit({ id: 'habit-1', title: 'آب خوردن' })],
    habitEntries: [],
    notes: [
      mirrorNote({
        id: 'note-1',
        title: 'ایده‌های هفته',
        isPinned: true,
      }),
    ],
    lists: [mirrorList({ id: 'list-1', title: 'خرید هفتگی' })],
    listItems: [],
    occasions: [],
  }),
  maybeError: Option.none(),
}

/** A `/today` read that failed (or has not run): the mirror paints alone. */
const noServerRead = { requestedAt: 0, maybeModel: Option.none() }

const preferences = defaultPreferences(USER_ID, {
  timeZone: 'Asia/Tehran',
  weekStart: 'saturday',
  digits: 'persian',
})

const loadedStory = Effect.gen(function* () {
  const story = yield* Story.make(TodayPageNoDeps, { preferences })

  story.loaded('mirror', snapshot).loaded('server', noServerRead)

  return story
})

it.effect('loads the dashboard from a mirror snapshot', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    const mirror = story.queries.mirror

    assert.isTrue(AsyncResult.isSuccess(mirror))

    if (AsyncResult.isSuccess(mirror)) {
      assert.strictEqual(mirror.value.mirror.tasks.length, 1)
      assert.strictEqual(mirror.value.mirror.habits.length, 1)
    }

    assert.strictEqual(story.model.habitWindow, 7)
    assert.deepStrictEqual(story.model.maybeKind, Option.none())
  }),
)

it.effect('logs one habit tap for the household day', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.TickedClock({ now: TODAY }))

    story
      .send(
        TodayMessage.ClickedHabit({
          habitId: 'habit-1',
          title: 'آب خوردن',
        }),
      )
      .expectExact(
        TapHabit.make({
          habitId: 'habit-1',
          title: 'آب خوردن',
          localDate: '2026-10-30',
          timeZone: 'Asia/Tehran',
          status: 'done',
        }),
      )

    assert.deepStrictEqual(story.model.maybeBusyHabitId, Option.some('habit-1'))

    story.resolve(
      TapHabit,
      TodayMessage.CompletedTapHabit({
        habitId: 'habit-1',
        title: 'آب خوردن',
        status: 'done',
      }),
    )

    assert.deepStrictEqual(story.model.maybeBusyHabitId, Option.none())
    assert.strictEqual(story.model.announcement, 'آب خوردن: انجام شد')
  }),
)

it.effect('creates a task from the floating create dialog', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.TickedClock({ now: TODAY }))
    story.send(TodayMessage.PickedCreateKind({ kind: 'task' }))
    story.send(TodayMessage.UpdatedTaskTitle({ value: 'خرید نان' }))

    story.send(TodayMessage.SubmittedCreate()).expectExact(
      CreateTask.make({
        title: 'خرید نان',
        dueDate: Option.some('2026-10-30'),
        priority: 'medium',
        projectId: Option.none(),
        timeZone: 'Asia/Tehran',
      }),
    )

    assert.strictEqual(story.model.isSaving, true)

    story
      .resolve(
        CreateTask,
        TodayMessage.CompletedCreate({
          kind: 'task',
          id: 'task-new',
          label: 'خرید نان',
        }),
      )
      .expectExact(
        NotifyCreated.make({
          kind: 'task',
          entityId: 'task-new',
          label: 'خرید نان',
        }),
      )
      .resolve(NotifyCreated, Component.noop)

    assert.deepStrictEqual(story.model.maybeKind, Option.none())
    assert.strictEqual(story.model.isSaving, false)
    assert.strictEqual(story.model.task.title, '')
  }),
)

it.effect('keeps the habit frequency draft in sync with its controls', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story
      .send(TodayMessage.PickedHabitMode({ mode: 'weekly' }))
      .send(TodayMessage.PickedHabitTimes({ value: 5 }))
      .send(TodayMessage.ToggledHabitWeekdays({ days: [6, 1] }))

    assert.strictEqual(story.model.habit.mode, 'weekly')
    assert.strictEqual(story.model.habit.timesPerWeek, 5)
    assert.deepStrictEqual(story.model.habit.weekdays, [6, 1])

    story.send(TodayMessage.ToggledHabitWeekdays({ days: [] }))

    assert.deepStrictEqual(
      story.model.habit.weekdays,
      [6, 1],
      'the last weekday cannot be cleared',
    )
  }),
)

it.effect(
  'renders the habit form with its choice groups and weekly stepper',
  () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(TodayPageNoDeps, { preferences })

      scene.loaded('mirror', snapshot)
      scene.loaded('server', noServerRead)

      scene
        .click(HtmlLocator.role('button', { name: 'عادت' }))
        .click(HtmlLocator.role('button', { name: 'فرم کامل' }))
        .expect(HtmlLocator.role('heading', { name: 'عادت تازه' }))
      scene.expect(HtmlLocator.role('radiogroup', { name: 'فراوانی' }))
      scene.childEmit(
        RadioGroup,
        'habit-mode',
        RadioGroupEvents.Picked({ value: 'weekdays' }),
      )
      scene.expect(HtmlLocator.role('group', { name: 'روزها' }))
      scene.childEmit(
        RadioGroup,
        'habit-mode',
        RadioGroupEvents.Picked({ value: 'weekly' }),
      )
      scene
        .expect(HtmlLocator.role('textbox', { name: 'تعداد در هفته' }))
        .toExist()
    }),
)

it.effect(
  'renders the dashboard and opens the create form from quick add',
  () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(TodayPageNoDeps, { preferences })

      scene.loaded('mirror', snapshot)
      scene.loaded('server', noServerRead)

      scene.expect(HtmlLocator.role('heading', { name: 'امروز' }))
      scene.expect(HtmlLocator.role('heading', { name: 'کارهای امروز' }))
      scene.expect(HtmlLocator.role('heading', { name: 'عادت‌ها' }))
      scene.expect(HtmlLocator.role('button', { name: 'افزودن سریع' }))

      // A task's extra fields wait behind the details toggle.
      assert.isUndefined(
        scene.query(HtmlLocator.role('button', { name: 'اولویت متوسط' })),
      )

      scene
        .click(HtmlLocator.role('button', { name: 'اولویت و پروژه' }))
        .expect(HtmlLocator.role('button', { name: 'اولویت متوسط' }))
      scene
        .click(HtmlLocator.role('button', { name: 'فرم کامل' }))
        .expect(HtmlLocator.role('heading', { name: 'کار تازه' }))
    }),
)

it.effect('quick-adds a task dated the day on screen', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.TickedClock({ now: TODAY }))

    story.send(TodayMessage.UpdatedQuickText({ value: 'خرید نان' }))

    story.send(TodayMessage.SubmittedQuickAdd()).expectExact(
      CreateTask.make({
        title: 'خرید نان',
        dueDate: Option.some('2026-10-30'),
        priority: 'medium',
        projectId: Option.none(),
        timeZone: 'Asia/Tehran',
      }),
    )

    story
      .resolve(
        CreateTask,
        TodayMessage.CompletedCreate({
          kind: 'task',
          id: 'task-new',
          label: 'خرید نان',
        }),
      )
      .resolve(NotifyCreated, Component.noop)
      .resolve(HtmlCommand.Focus, { found: true })

    assert.strictEqual(story.model.quickText, '')
  }),
)

it.effect('reveals the quick-add box from the floating button', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.ClickedQuickAddFab())

    assert.deepStrictEqual(
      story.pending.map(entry => entry.command.name),
      ['HtmlCommand.scrollIntoView', 'HtmlCommand.focus'],
    )

    story
      .resolve(HtmlCommand.ScrollIntoView, { found: true })
      .resolve(HtmlCommand.Focus, { found: true })
  }),
)

it.effect('offers an undo after completing a task', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.TickedClock({ now: TODAY }))

    story
      .send(
        TodayMessage.ClickedCompleteTask({
          taskId: 'task-1',
          title: 'خرید نان',
          startedAt: Option.none(),
        }),
      )
      .expectExact(
        CompleteTask.make({
          taskId: 'task-1',
          title: 'خرید نان',
          startedAt: Option.none(),
        }),
      )

    story.resolve(
      CompleteTask,
      TodayMessage.CompletedCompleteTask({
        taskId: 'task-1',
        title: 'خرید نان',
        startedAt: Option.none(),
      }),
    )

    assert.deepStrictEqual(
      story.model.maybeUndo,
      Option.some({
        taskId: 'task-1',
        title: 'خرید نان',
        startedAt: Option.none(),
        remaining: 8,
      }),
    )

    story
      .send(
        TodayMessage.ClickedUndoComplete({
          taskId: 'task-1',
          title: 'خرید نان',
          startedAt: Option.none(),
        }),
      )
      .expectExact(
        UndoCompleteTask.make({
          taskId: 'task-1',
          title: 'خرید نان',
          startedAt: Option.none(),
        }),
      )

    story.resolve(
      UndoCompleteTask,
      TodayMessage.CompletedUndoComplete({ title: 'خرید نان' }),
    )

    assert.deepStrictEqual(story.model.maybeUndo, Option.none())
  }),
)

it.effect('selects another day and returns to today', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.SelectedDay({ date: '2026-10-31' }))

    assert.deepStrictEqual(
      story.model.maybeSelectedDay,
      Option.some('2026-10-31'),
    )

    story.send(TodayMessage.ClickedToday())

    assert.deepStrictEqual(story.model.maybeSelectedDay, Option.none())
  }),
)

it.effect('records a habit status picked from its menu', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.TickedClock({ now: TODAY }))

    story
      .send(
        TodayMessage.PickedHabitStatus({
          habitId: 'habit-1',
          title: 'آب خوردن',
          status: 'partial',
        }),
      )
      .expectExact(
        TapHabit.make({
          habitId: 'habit-1',
          title: 'آب خوردن',
          localDate: '2026-10-30',
          timeZone: 'Asia/Tehran',
          status: 'partial',
        }),
      )

    story.resolve(
      TapHabit,
      TodayMessage.CompletedTapHabit({
        habitId: 'habit-1',
        title: 'آب خوردن',
        status: 'partial',
      }),
    )

    assert.strictEqual(story.model.announcement, 'آب خوردن: نیمه')
  }),
)

it.effect(
  'renders the quick-add, the week strip and no placeholder lanes',
  () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(TodayPageNoDeps, { preferences })

      scene.loaded('mirror', snapshot)
      scene.loaded('server', noServerRead)

      scene.expect(HtmlLocator.role('navigation', { name: 'روزهای این هفته' }))
      scene.expect(HtmlLocator.role('textbox', { name: 'افزودن سریع' }))
      scene.expect(HtmlLocator.role('button', { name: 'انجام خرید نان' }))
      scene.expect(HtmlLocator.role('heading', { name: 'کارهای امروز' }))
      scene.expect(HtmlLocator.role('heading', { name: 'عادت‌ها' }))
      scene.expect(HtmlLocator.role('heading', { name: 'یادداشت‌های پین‌شده' }))
    }),
)

it.effect(
  'refetches /today when writes were acked after it was requested',
  () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TodayPageNoDeps, { preferences })

      story
        .loaded('server', { requestedAt: 100, maybeModel: Option.none() })
        .loaded('mirror', { ...snapshot, ackedAt: 50 })

      assert.strictEqual(story.pending.length, 0, 'the read already has them')

      // A pass (here, or in another tab) acked a write made on Tasks.
      story
        .loaded('mirror', { ...snapshot, ackedAt: 200 })
        .expectExact(RefreshTodayServer.make())
        .resolve(RefreshTodayServer, Component.noop)
    }),
)

it('paints the mirror over a /today read older than the last ack', () => {
  const completed = { ...snapshot, ackedAt: 200 }

  const read = (requestedAt: number) =>
    AsyncResult.success({
      requestedAt,
      maybeModel: Option.some({
        today: '2026-10-30',
        tomorrow: '2026-10-31',
        timeZone: 'Asia/Tehran',
        tasks: [{ id: 'task-1', title: 'خرید نان', status: 'todo' }],
        notes: [],
        counts: {
          tasks: 1,
          overdue: 0,
          events: 0,
          reminders: 0,
          habits: 0,
          notes: 0,
        },
        empty: {
          tasks: false,
          events: true,
          reminders: true,
          habits: true,
          notes: true,
        },
      }),
    })

  // Requested before the completion was acked: it still shows the task open.
  assert.isTrue(Option.isNone(currentServerRead(read(100), completed)))
  assert.isTrue(Option.isSome(currentServerRead(read(300), completed)))
})

// ── The UX follow-ups: cycle, clear, weeks, countdown ─────────────────────

const entryOf = (
  status: 'done' | 'partial' | 'missed',
): SyncSnapshot['mirror']['habitEntries'][number] => ({
  id: 'entry-1',
  habitId: 'habit-1',
  localDate: '2026-10-30',
  status,
  timeZone: 'Asia/Tehran',
  updatedAt: '2026-10-30T09:00:00.000Z',
  version: 1,
})

const storyWithEntry = (status: 'done' | 'partial' | 'missed') =>
  Effect.gen(function* () {
    const story = yield* Story.make(TodayPageNoDeps, { preferences })

    story
      .loaded('mirror', {
        ...snapshot,
        mirror: { ...snapshot.mirror, habitEntries: [entryOf(status)] },
      })
      .loaded('server', noServerRead)

    story.send(TodayMessage.TickedClock({ now: TODAY }))

    return story
  })

it.effect('cycles a logged habit tap to the next status', () =>
  Effect.gen(function* () {
    const story = yield* storyWithEntry('done')

    story
      .send(
        TodayMessage.ClickedHabit({ habitId: 'habit-1', title: 'آب خوردن' }),
      )
      .expectExact(
        TapHabit.make({
          habitId: 'habit-1',
          title: 'آب خوردن',
          localDate: '2026-10-30',
          timeZone: 'Asia/Tehran',
          status: 'partial',
        }),
      )
      .resolve(
        TapHabit,
        TodayMessage.CompletedTapHabit({
          habitId: 'habit-1',
          title: 'آب خوردن',
          status: 'partial',
        }),
      )
  }),
)

it.effect('clears the day when a missed habit is tapped again', () =>
  Effect.gen(function* () {
    const story = yield* storyWithEntry('missed')

    story
      .send(
        TodayMessage.ClickedHabit({ habitId: 'habit-1', title: 'آب خوردن' }),
      )
      .expectExact(
        TapHabit.make({
          habitId: 'habit-1',
          title: 'آب خوردن',
          localDate: '2026-10-30',
          timeZone: 'Asia/Tehran',
          status: 'clear',
        }),
      )

    story.resolve(
      TapHabit,
      TodayMessage.CompletedTapHabit({
        habitId: 'habit-1',
        title: 'آب خوردن',
        status: 'clear',
      }),
    )

    assert.strictEqual(story.model.announcement, 'آب خوردن: پاک شد')
  }),
)

it.effect('clears a day from the habit status menu', () =>
  Effect.gen(function* () {
    const story = yield* storyWithEntry('done')

    story
      .send(
        TodayMessage.PickedHabitStatus({
          habitId: 'habit-1',
          title: 'آب خوردن',
          status: 'clear',
        }),
      )
      .expectExact(
        TapHabit.make({
          habitId: 'habit-1',
          title: 'آب خوردن',
          localDate: '2026-10-30',
          timeZone: 'Asia/Tehran',
          status: 'clear',
        }),
      )
      .resolve(
        TapHabit,
        TodayMessage.CompletedTapHabit({
          habitId: 'habit-1',
          title: 'آب خوردن',
          status: 'clear',
        }),
      )
  }),
)

it.effect('moves between weeks and returns to today', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.TickedClock({ now: TODAY }))
    story.send(TodayMessage.ClickedNextWeek())
    assert.strictEqual(story.model.weekOffset, 1)
    assert.deepStrictEqual(
      story.model.maybeSelectedDay,
      Option.some('2026-11-06'),
    )

    story
      .send(TodayMessage.ClickedPrevWeek())
      .send(TodayMessage.ClickedPrevWeek())
    assert.strictEqual(story.model.weekOffset, -1)
    assert.deepStrictEqual(
      story.model.maybeSelectedDay,
      Option.some('2026-10-23'),
    )

    story.send(TodayMessage.SelectedDay({ date: '2026-10-24' }))
    story.send(TodayMessage.ClickedToday())

    assert.strictEqual(story.model.weekOffset, 0)
    assert.deepStrictEqual(story.model.maybeSelectedDay, Option.none())
  }),
)

it.effect('counts the undo window down and dismisses it at zero', () =>
  Effect.gen(function* () {
    const story = yield* loadedStory

    story.send(TodayMessage.TickedClock({ now: TODAY }))
    story.send(
      TodayMessage.ClickedCompleteTask({
        taskId: 'task-1',
        title: 'خرید نان',
        startedAt: Option.none(),
      }),
    )
    story.resolve(
      CompleteTask,
      TodayMessage.CompletedCompleteTask({
        taskId: 'task-1',
        title: 'خرید نان',
        startedAt: Option.none(),
      }),
    )

    story.send(TodayMessage.PausedUndo({ paused: true }))
    assert.strictEqual(story.model.isUndoPaused, true)

    story.send(TodayMessage.PausedUndo({ paused: false }))

    for (let i = 0; i < 7; i++) {
      story.send(TodayMessage.TickedUndo())
    }

    assert.deepStrictEqual(
      story.model.maybeUndo,
      Option.some({
        taskId: 'task-1',
        title: 'خرید نان',
        startedAt: Option.none(),
        remaining: 1,
      }),
    )

    story.send(TodayMessage.TickedUndo())
    assert.deepStrictEqual(story.model.maybeUndo, Option.none())
  }),
)

it.effect(
  'carries title, priority and date from quick entry into the task dialog',
  () =>
    Effect.gen(function* () {
      const story = yield* loadedStory
      story
        .send(TodayMessage.TickedClock({ now: TODAY }))
        .send(TodayMessage.UpdatedQuickText({ value: 'رزرو قطار' }))
        .send(TodayMessage.ClickedQuickDue({ value: '2026-11-03' }))
        .send(TodayMessage.PickedTaskPriority({ priority: 'high' }))
        .send(TodayMessage.PickedCreateKind({ kind: 'task' }))
      assert.strictEqual(story.model.task.title, 'رزرو قطار')
      assert.strictEqual(story.model.task.priority, 'high')
      assert.deepStrictEqual(
        story.model.task.dueDate,
        Option.some('2026-11-03'),
      )
      story.send(TodayMessage.RequestedCloseCreate())
      assert.strictEqual(story.model.quickText, 'رزرو قطار')
    }),
)
