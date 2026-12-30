import { Array, Clock, Effect, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import {
  Button,
  Dialog,
  Form,
  NumberField,
  Meter,
  RadioGroup,
  ToggleGroup,
  Tooltip,
  TooltipProvider,
} from 'effect/ui/kit'

import {
  formatJalaliDate,
  localizeDigits,
  resolveTimeZone,
  toJalaliDate,
  uuidV7,
} from '@tali/domain'
import type { HabitEntryStatus, StreakResult } from '@tali/domain'

import {
  DEFAULT_HABIT_COLOR,
  DEFAULT_HABIT_ICON,
  DEFAULT_HABIT_TIMES,
  DEFAULT_HABIT_WEEKDAYS,
  HABIT_COLORS,
  HABIT_WINDOW_DAYS,
  HabitFrequency,
  HabitFrequencyMode,
  HabitRow,
  HabitWindowDays,
  type HabitHeatCell,
  clampHabitTimes,
  habitBadgeLabel,
  habitStreakLabel,
  habitBestLabel,
  habitCountingPeriodLabel,
  habitEntryOn,
  habitFrequencyDraft,
  habitFrequencyLabel,
  habitHeatmapMonth,
  habitIconChoices,
  habitMonthOf,
  habitRateCopy,
  habitStatsFor,
  habitStatusIcon,
  habitStatusLabel,
  habitToday,
  habitTimeZone,
  shiftHabitMonth,
  toggleHabitWeekday,
} from '../../habits-model'
import { clearHabitEntryInMirror, tapHabitEntry } from '../../lib/habit-log'
import {
  createHabitInMirror,
  deleteHabitInMirror,
  updateHabitInMirror,
} from '../../lib/habit-writes'
import {
  setVisibilityInMirror,
  shareActionOf,
} from '../../lib/visibility-writes'
import { pendingIdsOf } from '../../mirror'
import { Digits, Preferences, WeekStart } from '../../preferences-model'
import { clockEvents } from '../../ui/dom-stream'
import { MirrorQuery, Sync } from '../data/sync'
import type { SyncSnapshot } from '../data/sync'
import { actionButton } from '../ui/button'
import { classNames } from '../ui/class-names'
import { ConfirmDialog } from '../ui/confirm'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { textAreaField, textField } from '../ui/field'
import {
  calendarIcon,
  checkIcon,
  chevronDownIcon,
  chevronLeftIcon,
  chevronRightIcon,
  habitsIcon,
  plusIcon,
  repeatIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import { JalaliPicker, pickerDisplayValue, pickerTrigger } from '../ui/picker'
import { DIALOG_POPUP_CLASS, DIALOG_VIEWPORT_CLASS } from '../ui/popup'

/**
 * `/habits`, ported from the Foldkit Submodel to Effect UI.
 *
 * The mirror is the only read: habits and their daily entries paint online and
 * offline from `MirrorQuery`, and the streak/rate copy stays in
 * `src/habits-model.ts`. Every write is a page-local `Command.Service` over
 * `Sync.write`, so the IndexedDB row and its outbox entry commit in one
 * transaction and the mirror stream carries the result back.
 *
 * One dialog creates and edits a habit with the legacy presets. A tap sets or clears
 * today's status, delete asks for confirmation first, and the monthly Jalali
 * heatmap renders the same raw entry statuses the streak counts, so the two
 * cannot disagree.
 */

const HabitVisibility = Schema.Literals(['private', 'shared'])

const HabitEntryStatusSchema = Schema.Literals(['done', 'partial', 'missed'])

const HEAT_WEEKDAY_ORDER: ReadonlyArray<number> = [6, 7, 1, 2, 3, 4, 5]

const FREQUENCY_MODES: ReadonlyArray<HabitFrequencyMode> = [
  'daily',
  'weekdays',
  'weekly',
]

const frequencyModeOf = (value: string): HabitFrequencyMode =>
  FREQUENCY_MODES.find(mode => mode === value) ?? 'daily'

const windowOf = (value: string): HabitWindowDays =>
  HABIT_WINDOW_DAYS.find(days => String(days) === value) ?? 30

const HeatMonth = Schema.Struct({
  year: Schema.Int,
  month: Schema.Int,
})

type HeatMonth = typeof HeatMonth.Type

const HeatState = Schema.Struct({
  habitId: Schema.String,
  month: HeatMonth,
})

type HeatState = typeof HeatState.Type

const PendingHabitDelete = Schema.Struct({
  habitId: Schema.String,
  title: Schema.String,
})

type PendingHabitDelete = typeof PendingHabitDelete.Type

const HabitsModel = Schema.Struct({
  now: Schema.Int,
  timeZone: Schema.String,
  digits: Digits,
  weekStart: WeekStart,
  windowDays: HabitWindowDays,
  isFormOpen: Schema.Boolean,
  maybeEditingId: Schema.Option(Schema.String),
  title: Schema.String,
  description: Schema.String,
  reminderTime: Schema.String,
  frequencyMode: HabitFrequencyMode,
  weekdays: Schema.Array(Schema.Int),
  timesPerWeek: Schema.Int,
  icon: Schema.String,
  color: Schema.String,
  isSaving: Schema.Boolean,
  maybeFormError: Schema.Option(Schema.String),
  maybePageError: Schema.Option(Schema.String),
  announcement: Schema.String,
  maybeBusyId: Schema.Option(Schema.String),
  maybeHeat: Schema.Option(HeatState),
  maybeHeatTip: Schema.Option(Schema.String),
  maybePendingDelete: Schema.Option(PendingHabitDelete),
  isPickerOpen: Schema.Boolean,
})

type HabitsModel = typeof HabitsModel.Type

export const HabitsMessage = UiSchema.TaggedEnum({
  TickedClock: { now: Schema.Int },
  RequestedOpenCreate: { title: Schema.optionalKey(Schema.String) },
  RequestedOpenEdit: { habitId: Schema.String },
  RequestedCloseForm: {},
  UpdatedHabitTitle: { value: Schema.String },
  UpdatedHabitDescription: { value: Schema.String },
  SelectedFrequencyMode: { mode: HabitFrequencyMode },
  ToggledWeekday: { day: Schema.Int },
  UpdatedTimesPerWeek: { times: Schema.NullOr(Schema.Int) },
  RequestedOpenReminderPicker: {},
  RequestedCloseReminderPicker: {},
  PickedReminderTime: { value: Schema.String },
  ClearedReminderTime: {},
  SelectedHabitIcon: { icon: Schema.String },
  SelectedHabitColor: { color: Schema.String },
  SubmittedHabitForm: {},
  CompletedCreateHabit: { habitId: Schema.String, title: Schema.String },
  FailedCreateHabit: { message: Schema.String },
  CompletedUpdateHabit: { habitId: Schema.String, title: Schema.String },
  FailedUpdateHabit: { message: Schema.String },
  ClickedToggleHabitVisibility: { habitId: Schema.String },
  CompletedSetHabitVisibility: {
    habitId: Schema.String,
    visibility: HabitVisibility,
  },
  FailedSetHabitVisibility: { message: Schema.String },
  ClickedDeleteHabit: { habitId: Schema.String, title: Schema.String },
  RequestedCloseDelete: {},
  ConfirmedDeleteHabit: {},
  CompletedDeleteHabit: { habitId: Schema.String, title: Schema.String },
  FailedDeleteHabit: { message: Schema.String },
  ClickedTapHabit: {
    habitId: Schema.String,
    title: Schema.String,
    status: Schema.NullOr(HabitEntryStatusSchema),
  },
  CompletedTapHabit: {
    habitId: Schema.String,
    title: Schema.String,
    status: Schema.NullOr(HabitEntryStatusSchema),
  },
  FailedTapHabit: { message: Schema.String },
  SelectedHabitWindow: { window: HabitWindowDays },
  ClickedToggleHeat: { habitId: Schema.String },
  PressedPreviousHeatMonth: {},
  PressedNextHeatMonth: {},
  ClickedCurrentHeatMonth: {},
  OpenedHeatTip: { date: Schema.String },
  ClosedHeatTip: { date: Schema.String },
})

export type HabitsMessage = typeof HabitsMessage.Type

// ── Commands ──────────────────────────────────────────────────────────────

export class CreateHabit extends Command.Service<CreateHabit>()(
  'habits/CreateHabit',
  {
    args: {
      title: Schema.String,
      description: Schema.NullOr(Schema.String),
      reminderTime: Schema.NullOr(Schema.String),
      frequency: HabitFrequency,
      icon: Schema.String,
      color: Schema.String,
      timeZone: Schema.String,
    },
    success: HabitsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly description: string | null
        readonly reminderTime: string | null
        readonly frequency: HabitFrequency
        readonly icon: string
        readonly color: string
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          const habitId = yield* sync.write((store, instant) =>
            createHabitInMirror(
              store,
              {
                title: draft.title,
                description: draft.description,
                reminderTime: draft.reminderTime,
                frequency: draft.frequency,
                icon: draft.icon,
                color: draft.color,
                timeZone: draft.timeZone,
              },
              uuidV7(now),
              instant,
            ),
          )

          return habitId
        }).pipe(
          Effect.match({
            onSuccess: habitId =>
              HabitsMessage.CompletedCreateHabit({
                habitId,
                title: draft.title.trim(),
              }),
            onFailure: error =>
              HabitsMessage.FailedCreateHabit({ message: error.message }),
          }),
        )
    }),
  )
}

export class UpdateHabit extends Command.Service<UpdateHabit>()(
  'habits/UpdateHabit',
  {
    args: {
      habit: HabitRow,
      title: Schema.String,
      description: Schema.NullOr(Schema.String),
      reminderTime: Schema.NullOr(Schema.String),
      frequency: HabitFrequency,
      icon: Schema.String,
      color: Schema.String,
    },
    success: HabitsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (edit: {
        readonly habit: HabitRow
        readonly title: string
        readonly description: string | null
        readonly reminderTime: string | null
        readonly frequency: HabitFrequency
        readonly icon: string
        readonly color: string
      }) =>
        sync
          .write((store, now) =>
            updateHabitInMirror(
              store,
              edit.habit,
              {
                title: edit.title,
                description: edit.description,
                reminderTime: edit.reminderTime,
                frequency: edit.frequency,
                icon: edit.icon,
                color: edit.color,
              },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                HabitsMessage.CompletedUpdateHabit({
                  habitId: edit.habit.id,
                  title: edit.title.trim(),
                }),
              onFailure: error =>
                HabitsMessage.FailedUpdateHabit({ message: error.message }),
            }),
          )
    }),
  )
}

/** Soft delete: the row and its entries stay in the mirror for a later undo. */
export class DeleteHabit extends Command.Service<DeleteHabit>()(
  'habits/DeleteHabit',
  {
    args: { habitId: Schema.String, title: Schema.String },
    success: HabitsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (habit: { readonly habitId: string; readonly title: string }) =>
        sync
          .write((store, now) => deleteHabitInMirror(store, habit.habitId, now))
          .pipe(
            Effect.match({
              onSuccess: () =>
                HabitsMessage.CompletedDeleteHabit({
                  habitId: habit.habitId,
                  title: habit.title,
                }),
              onFailure: error =>
                HabitsMessage.FailedDeleteHabit({ message: error.message }),
            }),
          )
    }),
  )
}

export class SetHabitVisibility extends Command.Service<SetHabitVisibility>()(
  'habits/SetHabitVisibility',
  {
    args: {
      habitId: Schema.String,
      visibility: HabitVisibility,
    },
    success: HabitsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly habitId: string
        readonly visibility: 'private' | 'shared'
      }) =>
        sync
          .write((store, now) =>
            setVisibilityInMirror(
              store,
              'habit',
              change.habitId,
              change.visibility,
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                HabitsMessage.CompletedSetHabitVisibility({
                  habitId: change.habitId,
                  visibility: change.visibility,
                }),
              onFailure: error =>
                HabitsMessage.FailedSetHabitVisibility({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

/**
 * One tap against today: the day's row is upserted (never a second row) and
 * exceptions are explicit and a second tap clears the log.
 */
export class TapHabit extends Command.Service<TapHabit>()('habits/TapHabit', {
  args: {
    habitId: Schema.String,
    title: Schema.String,
    localDate: Schema.String,
    timeZone: Schema.String,
    status: Schema.NullOr(HabitEntryStatusSchema),
  },
  success: HabitsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (tap: {
        readonly status: HabitEntryStatus | null
        readonly habitId: string
        readonly title: string
        readonly localDate: string
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          const status = tap.status
          yield* sync.write(async (store, instant) => {
            const input = {
              habitId: tap.habitId,
              localDate: tap.localDate,
              timeZone: tap.timeZone,
              now: instant,
            }

            if (status === null) await clearHabitEntryInMirror(store, input)
            else
              await tapHabitEntry(store, { ...input, status, id: uuidV7(now) })
          })

          return HabitsMessage.CompletedTapHabit({
            habitId: tap.habitId,
            title: tap.title,
            status,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              HabitsMessage.FailedTapHabit({ message: error.message }),
          }),
        )
    }),
  )
}

// ── Model helpers ─────────────────────────────────────────────────────────

const habitPresets = [
  { title: 'پیاده‌روی', icon: '🏃' },
  { title: 'مطالعه', icon: '📚' },
  { title: 'نوشیدن آب', icon: '💧' },
]

const emptyForm = () => ({
  maybeEditingId: Option.none<string>(),
  title: '',
  description: '',
  reminderTime: '',
  frequencyMode: 'daily' as const,
  weekdays: DEFAULT_HABIT_WEEKDAYS,
  timesPerWeek: DEFAULT_HABIT_TIMES,
  icon: DEFAULT_HABIT_ICON,
  color: DEFAULT_HABIT_COLOR,
  maybeFormError: Option.none<string>(),
})

const optionalText = (value: string): string | null => {
  const trimmed = value.trim()

  return trimmed === '' ? null : trimmed
}

const editedForm = (habit: HabitRow) => ({
  maybeEditingId: Option.some(habit.id),
  title: habit.title,
  description: habit.description ?? '',
  reminderTime: habit.reminderTime ?? '',
  frequencyMode: habit.frequency._tag,
  weekdays: HabitFrequency.isAnyOf(['weekdays'])(habit.frequency)
    ? habit.frequency.days
    : DEFAULT_HABIT_WEEKDAYS,
  timesPerWeek: HabitFrequency.isAnyOf(['weekly'])(habit.frequency)
    ? habit.frequency.times
    : DEFAULT_HABIT_TIMES,
  icon: habit.icon ?? DEFAULT_HABIT_ICON,
  color: habit.color ?? DEFAULT_HABIT_COLOR,
  maybeFormError: Option.none<string>(),
})

const currentToday = (model: HabitsModel): string =>
  habitToday(model.now, model.timeZone)

const currentMonth = (model: HabitsModel): HeatMonth =>
  habitMonthOf(currentToday(model))

const shiftHeat = (model: HabitsModel, delta: number): HabitsModel =>
  Option.match(model.maybeHeat, {
    onNone: () => model,
    onSome: heat => ({
      ...model,
      maybeHeat: Option.some({
        habitId: heat.habitId,
        month: shiftHabitMonth(heat.month.year, heat.month.month, delta),
      }),
    }),
  })

const cellStatusText = (status: HabitEntryStatus | null): string => {
  if (status === 'done') {
    return 'انجام شد'
  }

  if (status === 'partial') {
    return 'نیمه'
  }

  if (status === 'missed') {
    return 'از دست رفت'
  }

  return 'بدون ثبت'
}

const ratePercent = (stats: StreakResult): number | null => {
  if (stats.rate !== null) {
    return Math.round(stats.rate * 100)
  }

  if (stats.open !== null) {
    return Math.round(
      (stats.open.credit / Math.max(1, stats.open.requirement)) * 100,
    )
  }

  return null
}

// ── Shared classes ────────────────────────────────────────────────────────

const SEGMENTED_OPTION_CLASS = 'segmented-option min-h-11 min-w-0 px-2'

const WEEKDAY_CLASS =
  'grid min-h-11 min-w-0 place-items-center rounded-xl border border-base-300 bg-base-100 p-0 text-[0.8rem] text-base-content/70 transition-colors hover:border-base-content/20 aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:font-bold aria-pressed:text-primary'

const ICON_CHOICE_CLASS =
  'inline-flex size-11 flex-none items-center justify-center rounded-full border border-base-300 bg-base-100 p-0 text-[1.05rem] text-base-content/70 transition-colors hover:border-base-content/25 aria-checked:border-primary aria-checked:bg-primary/10 aria-checked:text-primary'

const SWATCH_CLASS =
  'grid size-11 cursor-pointer place-items-center rounded-full border border-transparent bg-transparent p-0 hover:border-base-content/30 aria-checked:border-base-content'

const HEAT_CELL_CLASS =
  'grid aspect-square min-h-8 w-full place-items-center rounded-lg border border-transparent bg-base-200 p-0 text-[0.82rem] font-semibold text-base-content/85 tabular-nums transition-colors data-[status=done]:bg-success data-[status=done]:text-success-content data-[status=partial]:bg-warning data-[status=partial]:text-warning-content data-[status=missed]:bg-error data-[status=missed]:text-error-content data-[outside=true]:border-dashed data-[outside=true]:border-base-content/40 data-[outside=true]:data-[status=blank]:bg-transparent data-[outside=true]:data-[status=blank]:font-normal aria-[current=date]:ring-2 aria-[current=date]:ring-primary aria-[current=date]:ring-offset-1 aria-[current=date]:ring-offset-base-100'

const WEEKDAY_LABELS: ReadonlyArray<string> = HEAT_WEEKDAY_ORDER.map(day =>
  habitFrequencyLabel(HabitFrequency.weekdays({ days: [day] }), 'latin'),
)

const weekdayLabel = (day: number): string =>
  WEEKDAY_LABELS[HEAT_WEEKDAY_ORDER.indexOf(day)] ?? ''

const weekdayInitial = (day: number): string => weekdayLabel(day).slice(0, 1)

// ── Shared form pieces ────────────────────────────────────────────────────

const frequencyField = (h: Html.H<HabitsMessage>, model: HabitsModel) => {
  const items = [
    { value: 'daily', label: 'هر روز' },
    { value: 'weekdays', label: 'روزهای هفته' },
    {
      value: 'weekly',
      label: `${localizeDigits(model.timesPerWeek, model.digits)} بار در هفته`,
    },
  ]

  return h.div.class('grid gap-1.5').children(
    h.span
      .class('text-sm font-medium text-base-content/70')
      .children('فراوانی'),
    RadioGroup(h, {
      key: 'habit-frequency',
      props: {
        value: model.frequencyMode,
        items,
        disabled: model.isSaving,
      },
      onEmit: {
        Picked: ({ value }) =>
          HabitsMessage.SelectedFrequencyMode({
            mode: frequencyModeOf(value),
          }),
      },
      view: group =>
        group
          .root(h.div.class('segmented').attr('aria-label', 'فراوانی'))
          .children(
            items.map(item =>
              group
                .radio({
                  element: h.button.class(SEGMENTED_OPTION_CLASS),
                  value: item.value,
                })
                .children(item.label),
            ),
          ),
    }),
  )
}

const weekdayValues = HEAT_WEEKDAY_ORDER.map(day => String(day))

/** The one day whose pressed state differs between the two value arrays. */
const toggledDayOf = (
  previous: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): number | undefined => {
  const changed = [...previous, ...next].find(
    value => Array.contains(previous, value) !== Array.contains(next, value),
  )

  return changed === undefined ? undefined : Number(changed)
}

const weekdaysField = (h: Html.H<HabitsMessage>, model: HabitsModel) => {
  if (model.frequencyMode !== 'weekdays') {
    return undefined
  }

  const values = model.weekdays.map(String)

  return h.div.class('grid gap-1.5').children(
    h.span.class('text-sm font-medium text-base-content/70').children('روزها'),
    ToggleGroup(h, {
      key: 'habit-weekdays',
      props: {
        value: values,
        items: weekdayValues.map(value => ({ value })),
        multiple: true,
        disabled: model.isSaving,
      },
      onEmit: {
        Toggled: ({ value }) => {
          const maybeDay = toggledDayOf(values, value)

          return maybeDay === undefined
            ? undefined
            : HabitsMessage.ToggledWeekday({ day: maybeDay })
        },
      },
      view: group =>
        group
          .root(
            h.div
              .attr('aria-label', 'روزهای هفته')
              .class('grid grid-cols-7 gap-1'),
          )
          .children(
            HEAT_WEEKDAY_ORDER.map(day =>
              group
                .item({
                  element: h.button
                    .class(WEEKDAY_CLASS)
                    .attr('aria-label', weekdayLabel(day)),
                  value: String(day),
                })
                .children(weekdayInitial(day)),
            ),
          ),
    }),
  )
}

const timesField = (h: Html.H<HabitsMessage>, model: HabitsModel) => {
  if (model.frequencyMode !== 'weekly') {
    return undefined
  }

  return NumberField(h, {
    key: 'habit-times',
    props: {
      value: model.timesPerWeek,
      min: 1,
      max: 7,
      disabled: model.isSaving,
    },
    onEmit: {
      Updated: ({ value }) =>
        HabitsMessage.UpdatedTimesPerWeek({ times: value }),
      Committed: () => undefined,
    },
    view: numberField =>
      h.div.class('grid gap-1.5').children(
        h.span
          .class('text-sm font-medium text-base-content/70')
          .children('تعداد در هفته'),
        numberField.root(h.div.class('flex items-center gap-2')).children(
          numberField
            .decrement({
              element: h.button.class('btn btn-outline btn-square'),
            })
            .children('−'),
          numberField.input(
            h.input
              .attr('aria-label', 'تعداد در هفته')
              .class('field-input w-16 text-center tabular-nums'),
          ),
          numberField
            .increment({
              element: h.button.class('btn btn-outline btn-square'),
            })
            .children('+'),
        ),
      ),
  })
}

const reminderField = (h: Html.H<HabitsMessage>, model: HabitsModel) =>
  h.div.class('grid gap-1.5').children(
    pickerTrigger(h, {
      id: 'habit-reminder-time',
      mode: 'time',
      label: 'زمان یادآوری (اختیاری)',
      placeholder: 'انتخاب ساعت',
      value: pickerDisplayValue('time', model.reminderTime) ?? '',
      disabled: model.isSaving,
      onClick: HabitsMessage.RequestedOpenReminderPicker(),
    }),
    model.reminderTime === ''
      ? undefined
      : actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          class: 'w-fit',
          disabled: model.isSaving,
          onClick: HabitsMessage.ClearedReminderTime(),
        }).children('حذف یادآور'),
  )

const iconField = (h: Html.H<HabitsMessage>, model: HabitsModel) => {
  const choices = habitIconChoices(model.icon)

  return h.fieldset.class('m-0 grid gap-1.5 border-0 p-0').children(
    h.legend
      .class('p-0 text-sm font-medium text-base-content/70')
      .children('نشان'),
    RadioGroup(h, {
      key: 'habit-icon',
      props: {
        value: model.icon,
        items: choices.map(value => ({ value })),
        disabled: model.isSaving,
      },
      onEmit: {
        Picked: ({ value }) => HabitsMessage.SelectedHabitIcon({ icon: value }),
      },
      view: group =>
        group
          .root(
            h.div
              .attr('aria-label', 'نشان عادت')
              .class(
                'grid grid-cols-4 justify-items-center gap-1.5 sm:grid-cols-8',
              ),
          )
          .children(
            choices.map(choice =>
              group
                .radio({
                  element: h.button
                    .class(ICON_CHOICE_CLASS)
                    .attr('aria-label', `نشان ${choice}`),
                  value: choice,
                })
                .children(choice),
            ),
          ),
    }),
  )
}

const colorField = (h: Html.H<HabitsMessage>, model: HabitsModel) =>
  h.fieldset.class('m-0 grid gap-1.5 border-0 p-0').children(
    h.legend
      .class('p-0 text-sm font-medium text-base-content/70')
      .children('رنگ'),
    RadioGroup(h, {
      key: 'habit-color',
      props: {
        value: model.color,
        items: HABIT_COLORS.map(entry => ({ value: entry.value })),
        disabled: model.isSaving,
      },
      onEmit: {
        Picked: ({ value }) =>
          HabitsMessage.SelectedHabitColor({ color: value }),
      },
      view: group =>
        group
          .root(
            h.div
              .attr('aria-label', 'رنگ عادت')
              .class(
                'grid grid-cols-6 justify-items-center gap-0.5 sm:max-w-xs',
              ),
          )
          .children(
            HABIT_COLORS.map(entry =>
              group
                .radio({
                  element: h.button
                    .class(SWATCH_CLASS)
                    .attr('aria-label', `رنگ ${entry.label}`),
                  value: entry.value,
                })
                .children(
                  h.span
                    .attr('aria-hidden', 'true')
                    .attr('style', `background: ${entry.value}`)
                    .class(
                      'size-8 rounded-full ring-1 ring-base-content/15 ring-inset',
                    ),
                ),
            ),
          ),
    }),
  )

// ── Create / edit dialog ──────────────────────────────────────────────────

const habitFormDialog = (h: Html.H<HabitsMessage>, model: HabitsModel) => {
  const isEditing = Option.isSome(model.maybeEditingId)
  const maybeFormError = Option.getOrUndefined(model.maybeFormError)

  const formError =
    maybeFormError === undefined ? {} : { invalid: true, error: maybeFormError }

  return Dialog(h, {
    key: 'habits-form-dialog',
    props: { open: model.isFormOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => HabitsMessage.RequestedCloseForm(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children(isEditing ? 'ویرایش عادت' : 'عادت تازه'),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children('روزهای انجام عادت و زمان یادآوری را مشخص کنید.'),
              Form(h, {
                key: 'habits-form',
                onEmit: {
                  Submitted: () => HabitsMessage.SubmittedHabitForm(),
                },
                view: form =>
                  form.root(h.form.class('grid min-w-0 gap-4')).children(
                    textField(h, {
                      key: 'habit-title',
                      id: 'habit-title',
                      label: 'عنوان',
                      value: model.title,
                      placeholder: 'مثلاً کتاب خواندن',
                      autoComplete: 'off',
                      disabled: model.isSaving,
                      required: true,
                      ...formError,
                      onUpdate: value =>
                        HabitsMessage.UpdatedHabitTitle({ value }),
                    }),
                    textAreaField(h, {
                      key: 'habit-description',
                      id: 'habit-description',
                      label: 'توضیح (اختیاری)',
                      value: model.description,
                      rows: 2,
                      disabled: model.isSaving,
                      onUpdate: value =>
                        HabitsMessage.UpdatedHabitDescription({ value }),
                    }),
                    frequencyField(h, model),
                    weekdaysField(h, model),
                    timesField(h, model),
                    reminderField(h, model),
                    iconField(h, model),
                    colorField(h, model),
                    h.div
                      .class(
                        'flex flex-wrap justify-end gap-2 border-t border-base-300 pt-3',
                      )
                      .children(
                        Button(h, {
                          element: dialog.close(
                            h.button.class('btn btn-ghost'),
                          ),
                        }).children('انصراف'),
                        actionButton(h, {
                          type: 'submit',
                          loading: model.isSaving,
                          disabled: model.title.trim() === '',
                        }).children(isEditing ? 'ذخیرهٔ عادت' : 'افزودن عادت'),
                      ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })
}

const deleteHabitDialog = (h: Html.H<HabitsMessage>, model: HabitsModel) =>
  ConfirmDialog(h, {
    key: 'habits-delete-confirm',
    props: {
      open: Option.isSome(model.maybePendingDelete),
      title: 'حذف عادت',
      body: Option.match(model.maybePendingDelete, {
        onNone: () => '',
        onSome: pending => `عادت «${pending.title}» حذف شود؟`,
      }),
      confirmLabel: 'حذف',
      cancelLabel: 'انصراف',
      danger: true,
    },
    onEmit: {
      Confirmed: () => HabitsMessage.ConfirmedDeleteHabit(),
      Cancelled: () => HabitsMessage.RequestedCloseDelete(),
    },
  })

const reminderPicker = (h: Html.H<HabitsMessage>, model: HabitsModel) =>
  JalaliPicker(h, {
    key: 'habit-reminder-picker',
    props: {
      open: model.isPickerOpen,
      mode: 'time',
      value: model.reminderTime,
      today: currentToday(model),
      title: 'زمان یادآوری',
    },
    onEmit: {
      PickedValue: ({ value }) => HabitsMessage.PickedReminderTime({ value }),
      ClearedValue: () => HabitsMessage.ClearedReminderTime(),
      RequestedClose: () => HabitsMessage.RequestedCloseReminderPicker(),
    },
  })

// ── Heatmap ───────────────────────────────────────────────────────────────

const legendKey = (
  h: Html.H<HabitsMessage>,
  label: string,
  maybeClass: string | undefined,
) =>
  h.span
    .class('inline-flex items-center gap-1')
    .children(
      h.span.class(
        classNames(
          'size-2.5 shrink-0 rounded-sm border border-base-300 bg-base-200',
          maybeClass,
        ),
      ),
      label,
    )

const heatLegend = (h: Html.H<HabitsMessage>) =>
  h.div
    .attr('aria-label', 'راهنمای نقشه')
    .class('flex flex-wrap gap-x-3 gap-y-1 text-xs text-base-content/80')
    .children(
      legendKey(h, 'انجام شد', 'border-success bg-success'),
      legendKey(h, 'نیمه', 'border-warning bg-warning'),
      legendKey(h, 'از دست رفت', 'border-error bg-error'),
      legendKey(h, 'بدون ثبت', undefined),
    )

const heatCellLabel = (cell: HabitHeatCell, digits: Digits): string =>
  `${formatJalaliDate(toJalaliDate(cell.date), {
    digits,
    style: 'medium',
  })}: ${cellStatusText(cell.status)}`

const heatCell = (
  h: Html.H<HabitsMessage>,
  cell: HabitHeatCell,
  today: string,
  openDate: string | undefined,
  digits: Digits,
) => {
  const label = heatCellLabel(cell, digits)

  return Tooltip(h, {
    key: `habit-heat-${cell.date}`,
    props: {
      open: openDate === cell.date,
      delay: 150,
      side: 'top',
    },
    onEmit: {
      RequestedOpen: () => HabitsMessage.OpenedHeatTip({ date: cell.date }),
      RequestedClose: () => HabitsMessage.ClosedHeatTip({ date: cell.date }),
    },
    view: tooltip =>
      h.div.class('contents').children(
        tooltip
          .trigger(
            h.button
              .attr('type', 'button')
              .attr('data-status', cell.status ?? 'blank')
              .attr('data-outside', cell.inMonth ? undefined : 'true')
              .attr('aria-current', cell.date === today ? 'date' : undefined)
              .attr('aria-label', label)
              .class(HEAT_CELL_CLASS),
          )
          .children(localizeDigits(cell.day, digits)),
        tooltip
          .positioner(h.div.class('z-[80]'))
          .children(
            tooltip
              .popup(
                h.div.class('float-card px-2.5 py-1.5 text-[0.7rem] leading-6'),
              )
              .children(label),
            tooltip.arrow(h.div),
          ),
      ),
  })
}

const heatmap = (
  h: Html.H<HabitsMessage>,
  habit: HabitRow,
  heat: HeatState,
  model: HabitsModel,
  snapshot: SyncSnapshot,
) => {
  const today = currentToday(model)

  const month = habitHeatmapMonth({
    habitId: habit.id,
    entries: snapshot.mirror.habitEntries,
    year: heat.month.year,
    month: heat.month.month,
    digits: model.digits,
    weekStart: model.weekStart,
  })

  const current = habitMonthOf(today)

  const isCurrentMonth =
    month.year === current.year && month.month === current.month

  const openDate = Option.getOrUndefined(model.maybeHeatTip)

  return h.section
    .attr('aria-label', `نقشه ماه ${month.label}`)
    .class('mx-auto grid w-full max-w-sm gap-3 border-t border-base-300 pt-3')
    .children(
      h.header.class('flex items-center justify-between gap-2').children(
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          square: true,
          ariaLabel: 'ماه قبل',
          onClick: HabitsMessage.PressedPreviousHeatMonth(),
        }).children(chevronRightIcon(h, 'size-5')),
        h.strong
          .attr('aria-live', 'polite')
          .class('text-sm font-bold')
          .children(month.label),
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          square: true,
          ariaLabel: 'ماه بعد',
          onClick: HabitsMessage.PressedNextHeatMonth(),
        }).children(chevronLeftIcon(h, 'size-5')),
      ),
      TooltipProvider(h, {
        key: `habit-heat-tooltips-${habit.id}`,
        props: {},
        view: () =>
          h.div
            .attr('role', 'grid')
            .attr('aria-label', `روزهای ${month.label}`)
            .class('grid gap-1')
            .children(
              h.div
                .attr('role', 'row')
                .class('grid grid-cols-7 gap-1')
                .children(
                  month.weekdayLabels.map((label, index) =>
                    h.span
                      .key(`heat-weekday-${index}`)
                      .attr('role', 'columnheader')
                      .class(
                        'text-center text-[0.7rem] leading-6 text-base-content/80',
                      )
                      .children(label),
                  ),
                ),
              month.weeks.map((week, weekIndex) =>
                h.div
                  .key(`heat-week-${weekIndex}`)
                  .attr('role', 'row')
                  .class('grid grid-cols-7 gap-1')
                  .children(
                    week.map(cell =>
                      h.div
                        .key(`heat-cell-${cell.date}`)
                        .attr('role', 'gridcell')
                        .attr('aria-label', heatCellLabel(cell, model.digits))
                        .class('contents')
                        .children(
                          heatCell(h, cell, today, openDate, model.digits),
                        ),
                    ),
                  ),
              ),
            ),
      }),
      heatLegend(h),
      h.p
        .class('m-0 text-xs leading-6 text-base-content/75')
        .children(
          'نقشه وضعیت ثبت‌شدهٔ هر روز را نشان می‌دهد. هفته‌ای که میان دو ماه است در زنجیره فقط یک بار حساب می‌شود.',
        ),
      isCurrentMonth
        ? undefined
        : actionButton(h, {
            variant: 'outline',
            size: 'sm',
            class: 'justify-self-start',
            onClick: HabitsMessage.ClickedCurrentHeatMonth(),
          }).children('بازگشت به ماه جاری'),
    )
}

// ── Habit card ────────────────────────────────────────────────────────────

const rateView = (
  h: Html.H<HabitsMessage>,
  stats: StreakResult,
  windowDays: HabitWindowDays,
  digits: Digits,
) => {
  const rate = habitRateCopy(stats, digits)

  if (rate.kind === 'none') {
    return h.span
      .class('text-[0.86rem] leading-6 font-semibold text-base-content/70')
      .children(rate.label)
  }

  return Meter(h, {
    props: {
      value: ratePercent(stats) ?? 0,
      max: 100,
      valueText: rate.label,
    },
    view: meter =>
      meter
        .root(h.div.class('flex min-w-0 flex-1 items-center gap-3'))
        .attr('aria-label', `نرخ ${localizeDigits(windowDays, digits)} روزه`)
        .children(
          meter
            .value(h.span.class('text-[0.86rem] leading-6 font-semibold'))
            .children(rate.label),
          meter
            .track(
              h.div.class(
                'h-2 min-w-10 flex-1 overflow-hidden rounded-full bg-base-300/70',
              ),
            )
            .children(
              meter.indicator(
                h.div.class(
                  classNames(
                    'h-full rounded-full',
                    rate.kind === 'progress' ? 'bg-warning' : 'bg-primary',
                  ),
                ),
              ),
            ),
        ),
  })
}

type HabitStatusTone = 'blank' | HabitEntryStatus

const HABIT_TICK_CLASS: Readonly<Record<HabitStatusTone, string>> = {
  blank: 'border-base-content/45 text-base-content/70',
  done: 'border-primary bg-primary text-primary-content hover:bg-primary',
  partial: 'border-warning bg-warning/15 text-warning',
  missed: 'border-error/50 bg-error/10 text-error',
}

const HABIT_STATUS_BADGE_CLASS: Readonly<Record<HabitStatusTone, string>> = {
  blank: 'badge badge-ghost badge-sm',
  done: 'badge badge-primary badge-sm',
  partial: 'badge badge-warning badge-sm',
  missed: 'badge badge-error badge-sm',
}

const habitCard = (
  h: Html.H<HabitsMessage>,
  habit: HabitRow,
  model: HabitsModel,
  snapshot: SyncSnapshot,
) => {
  const today = currentToday(model)

  const entry = habitEntryOn(snapshot.mirror.habitEntries, habit.id, today)

  const stats = habitStatsFor(
    habit,
    snapshot.mirror.habitEntries,
    today,
    model.windowDays,
  )

  const status = entry?.status ?? null

  const isPending = Array.contains(
    pendingIdsOf('habit', snapshot.pendingKeys),
    habit.id,
  )

  const isOwner = Option.contains(snapshot.maybeUserId, habit.ownerId)

  const maybeHeat = Option.filter(
    model.maybeHeat,
    heat => heat.habitId === habit.id,
  )

  const isBusy = Option.contains(model.maybeBusyId, habit.id)

  const period = habitCountingPeriodLabel(stats, model.digits)

  const tone = habit.color ?? DEFAULT_HABIT_COLOR

  const statusTone: HabitStatusTone = status ?? 'blank'

  const tileStyle = `background: color-mix(in oklch, ${tone} 16%, var(--color-base-100)); color: color-mix(in oklch, ${tone} 72%, var(--color-base-content))`

  const tickClass = classNames(
    'grid size-11 flex-none place-items-center rounded-full border-[1.5px] p-0 text-lg transition-colors hover:border-primary disabled:opacity-55',
    HABIT_TICK_CLASS[statusTone],
  )

  return h.li
    .key(habit.id)
    .class('panel grid min-w-0 content-start gap-3 p-4 sm:p-5')
    .children(
      h.div.class('flex items-start gap-3').children(
        h.span
          .attr('aria-hidden', 'true')
          .attr('style', tileStyle)
          .class(
            'grid size-11 flex-none place-items-center rounded-2xl text-xl',
          )
          .children(habit.icon ?? '•'),
        h.div
          .class('grid min-w-0 flex-1 gap-1')
          .children(
            h.h3
              .class('m-0 text-lg leading-7 font-bold wrap-anywhere')
              .children(habit.title),
            h.p
              .class(
                'm-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.82rem] leading-6 text-base-content/75',
              )
              .children(
                h.span.children(
                  habitFrequencyLabel(habit.frequency, model.digits),
                ),
                habit.reminderTime === null
                  ? undefined
                  : h.span.children(
                      `· یادآور ${localizeDigits(habit.reminderTime, model.digits)}`,
                    ),
                h.span
                  .class('text-base-content/75')
                  .children(
                    habit.visibility === 'private' ? 'خصوصی' : 'مشترک با خانه',
                  ),
              ),
          ),
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          circle: true,
          disabled: isBusy || snapshot.status !== 'ready',
          ariaLabel:
            (status === null ? 'انجام شد ' : 'لغو ثبت امروز ') + habit.title,
          title: status === null ? 'انجام شد' : 'لغو ثبت امروز',
          class: tickClass,
          onClick: HabitsMessage.ClickedTapHabit({
            status: status === null ? 'done' : null,
            habitId: habit.id,
            title: habit.title,
          }),
        })
          .attr('data-status', status ?? 'blank')
          .children(
            status === 'done' ? checkIcon(h, 'size-6') : undefined,
            status === 'missed' || status === 'partial'
              ? h.span
                  .attr('aria-hidden', 'true')
                  .children(habitStatusIcon(status))
              : undefined,
          ),
      ),
      h.div.class('flex flex-wrap items-center gap-1.5').children(
        h.span
          .class(
            classNames(
              HABIT_STATUS_BADGE_CLASS[statusTone],
              'min-w-16 justify-center',
            ),
          )
          .children(habitStatusLabel(status)),
        h.details.class('group min-w-0').children(
          h.summary
            .class(
              'inline-flex min-h-11 cursor-pointer items-center px-2 text-sm text-primary',
            )
            .children(
              'وضعیت دیگر',
              chevronDownIcon(h, 'ms-1 size-4 group-open:rotate-180'),
            ),
          h.div.class('flex flex-wrap gap-1').children(
            (['done', 'partial', 'missed'] as const).map(choice =>
              choice === status
                ? undefined
                : actionButton(h, {
                    variant: 'ghost',
                    size: 'sm',
                    class: 'min-h-11',
                    disabled: isBusy || snapshot.status !== 'ready',
                    onClick: HabitsMessage.ClickedTapHabit({
                      habitId: habit.id,
                      title: habit.title,
                      status: choice,
                    }),
                  }).children(habitStatusLabel(choice)),
            ),
          ),
        ),
        h.span
          .attr('role', 'status')
          .class('ms-auto min-w-16 text-end text-xs text-base-content/75')
          .children(isPending ? 'در انتظار' : ''),
        habit.hasSyncError
          ? h.span
              .class('badge badge-error badge-sm')
              .children('خطا در همگام‌سازی')
          : undefined,
      ),
      habit.description === null
        ? undefined
        : h.p
            .class(
              'm-0 text-[0.8rem] leading-6 break-words text-base-content/70',
            )
            .children(habit.description),
      h.div
        .class('grid min-w-0 gap-2 rounded-xl bg-base-200/75 px-3 py-2.5')
        .children(
          h.div
            .class(
              'flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[0.82rem] leading-6',
            )
            .children(
              h.span
                .class(
                  'inline-flex items-center gap-1.5 font-semibold text-secondary',
                )
                .children(
                  repeatIcon(h, 'size-4 shrink-0'),
                  h.span.children(
                    stats.rate === null
                      ? habitStreakLabel(stats, model.digits)
                      : habitBadgeLabel(stats, model.digits),
                  ),
                ),
              h.span
                .class('text-base-content/75')
                .children(habitBestLabel(stats, model.digits)),
            ),
          period === null
            ? undefined
            : h.span
                .class('text-xs text-base-content/75')
                .children(`دورهٔ شمارش: ${period}`),
          h.div
            .class('flex flex-wrap items-center gap-x-3 gap-y-1')
            .children(
              h.span
                .class('text-xs leading-6 text-base-content/80')
                .children(
                  `نرخ ${localizeDigits(model.windowDays, model.digits)} روزه`,
                ),
              rateView(h, stats, model.windowDays, model.digits),
            ),
        ),
      h.div
        .class('flex min-w-0 flex-wrap items-start justify-between gap-1')
        .children(
          actionButton(h, {
            variant: 'soft',
            size: 'sm',
            class: 'min-h-11',
            ariaLabel: `نقشه ماه ${habit.title}`,
            onClick: HabitsMessage.ClickedToggleHeat({ habitId: habit.id }),
          })
            .attr('aria-expanded', Option.isSome(maybeHeat) ? 'true' : 'false')
            .children(calendarIcon(h, 'size-4'), 'نقشهٔ ماه'),
          h.details.class('group min-w-0 flex-1').children(
            h.summary
              .class(
                'flex min-h-11 cursor-pointer items-center justify-end gap-1 rounded-xl px-2 text-sm font-medium text-base-content/75 hover:bg-base-200 hover:text-primary group-open:text-primary',
              )
              .children(
                'مدیریت',
                chevronDownIcon(h, 'size-4 group-open:rotate-180'),
              ),
            h.div
              .class('flex flex-wrap items-center justify-end gap-1')
              .children(
                actionButton(h, {
                  variant: 'ghost',
                  size: 'sm',
                  class: 'min-h-11',
                  ariaLabel: `ویرایش ${habit.title}`,
                  onClick: HabitsMessage.RequestedOpenEdit({
                    habitId: habit.id,
                  }),
                }).children('ویرایش'),
                isOwner
                  ? actionButton(h, {
                      variant: 'ghost',
                      size: 'sm',
                      class: 'min-h-11',
                      ariaLabel:
                        habit.visibility === 'shared'
                          ? `خصوصی کردن ${habit.title}`
                          : `اشتراک ${habit.title} با خانه`,
                      onClick: HabitsMessage.ClickedToggleHabitVisibility({
                        habitId: habit.id,
                      }),
                    }).children(shareActionOf(habit.visibility).label)
                  : undefined,
                actionButton(h, {
                  variant: 'ghost',
                  size: 'sm',
                  class: 'min-h-11 text-error',
                  ariaLabel: `حذف ${habit.title}`,
                  onClick: HabitsMessage.ClickedDeleteHabit({
                    habitId: habit.id,
                    title: habit.title,
                  }),
                }).children('حذف'),
              ),
          ),
        ),
      Option.match(maybeHeat, {
        onNone: () => undefined,
        onSome: heat => heatmap(h, habit, heat, model, snapshot),
      }),
    )
}

// ── Page ──────────────────────────────────────────────────────────────────

const sourceText = (snapshot: SyncSnapshot, digits: Digits): string => {
  if (!snapshot.isOnline) {
    return 'آفلاین — نمایش از حافظهٔ محلی'
  }

  return `${localizeDigits(snapshot.pending, digits)} تغییر در انتظار همگام‌سازی`
}

const habitSummary = (snapshot: SyncSnapshot, model: HabitsModel) => {
  const { habits, habitEntries } = snapshot.mirror

  if (habits.length === 0) {
    return 'تکرارهای روزانه و هفتگی'
  }

  const today = currentToday(model)

  const completed = Array.filter(
    habits,
    habit => habitEntryOn(habitEntries, habit.id, today)?.status === 'done',
  ).length

  return `${localizeDigits(habits.length, model.digits)} عادت · ${localizeDigits(completed, model.digits)} انجام‌شده در امروز`
}

const windowPicker = (h: Html.H<HabitsMessage>, model: HabitsModel) => {
  const items = HABIT_WINDOW_DAYS.map(days => ({
    value: String(days),
    label: `${localizeDigits(days, model.digits)} روز`,
  }))

  return RadioGroup(h, {
    key: 'habit-window',
    props: { value: String(model.windowDays), items },
    onEmit: {
      Picked: ({ value }) =>
        HabitsMessage.SelectedHabitWindow({ window: windowOf(value) }),
    },
    view: group =>
      group
        .root(h.div.class('segmented'))
        .attr('aria-label', 'بازهٔ نرخ موفقیت')
        .children(
          items.map(item =>
            group
              .radio({
                element: h.button.class(SEGMENTED_OPTION_CLASS),
                value: item.value,
              })
              .children(item.label),
          ),
        ),
  })
}

const habitsPageView = (
  h: Html.H<HabitsMessage>,
  model: HabitsModel,
  snapshot: SyncSnapshot,
) =>
  h.div.class('page-wrap grid max-w-6xl grid-cols-1 gap-4 sm:gap-5').children(
    PageHeader(h, {
      title: 'عادت‌ها',
      subtitle: habitSummary(snapshot, model),
      actions: actionButton(h, {
        onClick: HabitsMessage.RequestedOpenCreate({}),
      }).children(plusIcon(h, 'size-4'), 'عادت تازه'),
    }),
    h.p
      .attr('role', 'status')
      .class('m-0 min-h-6 text-xs leading-6 text-warning')
      .children(
        h.span
          .key(snapshot.isOnline ? 'online' : 'offline')
          .children(
            snapshot.isOnline && snapshot.pending === 0
              ? ''
              : sourceText(snapshot, model.digits),
          ),
      ),
    InlineAlert(h, Option.getOrUndefined(model.maybePageError)),
    h.section.class('grid min-w-0 grid-cols-1 gap-4').children(
      snapshot.mirror.habits.length === 0
        ? undefined
        : h.div
            .class('flex flex-wrap items-center justify-between gap-2')
            .children(
              h.h2.class('m-0 text-base font-bold').children('نرخ موفقیت'),
              windowPicker(h, model),
            ),
      snapshot.mirror.habits.length === 0
        ? EmptyState(h, {
            title: 'با یک عادت کوچک شروع کنید',
            description:
              'یک عادت انتخاب کنید و روزها و زمان یادآوری‌اش را مشخص کنید.',
            icon: habitsIcon(h, 'size-6'),
            action: h.div.class('flex flex-wrap justify-center gap-2').children(
              habitPresets.map(({ title, icon }) =>
                actionButton(h, {
                  variant: 'outline',
                  size: 'sm',
                  onClick: HabitsMessage.RequestedOpenCreate({ title }),
                  class: 'min-h-11',
                }).children(
                  h.span
                    .attr('aria-hidden', 'true')
                    .class('text-base')
                    .children(icon),
                  title,
                ),
              ),
            ),
          })
        : h.ul
            .attr('aria-label', 'عادت‌ها')
            .class(
              'm-0 grid list-none grid-cols-1 items-start gap-4 p-0 md:grid-cols-2',
            )
            .children(
              snapshot.mirror.habits.map(habit =>
                habitCard(h, habit, model, snapshot),
              ),
            ),
    ),
    habitFormDialog(h, model),
    deleteHabitDialog(h, model),
    reminderPicker(h, model),
    h.p
      .attr('role', 'status')
      .attr('aria-live', 'polite')
      .class('sr-only')
      .children(model.announcement),
  )

const HabitsProps = Schema.Struct({
  /** The resolved display preferences the root read once for every page. */
  preferences: Preferences,
})

const HabitsPageDef = Html.component({
  name: 'HabitsPage',
  props: HabitsProps,
  model: HabitsModel,
  message: HabitsMessage,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
  },
})

const habitsClock = Subscription.make(
  'habits-clock',
  clockEvents(now => HabitsMessage.TickedClock({ now })),
)

export const HabitsPageNoDeps = HabitsPageDef.make({
  init: $ => ({
    // The clock Subscription writes the real instant on its first tick; the
    // loading query renders before it, so no screen paints this placeholder.
    now: 0,
    timeZone: resolveTimeZone($.props.preferences.timeZone),
    digits: $.props.preferences.digits,
    weekStart: $.props.preferences.weekStart,
    windowDays: 30,
    isFormOpen: false,
    ...emptyForm(),
    isSaving: false,
    maybePageError: Option.none(),
    announcement: '',
    maybeBusyId: Option.none(),
    maybeHeat: Option.none(),
    maybeHeatTip: Option.none(),
    maybePendingDelete: Option.none(),
    isPickerOpen: false,
  }),

  update: {
    TickedClock: ($, { now }) => $.evolve({ now }),

    RequestedOpenCreate: ($, { title }) =>
      $.evolve({
        ...emptyForm(),
        title: title ?? '',
        icon:
          habitPresets.find(preset => preset.title === title)?.icon ??
          DEFAULT_HABIT_ICON,
        isFormOpen: true,
        isSaving: false,
      }),

    RequestedOpenEdit: ($, { habitId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      return Option.match(
        Array.findFirst(
          $.queries.mirror.value.mirror.habits,
          habit => habit.id === habitId,
        ),
        {
          onNone: () => $.model,
          onSome: habit =>
            $.evolve({
              ...editedForm(habit),
              isFormOpen: true,
              isSaving: false,
            }),
        },
      )
    },

    RequestedCloseForm: $ =>
      $.evolve({ ...emptyForm(), isFormOpen: false, isSaving: false }),

    UpdatedHabitTitle: ($, { value }) => $.evolve({ title: value }),

    UpdatedHabitDescription: ($, { value }) => $.evolve({ description: value }),

    SelectedFrequencyMode: ($, { mode }) => $.evolve({ frequencyMode: mode }),

    ToggledWeekday: ($, { day }) =>
      $.evolve({ weekdays: toggleHabitWeekday($.model.weekdays, day) }),

    UpdatedTimesPerWeek: ($, { times }) =>
      times === null
        ? $.model
        : $.evolve({ timesPerWeek: clampHabitTimes(times) }),

    RequestedOpenReminderPicker: $ => $.evolve({ isPickerOpen: true }),

    RequestedCloseReminderPicker: $ => $.evolve({ isPickerOpen: false }),

    PickedReminderTime: ($, { value }) =>
      $.evolve({ reminderTime: value, isPickerOpen: false }),

    ClearedReminderTime: $ =>
      $.evolve({ reminderTime: '', isPickerOpen: false }),

    SelectedHabitIcon: ($, { icon }) =>
      Array.contains(habitIconChoices($.model.icon), icon)
        ? $.evolve({ icon })
        : $.model,

    SelectedHabitColor: ($, { color }) =>
      Array.some(HABIT_COLORS, entry => entry.value === color)
        ? $.evolve({ color })
        : $.model,

    SubmittedHabitForm: $ => {
      const title = $.model.title.trim()

      if ($.model.isSaving || title === '') {
        return $.model
      }

      const draft = {
        title,
        description: optionalText($.model.description),
        reminderTime: optionalText($.model.reminderTime),
        frequency: habitFrequencyDraft(
          $.model.frequencyMode,
          $.model.weekdays,
          $.model.timesPerWeek,
        ),
        icon: $.model.icon,
        color: $.model.color,
      }

      const started = $.evolve({
        isSaving: true,
        maybeFormError: Option.none(),
      })

      return Option.match($.model.maybeEditingId, {
        onNone: () =>
          started.run(
            CreateHabit.make({
              ...draft,
              timeZone: habitTimeZone($.model.timeZone),
            }),
          ),
        onSome: habitId => {
          if (!AsyncResult.isSuccess($.queries.mirror)) {
            return $.model
          }

          return Option.match(
            Array.findFirst(
              $.queries.mirror.value.mirror.habits,
              habit => habit.id === habitId,
            ),
            {
              onNone: () => $.model,
              onSome: habit =>
                started.run(UpdateHabit.make({ habit, ...draft })),
            },
          )
        },
      })
    },

    CompletedCreateHabit: ($, { title }) =>
      $.evolve({
        ...emptyForm(),
        isFormOpen: false,
        isSaving: false,
        announcement: `عادت تازه: ${title}`,
      }),

    FailedCreateHabit: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeFormError: Option.some(message),
      }),

    CompletedUpdateHabit: ($, { title }) =>
      $.evolve({
        ...emptyForm(),
        isFormOpen: false,
        isSaving: false,
        announcement: `عادت به‌روز شد: ${title}`,
      }),

    FailedUpdateHabit: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeFormError: Option.some(message),
      }),

    ClickedToggleHabitVisibility: ($, { habitId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value

      return Option.match(
        Array.findFirst(snapshot.mirror.habits, habit => habit.id === habitId),
        {
          onNone: () => $.model,
          onSome: habit =>
            Option.contains(snapshot.maybeUserId, habit.ownerId)
              ? $.evolve({ maybePageError: Option.none() }).run(
                  SetHabitVisibility.make({
                    habitId,
                    visibility:
                      habit.visibility === 'shared' ? 'private' : 'shared',
                  }),
                )
              : $.model,
        },
      )
    },

    CompletedSetHabitVisibility: ($, { visibility }) =>
      $.evolve({
        announcement:
          visibility === 'shared'
            ? 'عادت با خانه به اشتراک گذاشته شد'
            : 'عادت خصوصی شد',
      }),

    FailedSetHabitVisibility: ($, { message }) =>
      $.evolve({ maybePageError: Option.some(message) }),

    ClickedDeleteHabit: ($, { habitId, title }) =>
      AsyncResult.isSuccess($.queries.mirror) &&
      $.queries.mirror.value.status === 'ready'
        ? $.evolve({
            maybePendingDelete: Option.some({ habitId, title }),
          })
        : $.model,

    RequestedCloseDelete: $ => $.evolve({ maybePendingDelete: Option.none() }),

    ConfirmedDeleteHabit: $ =>
      Option.match($.model.maybePendingDelete, {
        onNone: () => $.model,
        onSome: pending =>
          $.evolve({
            maybePendingDelete: Option.none(),
            maybePageError: Option.none(),
          }).run(
            DeleteHabit.make({
              habitId: pending.habitId,
              title: pending.title,
            }),
          ),
      }),

    CompletedDeleteHabit: ($, { habitId, title }) => {
      const isEdited = Option.contains($.model.maybeEditingId, habitId)

      const cleared = {
        ...$.model,
        ...emptyForm(),
        isFormOpen: false,
      }

      const base = isEdited ? cleared : $.model

      return {
        ...base,
        maybeHeat: Option.exists(
          $.model.maybeHeat,
          heat => heat.habitId === habitId,
        )
          ? Option.none()
          : $.model.maybeHeat,
        announcement: `حذف شد: ${title}`,
      }
    },

    FailedDeleteHabit: ($, { message }) =>
      $.evolve({ maybePageError: Option.some(message) }),

    ClickedTapHabit: ($, { habitId, title, status }) => {
      if (
        Option.isSome($.model.maybeBusyId) ||
        !AsyncResult.isSuccess($.queries.mirror) ||
        $.queries.mirror.value.status !== 'ready'
      ) {
        return $.model
      }

      return $.evolve({
        maybeBusyId: Option.some(habitId),
        maybePageError: Option.none(),
      }).run(
        TapHabit.make({
          status,
          habitId,
          title,
          localDate: currentToday($.model),
          timeZone: habitTimeZone($.model.timeZone),
        }),
      )
    },

    CompletedTapHabit: ($, { title, status }) =>
      $.evolve({
        maybeBusyId: Option.none(),
        maybePageError: Option.none(),
        announcement: `${title}: ${habitStatusLabel(status)}`,
      }),

    FailedTapHabit: ($, { message }) =>
      $.evolve({
        maybeBusyId: Option.none(),
        maybePageError: Option.some(message),
      }),

    SelectedHabitWindow: ($, { window }) =>
      Array.contains(HABIT_WINDOW_DAYS, window)
        ? $.evolve({ windowDays: window })
        : $.model,

    ClickedToggleHeat: ($, { habitId }) => {
      if (Option.exists($.model.maybeHeat, heat => heat.habitId === habitId)) {
        return $.evolve({
          maybeHeat: Option.none(),
          maybeHeatTip: Option.none(),
        })
      }

      return $.evolve({
        maybeHeat: Option.some({
          habitId,
          month: currentMonth($.model),
        }),
        maybeHeatTip: Option.none(),
      })
    },

    PressedPreviousHeatMonth: $ => $.evolve(shiftHeat($.model, -1)),

    PressedNextHeatMonth: $ => $.evolve(shiftHeat($.model, 1)),

    ClickedCurrentHeatMonth: $ =>
      Option.match($.model.maybeHeat, {
        onNone: () => $.model,
        onSome: heat =>
          $.evolve({
            maybeHeat: Option.some({
              habitId: heat.habitId,
              month: currentMonth($.model),
            }),
          }),
      }),

    OpenedHeatTip: ($, { date }) =>
      $.evolve({ maybeHeatTip: Option.some(date) }),

    ClosedHeatTip: ($, { date }) =>
      Option.contains($.model.maybeHeatTip, date)
        ? $.evolve({ maybeHeatTip: Option.none() })
        : $.model,
  },

  subscriptions: () => [habitsClock],

  head: () => [Head.title('عادت‌ها | تالی')],

  view: (h, model) =>
    AsyncResult.match(h.queries.mirror, {
      onInitial: () =>
        h.p
          .attr('role', 'status')
          .class(
            'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
          )
          .children(
            h.span.attr('aria-hidden', 'true').class('spinner spinner-sm'),
            'در حال خواندن عادت‌ها…',
          ),
      onFailure: () =>
        h.p
          .attr('role', 'alert')
          .class('notice notice-error m-0 text-sm leading-7')
          .children('خواندن عادت‌ها ناموفق بود.'),
      onSuccess: ({ value }) => {
        if (value.status === 'failed') {
          return h.p
            .attr('role', 'alert')
            .class('notice notice-error m-0 text-sm leading-7')
            .children(
              Option.getOrElse(value.maybeError, () => 'حافظه‌ی محلی باز نشد.'),
            )
        }

        // The mirror and the clock start independently. A warm mirror can
        // arrive first and would briefly show the wrong day or month.
        if (value.status !== 'ready' || model.now === 0) {
          return h.p
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .attr('role', 'status')
            .children(
              h.span.attr('aria-hidden', 'true').class('spinner spinner-sm'),
              'در حال آماده‌سازی…',
            )
        }

        return habitsPageView(h, model, value)
      },
    }),
})

export const HabitsPage = Component.provide(HabitsPageNoDeps, [
  MirrorQuery.layer,
  CreateHabit.layer,
  UpdateHabit.layer,
  DeleteHabit.layer,
  SetHabitVisibility.layer,
  TapHabit.layer,
])
