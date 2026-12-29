import { Array } from 'effect'

import {
  JALALI_MONTHS,
  JALALI_WEEKDAYS,
  LocalDate,
  eventOccurrences,
  isTimedEventTiming,
  formatJalaliDate,
  jalaliWeek,
  localDateStartInstant,
  localDateIn,
  localizeDigits,
  toJalaliDate,
  toJalaliFields,
  type EventOccurrence,
  type Digits,
  type WeekStart,
} from '@tali/domain'

import { habitStatsFor, type HabitEntryRow } from '../habits-model'
import { dateTimeFormat } from '../lib/date-format'
import { eventSourceOf, eventSourceWithDomainTiming } from '../lib/event-writes'
import { upcomingOccasions } from '../lib/occasion-writes'
import { sortTasks, type MirrorSnapshot, type TaskRow } from '../mirror'
import { boundsFor, shiftLocalDate } from './tasks-model'

export interface WeekDay {
  readonly key: string
  readonly shortWeekday: string
  readonly day: string
  readonly label: string
  readonly isToday: boolean
}

/** The seven Jalali days of today's week, honoring the saved preferences. */
export const weekDaysFor = (
  today: string,
  weekStart: WeekStart,
  digits: Digits,
): ReadonlyArray<WeekDay> => {
  const date = toJalaliDate(today)

  return Array.map(jalaliWeek(date, weekStart), day => {
    const fields = toJalaliFields(day)

    const weekday =
      JALALI_WEEKDAYS[day.withCalendar('iso8601').dayOfWeek - 1] ?? ''

    const month = JALALI_MONTHS[fields.month - 1] ?? ''
    const localizedDay = localizeDigits(fields.day, digits)

    return {
      key: day.withCalendar('iso8601').toString(),
      shortWeekday: weekday.charAt(0),
      day: localizedDay,
      label: `${weekday} ${localizedDay} ${month}`,
      isToday: day.equals(date),
    }
  })
}

export const formatTodayHeading = (today: string, digits: Digits): string =>
  formatJalaliDate(toJalaliDate(today), { digits })

/** «چهارشنبه ۱۰» — a due chip's label for a day that is not today/tomorrow. */
export const shortDayLabel = (date: string, digits: Digits): string => {
  const day = toJalaliDate(date)
  const fields = toJalaliFields(day)

  const weekday =
    JALALI_WEEKDAYS[day.withCalendar('iso8601').dayOfWeek - 1] ?? ''

  return `${weekday} ${localizeDigits(fields.day, digits)}`
}

export interface ZoneTime {
  readonly hour: number
  readonly minute: number
}

/** Resolve a UTC instant's wall clock in the household's zone. */
export const zoneTime = (iso: string, timeZone: string): ZoneTime => {
  const parts = dateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso))

  const read = (type: string): number =>
    Number(parts.find(part => part.type === type)?.value ?? '0')

  return { hour: read('hour'), minute: read('minute') }
}

export const timeLabel = (
  iso: string,
  timeZone: string,
  digits: Digits,
): string => {
  const { hour, minute } = zoneTime(iso, timeZone)

  return localizeDigits(
    `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    digits,
  )
}

export const taskDayOf = (task: TaskRow, timeZone: string): string | null =>
  task.dueAt === null ? task.dueDate : localDateIn(task.dueAt, timeZone)

export const taskCountForDay = (
  tasks: ReadonlyArray<TaskRow>,
  day: string,
  timeZone: string,
) =>
  tasks.filter(
    task => task.status !== 'done' && taskDayOf(task, timeZone) === day,
  ).length

/** Each immutable mirror array is a revision. Keep just the last requested
 * window per revision. In particular a clock tick or keystroke shouldn't
 * expand every recurring event or reformat thousands of completed dates. */
const byWindow = <Rows extends object, Result>(
  project: (rows: Rows, day: string, zone: string, today: string) => Result,
) => {
  const cache = new WeakMap<Rows, { key: string; value: Result }>()

  return (rows: Rows, day: string, zone: string, today: string) => {
    const key = [day, zone, today].join('/')
    const hit = cache.get(rows)

    if (hit?.key === key) return hit.value

    const value = project(rows, day, zone, today)
    cache.set(rows, { key, value })

    return value
  }
}

const taskWindow = byWindow(
  (tasks: ReadonlyArray<TaskRow>, day, timeZone, today) => {
    const start = Date.parse(localDateStartInstant(day, timeZone))

    const end = Date.parse(
      localDateStartInstant(shiftLocalDate(day, 1), timeZone),
    )

    const active: TaskRow[] = []
    const late: TaskRow[] = []
    const done: TaskRow[] = []

    for (const task of tasks) {
      if (task.status === 'done') {
        const completed = Date.parse(task.completedAt ?? '')

        if (completed >= start && completed < end) done.push(task)

        continue
      }

      const due = Date.parse(task.dueAt ?? '')

      if (
        task.dueAt === null ? task.dueDate === day : due >= start && due < end
      )
        active.push(task)
      else if (
        day === today &&
        (task.dueAt === null
          ? task.dueDate !== null && task.dueDate < day
          : due < start)
      )
        late.push(task)
    }

    return {
      active: [...sortTasks(active)].sort(
        (a, b) =>
          (a.dueAt ? Date.parse(a.dueAt) : Infinity) -
          (b.dueAt ? Date.parse(b.dueAt) : Infinity),
      ),
      late: late.sort((a, b) =>
        (taskDayOf(a, timeZone) ?? '').localeCompare(
          taskDayOf(b, timeZone) ?? '',
        ),
      ),
      done: done.sort(
        (a, b) =>
          Date.parse(b.completedAt ?? '') - Date.parse(a.completedAt ?? ''),
      ),
    }
  },
)

export const tasksForDay = (
  tasks: ReadonlyArray<TaskRow>,
  day: string,
  timeZone: string,
  now: number,
) => taskWindow(tasks, day, timeZone, boundsFor(timeZone, now).today)

const eventWindow = byWindow((rows: MirrorSnapshot['events'], day, timeZone) =>
  eventOccurrences({
    events: rows.map(row => eventSourceWithDomainTiming(eventSourceOf(row))),
    from: LocalDate.make(day),
    to: LocalDate.make(day),
    timeZone,
  }),
)

const occasionWindow = byWindow((rows: MirrorSnapshot['occasions'], day) =>
  upcomingOccasions(rows, day)
    .filter(entry => entry.occurrence?.date === day)
    .map(entry => entry.occasion),
)

const habitWindow = byWindow((entries: MirrorSnapshot['habitEntries'], day) => {
  const start = shiftLocalDate(day, -6)
  const grouped = new Map<string, HabitEntryRow[]>()

  for (const entry of entries) {
    if (entry.localDate < start || entry.localDate > day) continue

    const items = grouped.get(entry.habitId) ?? []
    items.push(entry)
    grouped.set(entry.habitId, items)
  }

  return grouped
})

/** Asking the domain for the open period only needs this counting week.
 * Frequency changes at a weekly boundary take effect on Saturday. */
const dueHabits = (mirror: MirrorSnapshot, day: string) => {
  const entries = habitWindow(mirror.habitEntries, day, '', day)
  const start = shiftLocalDate(day, -6)

  return mirror.habits.filter(habit => {
    if (habit.startedOn > day) return false

    const recent = entries.get(habit.id) ?? []

    if (recent.some(entry => entry.localDate === day)) return false

    const startedOn = habit.startedOn > start ? habit.startedOn : start

    const frequency =
      [...habit.frequencyHistory]
        .reverse()
        .find(era => era.effectiveFrom <= startedOn)?.frequency ??
      habit.frequency

    const { open } = habitStatsFor(
      {
        ...habit,
        startedOn,
        frequencyHistory: [
          { effectiveFrom: startedOn, frequency },
          ...habit.frequencyHistory.filter(
            era => era.effectiveFrom > startedOn,
          ),
        ],
      },
      recent,
      day,
      7,
    )

    return open !== null && !open.satisfied
  })
}

export type Commitment =
  | { readonly task: TaskRow; readonly instant: string }
  | {
      readonly event: EventOccurrence
      readonly instant: string
      readonly end: number
    }

export interface TimeGroup {
  readonly start: number
  readonly items: Commitment[]
}

/** One source of truth for the agenda and keyboard traversal. A commitment
 * is promoted as part of its time group, never copied into a Next card. */
export const agendaForDay = (
  mirror: MirrorSnapshot,
  day: string,
  timeZone: string,
  now: number,
) => {
  const today = boundsFor(timeZone, now).today
  const tasks = taskWindow(mirror.tasks, day, timeZone, today)
  const events = eventWindow(mirror.events, day, timeZone, today)
  const allDay: EventOccurrence[] = []
  const untimed: TaskRow[] = []
  const times = new Map<number, TimeGroup>()

  const add = (item: Commitment) => {
    const start = Date.parse(item.instant)
    const group = times.get(start) ?? { start, items: [] }
    group.items.push(item)
    times.set(start, group)
  }

  for (const event of events) {
    if (isTimedEventTiming(event.timing))
      add({
        event,
        instant: event.timing.start,
        end: Date.parse(event.timing.end),
      })
    else allDay.push(event)
  }

  for (const task of tasks.active) {
    if (task.dueAt === null) untimed.push(task)
    else add({ task, instant: task.dueAt })
  }

  const groups = [...times.values()].sort((a, b) => a.start - b.start)

  const next = groups.find(
    group =>
      group.start >= now ||
      group.items.some(item => 'event' in item && item.end > now),
  )

  const timed = next
    ? [next, ...groups.filter(group => group !== next)]
    : groups

  const oldest = tasks.late[0]
  const oldestDate = oldest ? taskDayOf(oldest, timeZone) : null

  return {
    timed,
    next,
    allDay,
    untimed,
    late: tasks.late,
    done: tasks.done,
    oldestDays: oldestDate
      ? toJalaliDate(oldestDate).until(toJalaliDate(day)).days
      : 0,
    habits: day === today ? dueHabits(mirror, day) : [],
    occasions: occasionWindow(mirror.occasions, day, timeZone, today),
  }
}

export type DayAgenda = ReturnType<typeof agendaForDay>
