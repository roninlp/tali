import { Array, Option, Schema } from 'effect'

import {
  JALALI_MONTHS,
  JALALI_WEEKDAYS,
  formatJalaliDate,
  jalaliWeek,
  localDateIn,
  localizeDigits,
  normalizeDashboardSectionOrder,
  taskBucketOf,
  toJalaliDate,
  toJalaliFields,
} from '@tali/domain'
import type { Digits, TaskBucketBounds, WeekStart } from '@tali/domain'

import { dateTimeFormat } from '../lib/date-format'
import { overlayRowsById } from '../lib/overlay'
import type { TodayReadModel } from '../lib/today-api'
import type { NoteRow, TaskRow } from '../mirror'
import {
  noteRowFromServer,
  pendingIdSetOf,
  sortNotes,
  sortTasks,
  taskRowFromServer,
} from '../mirror'
import {
  boundsFor,
  dueLabel,
  shiftLocalDate,
  validTimeZone,
} from './tasks-model'

/**
 * The date and due-label helpers are the task board's: both pages read the
 * same rows through the same Jalali formatting. Re-exported here so the
 * dashboard keeps one import boundary.
 */
export { boundsFor, dueLabel, shiftLocalDate, validTimeZone }

/**
 * The Today dashboard's pure client model and its formatting.
 *
 * Two inputs feed one view:
 *
 * - **server** — the `GET /today` read model, when the device is online with an
 *   empty outbox;
 * - **mirror** — the IndexedDB rows, aggregated with the same domain bucketing
 *   the server uses, so an offline boot or an API outage still paints the
 *   daily picture.
 *
 * Both paths return the same `TodayView`, so the renderer never branches on
 * connectivity. A pending local write is overlaid on the server model until the
 * outbox drains and a fresh 200 replaces it; dirty keys keep an acknowledged
 * write from flashing back when a stale read model arrives.
 */

export const DashboardSection = Schema.Literals([
  'tasks',
  'events',
  'reminders',
  'habits',
  'notes',
])

export type DashboardSection = typeof DashboardSection.Type

export const SECTION_TITLES: Readonly<Record<DashboardSection, string>> = {
  tasks: 'کارهای امروز',
  events: 'رویدادها',
  reminders: 'یادآورها',
  habits: 'عادت‌ها',
  notes: 'یادداشت‌های پین‌شده',
}

export const DashboardSectionMove = Schema.Literals(['up', 'down'])

export type DashboardSectionMove = typeof DashboardSectionMove.Type

export const HabitWindow = Schema.Literals([7, 30, 90])

export type HabitWindow = typeof HabitWindow.Type

export interface TodayCounts {
  readonly tasks: number
  readonly overdue: number
  readonly notes: number
}

export interface TodayView {
  readonly today: string
  readonly tomorrow: string
  readonly timeZone: string
  readonly tasks: ReadonlyArray<TaskRow>
  readonly notes: ReadonlyArray<NoteRow>
  readonly counts: TodayCounts
}

export const sectionOrderOf = (
  order: ReadonlyArray<string>,
): ReadonlyArray<DashboardSection> => normalizeDashboardSectionOrder(order)

const placementOf = (task: TaskRow, bounds: TaskBucketBounds) =>
  taskBucketOf(
    { dueAt: task.dueAt, dueDate: task.dueDate, status: task.status },
    bounds,
  )

export const isOverdue = (task: TaskRow, bounds: TaskBucketBounds): boolean =>
  placementOf(task, bounds) === 'overdue'

const isTodayTask = (task: TaskRow, bounds: TaskBucketBounds): boolean => {
  const placement = placementOf(task, bounds)

  return placement === 'overdue' || placement === 'today'
}

const countsOf = (
  tasks: ReadonlyArray<TaskRow>,
  notes: ReadonlyArray<NoteRow>,
  bounds: TaskBucketBounds,
): TodayCounts => ({
  tasks: Array.length(tasks),
  overdue: Array.filter(tasks, task => isOverdue(task, bounds)).length,
  notes: Array.length(notes),
})

export const fromServerToday = (model: TodayReadModel): TodayView => {
  const tasks = Array.map(model.tasks, taskRowFromServer)

  const notes = Array.filter(
    Array.map(model.notes, noteRowFromServer),
    note => note.isPinned && !note.isArchived,
  )

  return {
    today: model.today,
    tomorrow: model.tomorrow,
    timeZone: model.timeZone,
    tasks,
    notes: sortNotes(notes),
    counts: model.counts,
  }
}

export const fromMirrorToday = (
  mirror: {
    readonly tasks: ReadonlyArray<TaskRow>
    readonly notes: ReadonlyArray<NoteRow>
  },
  timeZone: string,
  now: number,
): TodayView => {
  const zone = validTimeZone(timeZone)
  const bounds = boundsFor(zone, now)

  const tasks = Array.filter(
    mirror.tasks,
    task => task.status !== 'done' && isTodayTask(task, bounds),
  )

  const notes = Array.filter(
    mirror.notes,
    note => note.isPinned && !note.isArchived,
  )

  return {
    today: bounds.today,
    tomorrow: bounds.tomorrow,
    timeZone: zone,
    tasks: sortTasks(tasks),
    notes: sortNotes(notes),
    counts: countsOf(tasks, notes, bounds),
  }
}

/**
 * Ids the mirror holds a version of at least as new as the read model's.
 *
 * A local write lands in the mirror immediately but reaches the server only
 * when the outbox drains, so a `/today` read can answer with the row as it was
 * before the push. Those rows are the overlay's business even with an empty
 * outbox; rows the server has since edited are not.
 */
const newerMirrorTaskIds = (
  base: ReadonlyArray<TaskRow>,
  mirror: ReadonlyArray<TaskRow>,
): ReadonlyArray<string> => {
  const updatedAtById = new Map(base.map(task => [task.id, task.updatedAt]))

  return Array.flatMap(mirror, task => {
    const serverUpdatedAt = updatedAtById.get(task.id)

    return serverUpdatedAt === undefined || task.updatedAt >= serverUpdatedAt
      ? [task.id]
      : []
  })
}

/**
 * Overlay unsent local writes on the read model.
 *
 * A local completion/move/quick-add is visible in the mirror immediately but
 * has not reached the server, so the read model would otherwise still show the
 * old row (and blanking the whole model would hide tasks the mirror has never
 * seen). Merging the pending mirror rows over their server rows keeps the rest
 * of the picture intact until the outbox drains and the ETag refreshes.
 */
export const overlayPendingToday = (
  base: TodayView,
  mirror: {
    readonly tasks: ReadonlyArray<TaskRow>
    readonly notes: ReadonlyArray<NoteRow>
  },
  pending: ReadonlyArray<string>,
  dirty: ReadonlyArray<string>,
  now: number,
): TodayView => {
  const bounds = boundsFor(base.timeZone, now)
  const keys = [...pending, ...dirty]
  const noteOverlayIds = pendingIdSetOf('note', keys)

  const tasks = Array.filter(
    overlayRowsById({
      base: base.tasks,
      mirror: mirror.tasks,
      // The mirror also wins for a row it holds a newer version of, even with
      // an empty outbox: a `/today` read can answer with the row as it was
      // before the push raced it, and without this a just-completed task
      // reappears once its outbox entry drains. A server edit made after the
      // local write is newer, so it still wins.
      overlayIds: new Set([
        ...pendingIdSetOf('task', keys),
        ...newerMirrorTaskIds(base.tasks, mirror.tasks),
      ]),
      merge: (_maybeBase, row) => row,
    }),
    task => task.status !== 'done' && isTodayTask(task, bounds),
  )

  const notes = overlayRowsById({
    base: base.notes,
    mirror: mirror.notes,
    overlayIds: noteOverlayIds,
    merge: (_maybeBase, row) => row,
  })

  const pinnedNotes = Array.filter(
    notes,
    note => note.isPinned && !note.isArchived,
  )

  return {
    today: base.today,
    tomorrow: base.tomorrow,
    timeZone: base.timeZone,
    tasks: sortTasks(tasks),
    notes: sortNotes(pinnedNotes),
    counts: countsOf(tasks, pinnedNotes, bounds),
  }
}

export type ViewInput = Readonly<{
  maybeServer: Option.Option<TodayReadModel>
  mirror: {
    readonly tasks: ReadonlyArray<TaskRow>
    readonly notes: ReadonlyArray<NoteRow>
  }
  pendingKeys: ReadonlyArray<string>
  dirtyKeys: ReadonlyArray<string>
  isOnline: boolean
  timeZone: string
  now: number
}>

/** Paint the day: the server model when it is current, otherwise the mirror. */
export const todayView = (input: ViewInput): TodayView => {
  const local = fromMirrorToday(input.mirror, input.timeZone, input.now)

  return Option.match(input.maybeServer, {
    onNone: () => local,
    onSome: server => {
      const isCurrent = input.isOnline && server.today === local.today

      return isCurrent
        ? overlayPendingToday(
            fromServerToday(server),
            input.mirror,
            input.pendingKeys,
            input.dirtyKeys,
            input.now,
          )
        : local
    },
  })
}

// ── Dates and copy ───────────────────────────────────────────────────────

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

export const zoneMinutes = (iso: string, timeZone: string): number => {
  const { hour, minute } = zoneTime(iso, timeZone)

  return hour * 60 + minute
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

/** Timed work reads top-to-bottom by the clock; all-day work follows it. */
export const orderedTasks = (
  tasks: ReadonlyArray<TaskRow>,
  timeZone: string,
): ReadonlyArray<TaskRow> =>
  [...tasks].sort((left, right) => {
    const leftMinutes =
      left.dueAt === null ? null : zoneMinutes(left.dueAt, timeZone)

    const rightMinutes =
      right.dueAt === null ? null : zoneMinutes(right.dueAt, timeZone)

    if (leftMinutes === null && rightMinutes === null) {
      return 0
    }

    if (leftMinutes === null) {
      return 1
    }

    if (rightMinutes === null) {
      return -1
    }

    return leftMinutes < rightMinutes ? -1 : leftMinutes > rightMinutes ? 1 : 0
  })

const timedTasks = (
  tasks: ReadonlyArray<TaskRow>,
  timeZone: string,
): ReadonlyArray<TaskRow> =>
  Array.filter(orderedTasks(tasks, timeZone), task => task.dueAt !== null)

export const nextTimedTask = (
  tasks: ReadonlyArray<TaskRow>,
  timeZone: string,
  now: number,
): TaskRow | undefined => {
  const deadline = zoneMinutes(new Date(now).toISOString(), timeZone)

  return Array.findFirst(
    timedTasks(tasks, timeZone),
    task => zoneMinutes(task.dueAt ?? '', timeZone) >= deadline,
  ).pipe(Option.getOrUndefined)
}

// ── Day view ─────────────────────────────────────────────────────────────

/** The wall day a task belongs to: its date, else the local day of its instant. */
export const taskDayOf = (task: TaskRow, timeZone: string): string | null =>
  task.dueDate ??
  (task.dueAt === null ? null : localDateIn(task.dueAt, timeZone))

export interface DayTasks {
  /** Open tasks dated before the selected day; only filled for today. */
  readonly late: ReadonlyArray<TaskRow>
  /** Open tasks dated the selected day, timed work first. */
  readonly active: ReadonlyArray<TaskRow>
  /** Tasks completed on the selected day, most recent first. */
  readonly done: ReadonlyArray<TaskRow>
}

/**
 * One day's board, read from the mirror. The server read model only answers
 * "today", so a past or future day is local-only: that is honest for a
 * local-first app and keeps the week strip usable offline.
 */
export const tasksForDay = (
  tasks: ReadonlyArray<TaskRow>,
  day: string,
  timeZone: string,
  now: number,
): DayTasks => {
  const bounds = boundsFor(timeZone, now)
  const late: TaskRow[] = []
  const active: TaskRow[] = []
  const done: TaskRow[] = []

  for (const task of tasks) {
    if (task.status === 'done') {
      const completedOn =
        task.completedAt === null
          ? null
          : localDateIn(task.completedAt, timeZone)

      if (completedOn === day) {
        done.push(task)
      }

      continue
    }

    const taskDay = taskDayOf(task, timeZone)

    if (taskDay === day) {
      active.push(task)
    } else if (
      day === bounds.today &&
      taskDay !== null &&
      taskDay < bounds.today
    ) {
      late.push(task)
    }
  }

  return {
    late: orderedTasks(sortTasks(late), timeZone),
    active: orderedTasks(sortTasks(active), timeZone),
    done: [...done].sort((left, right) =>
      (right.completedAt ?? '').localeCompare(left.completedAt ?? ''),
    ),
  }
}

/** How many open tasks the day strip shows a dot for. */
export const taskCountForDay = (
  tasks: ReadonlyArray<TaskRow>,
  day: string,
  timeZone: string,
): number =>
  Array.filter(
    tasks,
    task => task.status !== 'done' && taskDayOf(task, timeZone) === day,
  ).length
