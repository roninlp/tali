import { assert, describe, it } from '@effect/vitest'

import { mirrorTask } from '../mirror-fixtures'
import {
  boundsFor,
  overlayPendingToday,
  taskCountForDay,
  tasksForDay,
  taskDayOf,
  type TodayView,
} from './today-model'

/**
 * The day board behind the Today dashboard's week strip: which tasks belong to
 * a day, which ones are late, and which were completed on it.
 *
 * The fixed instant is Friday morning in Tehran, so the wall date is
 * 2026-10-30 and "yesterday" is a whole local day earlier.
 */

const NOW = Date.parse('2026-10-30T09:30:00.000Z')
const ZONE = 'Asia/Tehran'

const bounds = boundsFor(ZONE, NOW)

const rows = [
  mirrorTask({ id: 'today', title: 'خرید نان' }),
  mirrorTask({ id: 'tomorrow', title: 'تماس با مشتری', dueDate: '2026-10-31' }),
  mirrorTask({ id: 'late', title: 'تمدید بیمه', dueDate: '2026-10-28' }),
  mirrorTask({
    id: 'timed',
    title: 'جلسهٔ تیم',
    dueDate: null,
    dueAt: '2026-10-30T12:30:00.000Z',
  }),
  mirrorTask({
    id: 'done-today',
    title: 'پاسخ به ایمیل‌ها',
    status: 'done',
    completedAt: '2026-10-30T06:00:00.000Z',
  }),
  mirrorTask({
    id: 'done-yesterday',
    title: 'مرتب کردن میز',
    status: 'done',
    completedAt: '2026-10-29T06:00:00.000Z',
  }),
  mirrorTask({ id: 'no-date', title: 'صندوق ورودی', dueDate: null }),
]

describe('tasksForDay', () => {
  it('groups today into late, active and done', () => {
    const day = tasksForDay(rows, bounds.today, ZONE, NOW)

    assert.deepStrictEqual(
      day.late.map(task => task.id),
      ['late'],
    )
    // Timed work reads by the clock before the all-day work.
    assert.deepStrictEqual(
      day.active.map(task => task.id),
      ['timed', 'today'],
    )
    assert.deepStrictEqual(
      day.done.map(task => task.id),
      ['done-today'],
    )
  })

  it('shows a future day without carrying overdue work over', () => {
    const day = tasksForDay(rows, bounds.tomorrow, ZONE, NOW)

    assert.deepStrictEqual(day.late, [])
    assert.deepStrictEqual(
      day.active.map(task => task.id),
      ['tomorrow'],
    )
    assert.deepStrictEqual(day.done, [])
  })
})

describe('taskDayOf', () => {
  it('uses the date, else the local day of the instant', () => {
    const timed = rows.find(task => task.id === 'timed')
    const dated = rows.find(task => task.id === 'today')
    const inbox = rows.find(task => task.id === 'no-date')

    assert.isDefined(timed)
    assert.isDefined(dated)
    assert.isDefined(inbox)

    assert.strictEqual(taskDayOf(timed!, ZONE), '2026-10-30')
    assert.strictEqual(taskDayOf(dated!, ZONE), '2026-10-30')
    assert.isNull(taskDayOf(inbox!, ZONE))
  })
})

describe('taskCountForDay', () => {
  it('counts only open tasks dated that day', () => {
    assert.strictEqual(taskCountForDay(rows, bounds.today, ZONE), 2)
    assert.strictEqual(taskCountForDay(rows, bounds.tomorrow, ZONE), 1)
    assert.strictEqual(taskCountForDay(rows, '2026-10-28', ZONE), 1)
  })
})

describe('overlayPendingToday', () => {
  const view = (task: ReturnType<typeof mirrorTask>): TodayView => ({
    today: '2026-10-30',
    tomorrow: '2026-10-31',
    timeZone: ZONE,
    tasks: [task],
    notes: [],
    counts: { tasks: 1, overdue: 0, notes: 0 },
  })

  const serverTask = mirrorTask({
    id: 'task-1',
    dueDate: '2026-10-30',
    updatedAt: '2026-10-29T08:00:00.000Z',
  })

  it('keeps a locally completed task out after its outbox entry drains', () => {
    const completed = mirrorTask({
      id: 'task-1',
      dueDate: '2026-10-30',
      status: 'done',
      completedAt: '2026-10-30T09:00:00.000Z',
      updatedAt: '2026-10-30T09:00:00.000Z',
    })

    // The `/today` read raced the push and still answers with the open row.
    const merged = overlayPendingToday(
      view(serverTask),
      { tasks: [completed], notes: [] },
      [],
      [],
      NOW,
    )

    assert.deepStrictEqual(
      merged.tasks.map(task => task.id),
      [],
    )
  })

  it('lets a newer server edit reopen the task', () => {
    const completed = mirrorTask({
      id: 'task-1',
      dueDate: '2026-10-30',
      status: 'done',
      completedAt: '2026-10-30T09:00:00.000Z',
      updatedAt: '2026-10-30T09:00:00.000Z',
    })

    const reopened = {
      ...serverTask,
      updatedAt: '2026-10-30T10:00:00.000Z',
    }

    const merged = overlayPendingToday(
      view(reopened),
      { tasks: [completed], notes: [] },
      [],
      [],
      NOW,
    )

    assert.deepStrictEqual(
      merged.tasks.map(task => task.id),
      ['task-1'],
    )
  })
})
