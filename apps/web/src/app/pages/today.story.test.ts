import { Effect, Option } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Collapsible, CollapsibleEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import {
  mirrorSnapshot,
  mirrorTask,
  mirrorHabit,
  mirrorNote,
} from '../../mirror-fixtures'
import { weekDaysFor } from '../../page/today-model'
import { defaultPreferences } from '../../preferences-model'
import { USER_ID } from '../../test-fixtures'
import { initialSnapshot, type SyncSnapshot } from '../data/sync'
import {
  TaskAction,
  HabitAction,
  ApplyAction,
  EditTask,
  TodayPageNoDeps,
  TodayMessage,
} from './today'

const props = {
  preferences: defaultPreferences(USER_ID, { timeZone: 'Asia/Tehran' }),
}

const now = Date.parse('2026-10-30T09:30:00Z')

const snapshot: SyncSnapshot = {
  ...initialSnapshot(),
  status: 'ready',
  hasHousehold: true,
  maybeUserId: Option.some(USER_ID),
  mirror: mirrorSnapshot({
    tasks: [mirrorTask({ id: 'task' })],
    habits: [mirrorHabit()],
    notes: [mirrorNote({ isPinned: true })],
  }),
}

const page = Effect.gen(function* () {
  const story = yield* Story.make(TodayPageNoDeps, props)
  story.loaded('mirror', snapshot).send(TodayMessage.TickedClock({ now }))

  return story
})

it.effect(
  'discloses the date strip, and selects days without a server query',
  () =>
    Effect.gen(function* () {
      const story = yield* page
      assert.isFalse(story.model.dates)
      story
        .send(TodayMessage.ToggledGroup({ group: 'dates', open: true }))
        .send(TodayMessage.ShiftedWeek({ days: 7 }))
      assert.strictEqual(story.model.selected, '2026-11-06')
      story.send(TodayMessage.SelectedDay({ date: '2026-11-03' }))
      assert.isFalse(story.model.dates)
      story.send(TodayMessage.SelectedDay({ date: null }))
      assert.isNull(story.model.selected)
    }),
)

it.effect('names each day in the open week with its full Persian date', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(TodayPageNoDeps, props)
    scene
      .loaded('mirror', snapshot)
      .subscription('todayClock', TodayMessage.TickedClock({ now }))
    const { weekStart, digits } = props.preferences
    const days = weekDaysFor('2026-10-30', weekStart, digits)

    scene.childEmit(
      Collapsible,
      'dates',
      CollapsibleEvents.Toggled({ open: true, reason: 'trigger-press' }),
    )

    for (const day of days) {
      scene.expect(HtmlLocator.role('button', { name: day.label })).toExist()
    }
  }),
)

it.effect('renders the local task with no pins or permanent setup', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(TodayPageNoDeps, props)
    scene
      .loaded('mirror', snapshot)
      .subscription('todayClock', TodayMessage.TickedClock({ now }))
    scene
      .expect(HtmlLocator.role('button', { name: 'انجام خرید نان' }))
      .toExist()
    scene
      .expect(HtmlLocator.role('heading', { name: 'یادداشت‌های پین‌شده' }))
      .toBeAbsent()
    scene
      .expect(HtmlLocator.role('navigation', { name: 'روزهای این هفته' }))
      .toBeAbsent()
  }),
)

it.effect(
  'keeps eight seconds of undo, pauses for focus, restores the prior started task',
  () =>
    Effect.gen(function* () {
      const story = yield* page

      const action = TaskAction.make({
        id: 'task',
        title: 'خرید نان',
        startedAt: '2026-10-30T09:00:00Z',
        complete: true,
      })

      story
        .send(TodayMessage.ClickedAction({ action }))
        .expectExact(ApplyAction.make({ action }))
        .resolve(ApplyAction, TodayMessage.CompletedAction({ action }))
      story
        .send(TodayMessage.PausedUndo({ paused: true }))
        .send(TodayMessage.TickedUndo())
      assert.strictEqual(story.model.remaining, 8)
      story.send(TodayMessage.PausedUndo({ paused: false }))

      for (let i = 0; i < 7; i++) story.send(TodayMessage.TickedUndo())

      assert.deepStrictEqual(story.model.undo, { ...action, complete: false })
      story.send(TodayMessage.TickedUndo())
      assert.isNull(story.model.undo)
    }),
)

it.effect(
  'undoing a partial log uses the original local day even after midnight',
  () =>
    Effect.gen(function* () {
      const story = yield* page

      const action = HabitAction.make({
        id: 'habit',
        title: 'آب',
        date: '2026-10-30',
        timeZone: 'Asia/Tehran',
        status: 'partial',
      })

      story
        .send(TodayMessage.ClickedAction({ action }))
        .expectExact(ApplyAction.make({ action }))
        .resolve(ApplyAction, TodayMessage.CompletedAction({ action }))
        .send(TodayMessage.TickedClock({ now: now + 86400000 }))
      assert.deepStrictEqual(story.model.undo, { ...action, status: 'clear' })
    }),
)

it.effect('retains the editor on a failed reschedule', () =>
  Effect.gen(function* () {
    const story = yield* page
    const edit = { id: 'task', patch: { dueDate: '2026-11-01' } }
    story
      .send(TodayMessage.ToggledEditor({ id: 'task' }))
      .send(TodayMessage.UpdatedTask(edit))
      .expectExact(EditTask.make(edit))
      .resolve(EditTask, TodayMessage.FailedWrite({ message: 'ذخیره نشد' }))
    assert.strictEqual(story.model.editor, 'task')
    assert.strictEqual(story.model.error, 'ذخیره نشد')
  }),
)
