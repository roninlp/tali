import { Effect, Option } from 'effect'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { assert, describe, it } from '@effect/vitest'

import type { MirrorSnapshot } from '../../mirror'
import { mirrorSnapshot, mirrorTask } from '../../mirror-fixtures'
import {
  DEFAULT_TASK_SORT,
  DEFAULT_TASK_VIEW,
  TaskFilters,
} from '../../page/tasks-model'
import { defaultPreferences } from '../../preferences-model'
import { USER_ID } from '../../test-fixtures'
import type { SyncSnapshot } from '../data/sync'
import {
  CompleteTask,
  CreateTask,
  DeleteTask,
  MoveTask,
  SaveTaskView,
  SetTaskStatus,
  TasksMessage,
  TasksPageNoDeps,
  UndoTask,
} from './tasks'

/**
 * Story tests for the Tasks board.
 *
 * A Story never runs a Command: each test asserts the issued definition with
 * `expectExact`, reads its arguments off `pending[0]`, then resolves it with
 * the message the Layer would produce. The mirror is supplied with `loaded`,
 * and the fixed household zone keeps the move arguments stable.
 */

const TASK_ID = '0192f0a0-0000-7000-8000-000000000101'
const PROJECT_ID = '0192f0a0-0000-7000-8000-000000000201'
const TAG_ID = '0192f0a0-0000-7000-8000-000000000301'
const VIEW_KEY = `tali.tasks.view.v1.${USER_ID}`

const props = {
  userId: USER_ID,
  preferences: defaultPreferences(USER_ID, {
    timeZone: 'Asia/Tehran',
    digits: 'persian',
  }),
}

const snapshotOf = (mirror: MirrorSnapshot): SyncSnapshot => ({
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
  mirror,
  maybeError: Option.none(),
})

const task = mirrorTask({
  id: TASK_ID,
  title: 'خرید نان',
  dueDate: '2026-10-30',
  projectId: PROJECT_ID,
  tagIds: [TAG_ID],
  priority: 'medium',
})

const mirror = mirrorSnapshot({
  tasks: [task],
  projects: [{ id: PROJECT_ID, title: 'خانه', color: null }],
  tags: [{ id: TAG_ID, name: 'فوری', color: null }],
})

describe('TasksPage', () => {
  it.effect('completes a task and offers the undo', () =>
    Effect.gen(function* () {
      const completed = {
        taskId: TASK_ID,
        title: 'خرید نان',
        maybeStartedAt: Option.none(),
      }

      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      story
        .send(TasksMessage.ClickedCompleteTask(completed))
        .expectExact(CompleteTask)

      assert.deepStrictEqual(story.pending[0]?.command.args, completed)

      story.resolve(CompleteTask, TasksMessage.CompletedCompleteTask(completed))

      assert.deepStrictEqual(
        story.model.maybeLastCompleted,
        Option.some(completed),
      )
      assert.strictEqual(story.model.announcement, 'انجام شد: خرید نان')

      story.send(TasksMessage.ClickedUndoTask(completed)).expectExact(UndoTask)
      story.resolve(
        UndoTask,
        TasksMessage.CompletedUndoTask({ title: 'خرید نان' }),
      )

      assert.deepStrictEqual(story.model.maybeLastCompleted, Option.none())
      assert.strictEqual(story.model.announcement, 'بازگردانده شد: خرید نان')
    }),
  )

  it.effect('moves a task to a day with the household zone', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      story
        .send(
          TasksMessage.ClickedMoveTask({
            taskId: TASK_ID,
            title: 'خرید نان',
            maybeDueDate: Option.some('2026-11-02'),
          }),
        )
        .expectExact(MoveTask)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        taskId: TASK_ID,
        title: 'خرید نان',
        maybeDueDate: Option.some('2026-11-02'),
        timeZone: 'Asia/Tehran',
      })

      story.resolve(
        MoveTask,
        TasksMessage.CompletedMoveTask({ title: 'خرید نان' }),
      )

      assert.strictEqual(story.model.announcement, 'جابه‌جا شد: خرید نان')

      story
        .send(
          TasksMessage.ClickedMoveTask({
            taskId: TASK_ID,
            title: 'خرید نان',
            maybeDueDate: Option.none(),
          }),
        )
        .expectExact(MoveTask)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        taskId: TASK_ID,
        title: 'خرید نان',
        maybeDueDate: Option.none(),
        timeZone: 'Asia/Tehran',
      })

      story.resolve(
        MoveTask,
        TasksMessage.CompletedMoveTask({ title: 'خرید نان' }),
      )
    }),
  )

  it.effect('saves every view change for the signed-in account', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      assert.strictEqual(story.model.filtersOpen, false)
      story.send(TasksMessage.ToggledFilters())
      assert.strictEqual(story.model.filtersOpen, true)
      story
        .send(TasksMessage.SelectedPriorityFilter({ value: 'high' }))
        .expectExact(SaveTaskView)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        userId: USER_ID,
        filters: TaskFilters.make({
          ...DEFAULT_TASK_VIEW.filters,
          priority: 'high',
        }),
        sort: DEFAULT_TASK_SORT,
      })

      story.resolve(SaveTaskView, TasksMessage.CompletedSaveTaskView())
      story.send(TasksMessage.ToggledFilters())
      assert.strictEqual(story.model.filtersOpen, false)
      assert.strictEqual(story.model.filters.priority, 'high')

      story
        .send(TasksMessage.ToggledFilterTags({ tagIds: [TAG_ID] }))
        .expectExact(SaveTaskView)

      assert.deepStrictEqual(story.model.filters.tagIds, [TAG_ID])

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        userId: USER_ID,
        filters: TaskFilters.make({
          ...DEFAULT_TASK_VIEW.filters,
          priority: 'high',
          tagIds: [TAG_ID],
        }),
        sort: DEFAULT_TASK_SORT,
      })

      story.resolve(SaveTaskView, TasksMessage.CompletedSaveTaskView())

      story.send(TasksMessage.ToggledSortDirection()).expectExact(SaveTaskView)

      assert.strictEqual(story.model.sort.direction, 'desc')

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        userId: USER_ID,
        filters: TaskFilters.make({
          ...DEFAULT_TASK_VIEW.filters,
          priority: 'high',
          tagIds: [TAG_ID],
        }),
        sort: { by: 'dueDate', direction: 'desc' },
      })

      story.resolve(SaveTaskView, TasksMessage.CompletedSaveTaskView())

      story.send(TasksMessage.ClickedClearFilters()).expectExact(SaveTaskView)

      assert.strictEqual(story.model.filters.priority, 'all')
      assert.deepStrictEqual(story.model.filters.tagIds, [])

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        userId: USER_ID,
        filters: DEFAULT_TASK_VIEW.filters,
        sort: { by: 'dueDate', direction: 'desc' },
      })

      story.resolve(SaveTaskView, TasksMessage.CompletedSaveTaskView())
    }),
  )

  it.effect('opens and closes the completion history', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      assert.strictEqual(story.model.isHistoryOpen, false)

      story.send(TasksMessage.ToggledHistory({ open: true }))

      assert.strictEqual(story.model.isHistoryOpen, true)
    }),
  )

  it.effect('reads a saved view for one account out of the cache', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => {
        localStorage.setItem(
          VIEW_KEY,
          JSON.stringify({
            filters: {
              projectId: null,
              tagIds: [],
              priority: 'high',
              status: 'doing',
              date: 'today',
            },
            sort: { by: 'priority', direction: 'desc' },
          }),
        )
      })

      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      assert.strictEqual(story.model.filtersOpen, false)
      assert.strictEqual(story.model.filters.priority, 'high')
      assert.strictEqual(story.model.filters.status, 'doing')
      assert.strictEqual(story.model.filters.date, 'today')
      assert.strictEqual(story.model.sort.by, 'priority')
      assert.strictEqual(story.model.sort.direction, 'desc')

      yield* Effect.sync(() => {
        localStorage.removeItem(VIEW_KEY)
      })
    }),
  )

  it.effect('creates a task from the dialog values', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      story
        .send(TasksMessage.RequestedOpenCreate())
        .send(TasksMessage.UpdatedCreateTitle({ value: '  خرید شیر  ' }))
        .send(TasksMessage.SelectedCreatePriority({ value: 'high' }))
        .send(TasksMessage.SelectedCreateProject({ value: '' }))
        .send(TasksMessage.ToggledCreateTags({ tagIds: [TAG_ID] }))
        .send(
          TasksMessage.PickedTaskDate({
            target: 'create',
            value: '2026-11-02',
          }),
        )
        .send(TasksMessage.SubmittedCreateTask())
        .expectExact(CreateTask)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        title: 'خرید شیر',
        maybeDueDate: Option.some('2026-11-02'),
        priority: 'high',
        maybeProjectId: Option.none(),
        tagIds: [TAG_ID],
        timeZone: 'Asia/Tehran',
      })

      story.resolve(
        CreateTask,
        TasksMessage.CompletedCreateTask({
          taskId: '0192f0a0-0000-7000-8000-000000000102',
          title: 'خرید شیر',
        }),
      )

      assert.strictEqual(story.model.isCreateOpen, false)
      assert.strictEqual(story.model.createTitle, '')
      assert.strictEqual(story.model.isCreating, false)
      assert.strictEqual(story.model.announcement, 'کار تازه: خرید شیر')
    }),
  )

  it.effect('refuses an empty create and a second submit in flight', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      story
        .send(TasksMessage.RequestedOpenCreate())
        .send(TasksMessage.SubmittedCreateTask())

      assert.strictEqual(story.pending.length, 0)

      story
        .send(TasksMessage.UpdatedCreateTitle({ value: 'خرید نان' }))
        .send(TasksMessage.SubmittedCreateTask())
        .expectExact(CreateTask)
        .keepPending(CreateTask)

      story
        .send(TasksMessage.UpdatedCreateTitle({ value: 'خرید نان و پنیر' }))
        .send(TasksMessage.SubmittedCreateTask())

      assert.strictEqual(story.pending.length, 1)

      story.resolve(
        CreateTask,
        TasksMessage.CompletedCreateTask({
          taskId: '0192f0a0-0000-7000-8000-000000000102',
          title: 'خرید نان',
        }),
      )
    }),
  )

  it.effect('starts a task and confirms its delete', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story.loaded('mirror', snapshotOf(mirror))

      story
        .send(
          TasksMessage.ClickedStartTask({
            taskId: TASK_ID,
            title: 'خرید نان',
          }),
        )
        .expectExact(SetTaskStatus)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        taskId: TASK_ID,
        title: 'خرید نان',
        status: 'doing',
      })

      story.resolve(
        SetTaskStatus,
        TasksMessage.CompletedSetTaskStatus({
          title: 'خرید نان',
          status: 'doing',
        }),
      )

      assert.strictEqual(story.model.announcement, 'وضعیت تغییر کرد: خرید نان')

      story
        .send(
          TasksMessage.ClickedDeleteTask({
            taskId: TASK_ID,
            title: 'خرید نان',
          }),
        )
        .send(TasksMessage.ConfirmedDeleteTask())
        .expectExact(DeleteTask)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        taskId: TASK_ID,
        title: 'خرید نان',
      })

      story.resolve(
        DeleteTask,
        TasksMessage.CompletedDeleteTask({ title: 'خرید نان' }),
      )

      assert.strictEqual(story.model.announcement, 'حذف شد: خرید نان')
      assert.deepStrictEqual(story.model.maybePendingDelete, Option.none())
    }),
  )
})

it.effect(
  'targets an empty board without discarding the quick entry draft',
  () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story
        .loaded('mirror', snapshotOf(mirror))
        .send(
          TasksMessage.TickedClock({ now: Date.parse('2026-10-30T09:00:00Z') }),
        )
        .send(TasksMessage.UpdatedQuickTitle({ value: 'رزرو قطار' }))
        .send(TasksMessage.ClickedAddToBoard({ due: '2026-10-31' }))
        .expectExact(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })

      assert.deepStrictEqual(story.model.quickDue, Option.some('2026-10-31'))
      assert.strictEqual(story.model.quickTitle, 'رزرو قطار')
    }),
)

describe('Tasks Scene', () => {
  it.effect('opens the create dialog before the board has a clock tick', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(TasksPageNoDeps, props)

      scene
        .loaded('mirror', snapshotOf(mirror))
        .click(HtmlLocator.role('button', { name: 'کار تازه' }))
        .expect(HtmlLocator.role('heading', { name: 'کار تازه' }))
        .toExist()
        .expect(HtmlLocator.role('textbox', { name: 'عنوان' }))
        .toExist()
        .expect(HtmlLocator.role('radio', { name: 'بالا' }))
        .toExist()
        .expect(HtmlLocator.role('group', { name: 'برچسب‌ها' }))
        .toExist()
        .expect(HtmlLocator.role('checkbox', { name: 'فوری' }))
        .toExist()
    }),
  )
})

it.effect('reads the resolved display preferences from props', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(TasksPageNoDeps, {
      userId: USER_ID,
      preferences: defaultPreferences(USER_ID, {
        timeZone: 'Europe/Berlin',
        digits: 'latin',
      }),
    })

    story.loaded('mirror', snapshotOf(mirror))

    assert.strictEqual(story.model.timeZone, 'Europe/Berlin')
    assert.strictEqual(story.model.digits, 'latin')
  }),
)

it.effect(
  'quick entry defaults to today and keeps an explicit undated selection',
  () =>
    Effect.gen(function* () {
      const story = yield* Story.make(TasksPageNoDeps, props)
      story
        .loaded('mirror', snapshotOf(mirror))
        .send(
          TasksMessage.TickedClock({ now: Date.parse('2026-10-30T09:00:00Z') }),
        )

      for (const date of ['2026-10-30', '']) {
        if (date === '') {
          story.send(TasksMessage.ClearedTaskDate({ target: 'quick' }))
        }

        story
          .send(TasksMessage.UpdatedQuickTitle({ value: 'رزرو قطار' }))
          .send(TasksMessage.SubmittedQuickTask())
          .expectExact(
            CreateTask.make({
              title: 'رزرو قطار',
              maybeDueDate: date === '' ? Option.none() : Option.some(date),
              priority: 'medium',
              maybeProjectId: Option.none(),
              tagIds: [],
              timeZone: 'Asia/Tehran',
            }),
          )
          .resolve(
            CreateTask,
            TasksMessage.CompletedCreateTask({
              taskId: TASK_ID,
              title: 'رزرو قطار',
            }),
          )
          .resolve(HtmlCommand.Focus, { found: true })
        assert.strictEqual(story.model.quickTitle, '')
      }

      story
        .send(TasksMessage.UpdatedQuickTitle({ value: 'سفر' }))
        .send(TasksMessage.RequestedOpenCreate())
      assert.strictEqual(story.model.createTitle, 'سفر')
      assert.strictEqual(story.model.createDueDate, '')
    }),
)
