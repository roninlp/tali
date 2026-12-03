import { Match, Schema, Struct } from 'effect'

import {
  CaptureDraft,
  allDayEventTiming,
  dailyHabitFrequency,
  dailyReminderRepeat,
  intervalReminderRepeat,
  isAllDayEventTiming,
  isDailyReminderRepeat,
  isEventCaptureDraft,
  isHabitCaptureDraft,
  isIntervalReminderRepeat,
  isReminderCaptureDraft,
  isTaskCaptureDraft,
  isTimedEventTiming,
  isWeekdaysHabitFrequency,
  isWeeklyHabitFrequency,
  isWeeklyReminderRepeat,
  needsInput,
  onceReminderRepeat,
  timedEventTiming,
  weekdaysHabitFrequency,
  weeklyHabitFrequency,
  weeklyReminderRepeat,
} from '@tali/domain'

import { instantOf, instantPartsOf, isInstant } from '../../lib/capture-instant'
import { PickerMode } from '../ui/picker'

/**
 * The pure review-card model behind the Capture screen.
 *
 * The Foldkit page carried these helpers inline with its update function. Here
 * they are framework-free again, so the Effect UI page only folds messages into
 * them and the draft rules stay testable on their own. `CaptureDraft` comes
 * from `@tali/domain`; nothing here re-implements the domain constructors or
 * the instant helpers in `src/lib/capture-instant.ts`.
 */

export const CapturePhase = Schema.Literals([
  'idle',
  'dissecting',
  'review',
  'committing',
  'result',
])

export type CapturePhase = typeof CapturePhase.Type

export const CaptureCard = Schema.Struct({
  /** Stable list key; drafts themselves have no id until they become rows. */
  cardId: Schema.String,
  draft: CaptureDraft,
  title: Schema.String,
  isDiscarded: Schema.Boolean,
})

export type CaptureCard = typeof CaptureCard.Type

/** The six picker targets a card exposes: three draft fields and three answers. */
export const CapturePickerKind = Schema.Literals([
  'card',
  'card-instant',
  'card-instant-date',
  'need-time',
  'need-date',
  'need-datetime',
])

export type CapturePickerKind = typeof CapturePickerKind.Type

/** The picker dialog a card opened, with the draft field it will write. */
export const CapturePicker = Schema.Struct({
  kind: CapturePickerKind,
  index: Schema.Int,
  field: Schema.String,
  mode: PickerMode,
  value: Schema.String,
  title: Schema.String,
})

export type CapturePicker = typeof CapturePicker.Type

export const pickerTitle = (mode: PickerMode): string => {
  if (mode === 'date') return 'انتخاب تاریخ'

  if (mode === 'time') return 'انتخاب ساعت'

  return 'انتخاب تاریخ و ساعت'
}

/** The draft a card commits: its edited title, or the model's own default. */
export const cardToDraft = (card: CaptureCard): CaptureDraft => {
  const title = card.title.trim()

  return Struct.assign(card.draft, { title: title === '' ? undefined : title })
}

const answeredFieldsOf = (field: string): ReadonlyArray<string> => {
  if (field === 'timing' || field === 'timing.date') {
    return ['timing', 'timing.start', 'timing.end', 'start', 'end']
  }

  if (field === 'timing.start' || field === 'start') {
    return ['timing', 'timing.start', 'start']
  }

  if (field === 'timing.end' || field === 'end') return ['timing.end', 'end']

  return [field]
}

const withoutMissing = (draft: CaptureDraft, field: string): CaptureDraft =>
  Struct.assign(draft, {
    missing: draft.missing.filter(
      entry => !answeredFieldsOf(field).includes(entry.field),
    ),
  })

/**
 * Write one structural draft field. Task due dates and times are mutually
 * exclusive; event timings are derived from the picker's local value; a habit
 * keeps a bare clock time; a reminder's once-fire field is a UTC instant.
 */
export const setDraftField = (
  draft: CaptureDraft,
  field: string,
  value: string,
): CaptureDraft => {
  if (isTaskCaptureDraft(draft)) {
    if (field === 'dueDate') {
      return Struct.assign(draft, {
        dueDate: value === '' ? undefined : value,
        dueAt: undefined,
      })
    }

    if (field === 'dueAt') {
      if (value === '') {
        return Struct.assign(draft, { dueAt: undefined, dueDate: undefined })
      }

      if (!isInstant(value)) return draft

      return Struct.assign(draft, { dueAt: value, dueDate: undefined })
    }

    return draft
  }

  if (isEventCaptureDraft(draft)) {
    if (field === 'timing' || field === 'timing.date') {
      if (value === '') return Struct.assign(draft, { timing: undefined })

      if (value.includes('T')) {
        const end = new Date(Date.parse(value) + 60 * 60 * 1000).toISOString()

        return Struct.assign(draft, {
          timing: timedEventTiming(value, end),
        })
      }

      return Struct.assign(draft, {
        timing: allDayEventTiming(value),
      })
    }

    if (field === 'timing.start' || field === 'start') {
      if (value === '' || !isInstant(value)) return draft
      const current = draft.timing

      const end =
        current !== undefined && isTimedEventTiming(current)
          ? current.end
          : new Date(Date.parse(value) + 60 * 60 * 1000).toISOString()

      return Struct.assign(draft, {
        timing: timedEventTiming(value, end),
      })
    }

    if (field === 'timing.end' || field === 'end') {
      if (value === '' || !isInstant(value)) return draft
      const current = draft.timing

      const start =
        current !== undefined && isTimedEventTiming(current)
          ? current.start
          : value

      return Struct.assign(draft, {
        timing: timedEventTiming(start, value),
      })
    }

    return draft
  }

  if (isHabitCaptureDraft(draft)) {
    if (field === 'reminderTime') {
      return Struct.assign(draft, {
        reminderTime: value === '' ? undefined : value,
      })
    }

    return draft
  }

  if (isReminderCaptureDraft(draft)) {
    if (field === 'fireAt') {
      if (value === '') return Struct.assign(draft, { fireAt: undefined })

      if (!isInstant(value)) return draft

      return Struct.assign(draft, { fireAt: value })
    }

    if (field === 'repeat.time') {
      const repeat = draft.repeat

      if (repeat === undefined) return draft

      if (isDailyReminderRepeat(repeat)) {
        return Struct.assign(draft, { repeat: dailyReminderRepeat(value) })
      }

      if (isWeeklyReminderRepeat(repeat)) {
        return Struct.assign(draft, {
          repeat: weeklyReminderRepeat(repeat.days, value),
        })
      }

      return draft
    }

    return draft
  }

  return draft
}

/**
 * A Needs Input `clockTime` picker reports `HH:mm`, but the event/task/reminder
 * fields that store instants need a full timestamp. Resolve the clock time
 * against the day the draft already carries; refuse (leave the card blocked)
 * rather than writing a bare clock time into an instant field.
 */
const resolveClockAnswer = (
  draft: CaptureDraft,
  field: string,
  value: string,
  timeZone: string,
): string | undefined => {
  if (!/^\d{1,2}:\d{2}$/.test(value)) return value

  if (isTaskCaptureDraft(draft) && field === 'dueAt') {
    const date =
      draft.dueDate ??
      (draft.dueAt === undefined || draft.dueAt === null
        ? undefined
        : instantPartsOf(draft.dueAt, timeZone)?.date)

    return date === undefined ? undefined : instantOf(date, value, timeZone)
  }

  if (isReminderCaptureDraft(draft) && field === 'fireAt') {
    const date =
      draft.fireAt === undefined || draft.fireAt === null
        ? undefined
        : instantPartsOf(draft.fireAt, timeZone)?.date

    return date === undefined ? undefined : instantOf(date, value, timeZone)
  }

  if (
    isEventCaptureDraft(draft) &&
    (field === 'timing' ||
      field === 'timing.date' ||
      field === 'timing.start' ||
      field === 'timing.end' ||
      field === 'start' ||
      field === 'end')
  ) {
    // A date question cannot be answered with a bare clock time.
    if (field === 'timing' || field === 'timing.date') return undefined
    const timing = draft.timing

    const date =
      timing === undefined
        ? undefined
        : isAllDayEventTiming(timing)
          ? timing.date
          : instantPartsOf(timing.start, timeZone)?.date

    return date === undefined ? undefined : instantOf(date, value, timeZone)
  }

  return value
}

/** Answer one Needs Input entry and drop it from the card's blocking list. */
export const answerNeedsInput = (
  draft: CaptureDraft,
  field: string,
  value: string,
  timeZone: string,
): CaptureDraft => {
  const resolved = resolveClockAnswer(draft, field, value, timeZone)

  if (resolved === undefined) return draft

  return withoutMissing(setDraftField(draft, field, resolved), field)
}

/** The draft's current value for one of the instant fields, if any. */
export const currentInstantOf = (
  draft: CaptureDraft,
  field: string,
): string | undefined => {
  if (isTaskCaptureDraft(draft) && field === 'dueAt') {
    return draft.dueAt ?? undefined
  }

  if (isReminderCaptureDraft(draft) && field === 'fireAt') {
    return draft.fireAt ?? undefined
  }

  if (
    isEventCaptureDraft(draft) &&
    draft.timing !== undefined &&
    isTimedEventTiming(draft.timing)
  ) {
    if (field === 'timing.start' || field === 'start') {
      return draft.timing.start
    }

    if (field === 'timing.end' || field === 'end') {
      return draft.timing.end
    }
  }

  return undefined
}

/** The day a clock-time edit belongs to, from the draft's own date. */
export const draftDateOf = (
  draft: CaptureDraft,
  field: string,
  timeZone: string,
): string | undefined => {
  const instant = currentInstantOf(draft, field)

  if (instant !== undefined) {
    const date = instantPartsOf(instant, timeZone)?.date

    if (date !== undefined) {
      return date
    }
  }

  if (isTaskCaptureDraft(draft) && field === 'dueAt') {
    return draft.dueDate ?? undefined
  }

  if (
    isEventCaptureDraft(draft) &&
    draft.timing !== undefined &&
    isAllDayEventTiming(draft.timing)
  ) {
    return draft.timing.date
  }

  return undefined
}

/** The clock time already stored in an instant field, for a date edit. */
export const draftClockTimeOf = (
  draft: CaptureDraft,
  field: string,
  timeZone: string,
): string => {
  const instant = currentInstantOf(draft, field)

  return instant === undefined
    ? '09:00'
    : (instantPartsOf(instant, timeZone)?.time ?? '09:00')
}

/**
 * Apply one picker value to a draft, or `undefined` when the value cannot
 * answer that field (a malformed instant, a clock time with no day).
 */
export const applyPickerValue = (
  draft: CaptureDraft,
  kind: CapturePickerKind,
  field: string,
  value: string,
  timeZone: string,
): CaptureDraft | undefined => {
  if (kind === 'card') {
    return setDraftField(draft, field, value)
  }

  if (kind === 'card-instant') {
    if (value === '') {
      const date = draftDateOf(draft, field, timeZone)

      if (
        isEventCaptureDraft(draft) &&
        (field === 'timing.start' ||
          field === 'timing.end' ||
          field === 'start' ||
          field === 'end') &&
        date !== undefined
      ) {
        return setDraftField(draft, 'timing.date', date)
      }

      return setDraftField(draft, field, '')
    }

    const date = draftDateOf(draft, field, timeZone)

    const instant =
      date === undefined ? undefined : instantOf(date, value, timeZone)

    return instant === undefined
      ? undefined
      : setDraftField(draft, field, instant)
  }

  if (kind === 'card-instant-date') {
    if (value === '') {
      return setDraftField(draft, field, '')
    }

    const instant = instantOf(
      value,
      draftClockTimeOf(draft, field, timeZone),
      timeZone,
    )

    return instant === undefined
      ? undefined
      : setDraftField(draft, field, instant)
  }

  if (kind === 'need-datetime') {
    if (value === '') {
      return undefined
    }

    const [date, time] = value.split('T')

    if (date === undefined || time === undefined) {
      return undefined
    }

    const instant = instantOf(date, time, timeZone)

    return instant === undefined
      ? undefined
      : answerNeedsInput(draft, field, instant, timeZone)
  }

  return answerNeedsInput(draft, field, value, timeZone)
}

export const toggleWeekday = (
  days: ReadonlyArray<number>,
  day: number,
): ReadonlyArray<number> =>
  days.includes(day)
    ? days.length === 1
      ? days
      : days.filter(candidate => candidate !== day)
    : [...days, day].sort((left, right) => left - right)

/** Switch a habit's frequency, keeping the days/count of the kind it left. */
export const setHabitFrequency = (
  draft: CaptureDraft,
  kind: 'daily' | 'weekdays' | 'weekly',
): CaptureDraft => {
  if (!isHabitCaptureDraft(draft)) return draft
  const current = draft.frequency

  const frequency =
    kind === 'daily'
      ? dailyHabitFrequency()
      : kind === 'weekdays'
        ? current !== undefined && isWeekdaysHabitFrequency(current)
          ? current
          : weekdaysHabitFrequency([6])
        : current !== undefined && isWeeklyHabitFrequency(current)
          ? current
          : weeklyHabitFrequency(3)

  return withoutMissing(Struct.assign(draft, { frequency }), 'frequency')
}

/** Switch a reminder's repeat, keeping its time, days or interval hours. */
export const setReminderRepeat = (
  draft: CaptureDraft,
  kind: 'once' | 'daily' | 'weekly' | 'interval',
): CaptureDraft => {
  if (!isReminderCaptureDraft(draft)) return draft
  const current = draft.repeat

  const time =
    current !== undefined &&
    (isDailyReminderRepeat(current) || isWeeklyReminderRepeat(current))
      ? current.time
      : '08:00'

  const repeat = Match.value(kind).pipe(
    Match.when('once', () => onceReminderRepeat()),
    Match.when('daily', () => dailyReminderRepeat(time)),
    Match.when('weekly', () =>
      weeklyReminderRepeat(
        current !== undefined && isWeeklyReminderRepeat(current)
          ? current.days
          : [5],
        time,
      ),
    ),
    Match.orElse(() =>
      intervalReminderRepeat(
        current !== undefined && isIntervalReminderRepeat(current)
          ? current.hours
          : 8,
      ),
    ),
  )

  const withRepeat = withoutMissing(Struct.assign(draft, { repeat }), 'repeat')

  // A one-off reminder with no fire time is still a Needs Input.
  if (kind === 'once' && draft.fireAt === undefined) {
    return Struct.assign(withRepeat, {
      missing: withRepeat.missing.some(entry => entry.field === 'fireAt')
        ? withRepeat.missing
        : [
            ...withRepeat.missing,
            needsInput('fireAt', 'instant', 'این یادآور چه زمانی باشد؟'),
          ],
    })
  }

  return withRepeat
}

/** Change the weekly count or the interval hours a card shows. */
export const updateNumberField = (
  draft: CaptureDraft,
  field: string,
  value: number,
): CaptureDraft => {
  if (isHabitCaptureDraft(draft) && field === 'times') {
    const current = draft.frequency

    if (current === undefined || !isWeeklyHabitFrequency(current)) {
      return draft
    }

    return Struct.assign(draft, { frequency: weeklyHabitFrequency(value) })
  }

  if (isReminderCaptureDraft(draft) && field === 'hours') {
    const current = draft.repeat

    if (current === undefined || !isIntervalReminderRepeat(current)) {
      return draft
    }

    return Struct.assign(draft, { repeat: intervalReminderRepeat(value) })
  }

  return draft
}
