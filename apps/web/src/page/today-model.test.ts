import { assert, describe, it } from '@effect/vitest'

import {
  HabitFrequency,
  type HabitFrequency as Frequency,
} from '../habits-model'
import { CalendarTiming } from '../lib/calendar-data'
import {
  mirrorTask,
  mirrorSnapshot,
  mirrorEvent,
  mirrorHabit,
  mirrorOccasion,
} from '../mirror-fixtures'
import { boundsFor } from './tasks-model'
import {
  agendaForDay,
  taskCountForDay,
  tasksForDay,
  taskDayOf,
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

describe('the one-day agenda', () => {
  it('groups simultaneous commitments, promoting the current event exactly once', () => {
    const now = mirrorEvent({
      timing: CalendarTiming.timed({
        start: '2026-10-30T09:00:00Z',
        end: '2026-10-30T10:00:00Z',
      }),
    })

    const appointment = mirrorEvent({
      id: '0192f0a0-0000-7000-8000-000000000022',
      timing: CalendarTiming.timed({
        start: '2026-10-30T12:30:00Z',
        end: '2026-10-30T13:00:00Z',
      }),
    })

    const mirror = mirrorSnapshot({
      tasks: [
        ...rows,
        mirrorTask({
          id: 'timed-late',
          dueDate: null,
          dueAt: '2026-10-26T14:00:00Z',
        }),
        mirrorTask({
          id: 'morning',
          dueDate: null,
          dueAt: '2026-10-30T05:30:00Z',
        }),
      ],
      events: [
        appointment,
        now,
        now,
        mirrorEvent({ id: '0192f0a0-0000-7000-8000-000000000033' }),
      ],
      occasions: [
        mirrorOccasion(),
        mirrorOccasion({ originDate: '2026-12-01' }),
      ],
    })

    const agenda = agendaForDay(mirror, bounds.today, ZONE, NOW)
    assert.strictEqual(agenda.next?.start, Date.parse('2026-10-30T09:00:00Z'))
    assert.deepStrictEqual(
      agenda.timed.map(group =>
        group.items.map(item =>
          'event' in item ? item.event.id : item.task.id,
        ),
      ),
      [[now.id], ['morning'], [appointment.id, 'timed']],
    )
    assert.deepStrictEqual(
      agenda.untimed.map(task => task.id),
      ['today'],
    )
    assert.strictEqual(agenda.oldestDays, 4)
    assert.strictEqual(agenda.allDay.length, 1)
    assert.strictEqual(agenda.occasions.length, 1)
    assert.strictEqual(
      agendaForDay(
        mirror,
        bounds.today,
        ZONE,
        Date.parse('2026-10-30T10:00:00Z'),
      ).next?.start,
      Date.parse('2026-10-30T12:30:00Z'),
    )
  })

  it('uses the actual instant around a repeated DST hour', () => {
    const earlier = '2026-11-01T05:45:00Z'
    const later = '2026-11-01T06:10:00Z'

    const tasks = [
      mirrorTask({ id: 'later', dueDate: null, dueAt: later }),
      mirrorTask({ id: 'earlier', dueDate: null, dueAt: earlier }),
    ]

    const agenda = agendaForDay(
      mirrorSnapshot({ tasks }),
      '2026-11-01',
      'America/New_York',
      Date.parse('2026-11-01T05:00:00Z'),
    )

    assert.deepStrictEqual(
      agenda.timed.map(group => group.start),
      [Date.parse(earlier), Date.parse(later)],
    )
  })

  it('only offers unlogged habits due today under the active frequency and weekly quota', () => {
    const habit = (
      id: string,
      frequency: Frequency,
      startedOn = '2025-01-01',
    ) =>
      mirrorHabit({
        id,
        frequency,
        startedOn,
        frequencyHistory: [{ effectiveFrom: startedOn, frequency }],
      })

    const mirror = mirrorSnapshot({
      habits: [
        habit('daily', HabitFrequency.daily()),
        habit('saturday', HabitFrequency.weekdays({ days: [6] })),
        habit('friday', HabitFrequency.weekdays({ days: [5] })),
        habit('future', HabitFrequency.daily(), '2026-11-01'),
        habit('weekly', HabitFrequency.weekly({ times: 1 })),
        habit('missed', HabitFrequency.daily()),
      ],
      habitEntries: [
        {
          id: '1',
          habitId: 'weekly',
          localDate: '2026-10-24',
          timeZone: ZONE,
          status: 'partial',
          version: 1,
          updatedAt: '',
        },
        {
          id: '2',
          habitId: 'missed',
          localDate: bounds.today,
          timeZone: ZONE,
          status: 'missed',
          version: 1,
          updatedAt: '',
        },
      ],
    })

    assert.deepStrictEqual(
      agendaForDay(mirror, bounds.today, ZONE, NOW).habits.map(row => row.id),
      ['daily', 'friday'],
    )
    assert.deepStrictEqual(
      agendaForDay(mirror, bounds.tomorrow, ZONE, NOW).habits,
      [],
    )
  })
})
