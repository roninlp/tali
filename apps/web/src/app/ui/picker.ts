import { Schema } from 'effect'
import { UiSchema, type View } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Button, Dialog, DialogDismissReason, NumberField } from 'effect/ui/kit'

import {
  JALALI_MONTHS,
  JALALI_WEEKDAYS,
  addJalaliMonths,
  formatJalaliDate,
  jalaliDate,
  jalaliMonthGrid,
  localizeDigits,
  toIsoDate,
  toJalaliDate,
  toJalaliFields,
} from '@tali/domain'

import { actionButton } from './button'
import { classNames } from './class-names'
import {
  calendarIcon,
  chevronLeftIcon,
  chevronRightIcon,
  closeIcon,
} from './icons'

/**
 * The shared Jalali date and time picker, ported from the Foldkit tree.
 *
 * A screen owns one picker at a time: pressing a trigger opens it with the
 * current value, and the dialog seeds its visible month and draft values in
 * `init`. Consumers re-key the component when they open it, so the props are
 * the initial state and the Model is a draft until it confirms.
 *
 * Dates stay ISO `YYYY-MM-DD` on the wire (the grid shows Jalali months and
 * Persian digits), times stay `HH:mm`, and `datetime` reports a local
 * `YYYY-MM-DDTHH:mm` pair the screen resolves against its own timezone.
 */

export const PickerMode = Schema.Literals(['date', 'time', 'datetime'])

export type PickerMode = typeof PickerMode.Type

export const JalaliPickerProps = Schema.Struct({
  /** Whether the dialog shows. The consumer changes it on the emitted events. */
  open: Schema.Boolean,
  mode: PickerMode,
  /** The current value: an ISO date, an `HH:mm` time, or both joined by `T`. */
  value: Schema.String,
  /** Today in the household zone, as `YYYY-MM-DD`; the grid's shortcut. */
  today: Schema.String,
  /** The dialog title, such as «انتخاب تاریخ». */
  title: Schema.String,
})

export type JalaliPickerProps = typeof JalaliPickerProps.Type

export const JalaliPickerModel = Schema.Struct({
  viewYear: Schema.Int,
  viewMonth: Schema.Int,
  dateValue: Schema.String,
  timeValue: Schema.String,
})

export type JalaliPickerModel = typeof JalaliPickerModel.Type

export const PickerMessage = UiSchema.TaggedEnum({
  ClickedPreviousMonth: {},
  ClickedNextMonth: {},
  ClickedDay: { date: Schema.String },
  UpdatedHour: { value: Schema.NullOr(Schema.Int) },
  UpdatedMinute: { value: Schema.NullOr(Schema.Int) },
  ClickedToday: {},
  ClickedClear: {},
  ClickedConfirm: {},
  RequestedClosePicker: { reason: DialogDismissReason },
})

export type PickerMessage = typeof PickerMessage.Type

export const PickerEvents = UiSchema.TaggedEnum({
  PickedValue: { value: Schema.String },
  ClearedValue: {},
  RequestedClose: {},
})

export type PickerEvents = typeof PickerEvents.Type

// HELPERS

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const CLOCK_TIME = /^(\d{1,2}):(\d{2})$/
const LOCAL_DATETIME = /^(\d{4}-\d{2}-\d{2})T(\d{1,2}):(\d{2})$/

const pad2 = (value: number): string => String(value).padStart(2, '0')

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(maximum, Math.max(minimum, value))

const isValidIsoDate = (value: string): boolean =>
  ISO_DATE.test(value) && !Number.isNaN(Date.parse(value))

const isValidClockTime = (value: string): boolean => CLOCK_TIME.test(value)

const clockParts = (value: string) => {
  const match = CLOCK_TIME.exec(value)

  if (match === null) {
    return { hour: 9, minute: 0 }
  }

  const hour = Number.parseInt(match[1] ?? '0', 10)
  const minute = Number.parseInt(match[2] ?? '0', 10)

  return {
    hour: Number.isNaN(hour) ? 9 : clamp(hour, 0, 23),
    minute: Number.isNaN(minute) ? 0 : clamp(minute, 0, 59),
  }
}

const timeOf = (hour: number, minute: number): string =>
  `${pad2(hour)}:${pad2(minute)}`

const jalaliMonthOf = (isoDate: string) => {
  if (!isValidIsoDate(isoDate)) {
    return { year: 1404, month: 1 }
  }

  const fields = toJalaliFields(toJalaliDate(isoDate))

  return { year: fields.year, month: fields.month }
}

const seedValues = (props: JalaliPickerProps) => {
  const maybeToday = isValidIsoDate(props.today) ? props.today : ''

  if (props.mode === 'date') {
    return {
      dateValue: isValidIsoDate(props.value) ? props.value : '',
      timeValue: '09:00',
    }
  }

  if (props.mode === 'time') {
    return {
      dateValue: maybeToday,
      timeValue: isValidClockTime(props.value) ? props.value : '09:00',
    }
  }

  const match = LOCAL_DATETIME.exec(props.value)
  const datePart = match?.[1] ?? ''

  if (match === null) {
    return { dateValue: maybeToday, timeValue: '09:00' }
  }

  return {
    dateValue: isValidIsoDate(datePart) ? datePart : maybeToday,
    timeValue: timeOf(
      clamp(Number.parseInt(match[2] ?? '9', 10), 0, 23),
      clamp(Number.parseInt(match[3] ?? '0', 10), 0, 59),
    ),
  }
}

const valueOf = (model: JalaliPickerModel, mode: PickerMode): string => {
  if (mode === 'date') {
    return model.dateValue
  }

  if (mode === 'time') {
    return model.timeValue
  }

  if (model.dateValue === '') {
    return ''
  }

  const parts = clockParts(model.timeValue)

  return `${model.dateValue}T${timeOf(parts.hour, parts.minute)}`
}

/** The value the trigger shows: a Jalali date, a localized time, or both. */
export const pickerDisplayValue = (
  mode: PickerMode,
  value: string,
): string | undefined => {
  if (mode === 'date') {
    return isValidIsoDate(value)
      ? formatJalaliDate(toJalaliDate(value), { style: 'medium' })
      : undefined
  }

  if (mode === 'time') {
    return isValidClockTime(value) ? localizeDigits(value) : undefined
  }

  const match = LOCAL_DATETIME.exec(value)
  const datePart = match?.[1] ?? ''

  if (!isValidIsoDate(datePart)) {
    return undefined
  }

  const hour = clamp(Number.parseInt(match?.[2] ?? '9', 10), 0, 23)
  const minute = clamp(Number.parseInt(match?.[3] ?? '0', 10), 0, 59)

  return `${formatJalaliDate(toJalaliDate(datePart), { style: 'medium' })}، ${localizeDigits(timeOf(hour, minute))}`
}

const shiftedMonth = (model: JalaliPickerModel, delta: number) => {
  const next = addJalaliMonths(
    jalaliDate(model.viewYear, model.viewMonth, 1),
    delta,
  )

  const fields = toJalaliFields(next)

  return { viewYear: fields.year, viewMonth: fields.month }
}

// VIEW

const PANEL_CLASS =
  'float-card grid w-full max-w-[23.5rem] max-h-[calc(100dvh-2rem)] gap-3 overflow-y-auto rounded-b-none rounded-t-3xl p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:rounded-2xl'

const NAV_BUTTON_CLASS = 'text-base-content/70'

/** Indexes into `JALALI_WEEKDAYS`, which is Monday-indexed. */
const WEEKDAY_ORDER: ReadonlyArray<number> = [5, 6, 0, 1, 2, 3, 4]

const monthTitle = (year: number, month: number): string =>
  `${JALALI_MONTHS[month - 1] ?? ''} ${localizeDigits(year)}`

const dayClass = (
  isSelected: boolean,
  isToday: boolean,
  inMonth: boolean,
): string =>
  classNames(
    'grid size-10 place-items-center rounded-full text-[0.82rem] leading-none tabular-nums transition-colors',
    isSelected
      ? 'bg-primary font-bold text-primary-content shadow-sm'
      : inMonth
        ? 'text-base-content hover:bg-base-200'
        : 'text-base-content/70 hover:bg-base-200/70',
    isToday && !isSelected ? 'ring-1 ring-primary/45' : undefined,
  )

const weekdayRow = (h: Html.H<PickerMessage>) =>
  h.div.class('grid grid-cols-7 gap-1 px-0.5').children(
    WEEKDAY_ORDER.map(index => {
      const label = JALALI_WEEKDAYS[index] ?? ''

      return h.span
        .key(`weekday-${index}`)
        .attr('aria-hidden', 'true')
        .class(
          'py-1 text-center text-[0.66rem] font-medium text-base-content/70',
        )
        .children(label.slice(0, 1))
    }),
  )

const monthGridView = (
  h: Html.H<PickerMessage>,
  model: JalaliPickerModel,
  today: string,
) => {
  const grid = jalaliMonthGrid(model.viewYear, model.viewMonth)

  const weeks = grid.weeks.map((week, weekIndex) =>
    h.div
      .key(`week-${weekIndex}`)
      .class('grid grid-cols-7 gap-1')
      .children(
        week.days.map(day => {
          const iso = toIsoDate(day.date)
          const isSelected = iso === model.dateValue
          const isToday = iso === today

          return Button(h, {
            onPress: PickerMessage.ClickedDay({ date: iso }),
          })
            .key(iso)
            .attr('aria-label', formatJalaliDate(day.date, { style: 'long' }))
            .attr('aria-current', isToday ? 'date' : undefined)
            .attr('data-selected', isSelected ? 'true' : 'false')
            .attr('data-today', isToday ? 'true' : 'false')
            .attr('data-outside', day.inMonth ? 'false' : 'true')
            .class(dayClass(isSelected, isToday, day.inMonth))
            .children(localizeDigits(toJalaliFields(day.date).day))
        }),
      ),
  )

  return h.div
    .attr('role', 'grid')
    .attr('aria-label', monthTitle(model.viewYear, model.viewMonth))
    .class('grid grid-cols-1 gap-1')
    .children(weekdayRow(h), weeks)
}

const monthNavView = (h: Html.H<PickerMessage>, model: JalaliPickerModel) =>
  h.div.class('flex items-center justify-between gap-2').children(
    actionButton(h, {
      variant: 'ghost',
      size: 'sm',
      square: true,
      ariaLabel: 'ماه قبل',
      class: NAV_BUTTON_CLASS,
      onClick: PickerMessage.ClickedPreviousMonth(),
    }).children(chevronRightIcon(h, 'size-4')),
    h.span
      .class('text-[0.85rem] font-semibold tabular-nums')
      .children(monthTitle(model.viewYear, model.viewMonth)),
    actionButton(h, {
      variant: 'ghost',
      size: 'sm',
      square: true,
      ariaLabel: 'ماه بعد',
      class: NAV_BUTTON_CLASS,
      onClick: PickerMessage.ClickedNextMonth(),
    }).children(chevronLeftIcon(h, 'size-4')),
  )

const numberFieldRow = (
  h: Html.H<PickerMessage>,
  config: Readonly<{
    key: string
    label: string
    value: number
    min: number
    max: number
    onEmit: (value: number | null) => PickerMessage
  }>,
) =>
  NumberField(h, {
    key: config.key,
    props: {
      value: config.value,
      min: config.min,
      max: config.max,
    },
    onEmit: {
      Updated: ({ value }) => config.onEmit(value),
      Committed: () => undefined,
    },
    view: numberField =>
      numberField.root(h.div.class('grid min-w-0 gap-1')).children(
        h.span
          .class('text-[0.68rem] text-center text-base-content/70')
          .children(config.label),
        numberField.group(h.div.class('flex items-center gap-1')).children(
          numberField
            .decrement({
              element: h.button.class('btn btn-ghost btn-sm btn-square'),
            })
            .children('−'),
          numberField.input(
            h.input
              .attr('aria-label', config.label)
              .class('field-input w-14 text-center tabular-nums'),
          ),
          numberField
            .increment({
              element: h.button.class('btn btn-ghost btn-sm btn-square'),
            })
            .children('+'),
        ),
      ),
  })

const timeView = (h: Html.H<PickerMessage>, model: JalaliPickerModel) => {
  const { hour, minute } = clockParts(model.timeValue)

  return h.div.class('grid gap-2').children(
    h.div.class('flex items-center justify-between gap-2').children(
      h.span
        .class('text-[0.72rem] font-medium text-base-content/70')
        .children('ساعت'),
      h.span
        .attr('aria-live', 'polite')
        .class(
          'rounded-lg bg-primary/10 px-2.5 py-1 text-[1.05rem] font-bold tabular-nums text-primary',
        )
        .children(localizeDigits(timeOf(hour, minute))),
    ),
    h.div
      .attr('dir', 'ltr')
      .class('flex items-start justify-center gap-2')
      .children(
        numberFieldRow(h, {
          key: 'picker-hour',
          label: 'ساعت',
          value: hour,
          min: 0,
          max: 23,
          onEmit: value => PickerMessage.UpdatedHour({ value }),
        }),
        h.span.class('pt-7 text-lg text-base-content/70').children(':'),
        numberFieldRow(h, {
          key: 'picker-minute',
          label: 'دقیقه',
          value: minute,
          min: 0,
          max: 59,
          onEmit: value => PickerMessage.UpdatedMinute({ value }),
        }),
      ),
    h.p
      .attr('aria-hidden', 'true')
      .class('m-0 text-center text-[0.66rem] text-base-content/70')
      .children('ساعت و دقیقه را با دکمه‌ها یا کیبورد تغییر دهید.'),
  )
}

const footer = (h: Html.H<PickerMessage>, mode: PickerMode) =>
  h.div.class('flex items-center justify-between gap-2 pt-1').children(
    h.div.class('flex items-center gap-1').children(
      mode === 'time'
        ? undefined
        : actionButton(h, {
            variant: 'ghost',
            size: 'sm',
            onClick: PickerMessage.ClickedToday(),
          }).children('امروز'),
      actionButton(h, {
        variant: 'ghost',
        size: 'sm',
        class: 'text-base-content/70',
        onClick: PickerMessage.ClickedClear(),
      }).children('پاک کردن'),
    ),
    actionButton(h, {
      variant: 'primary',
      size: 'sm',
      onClick: PickerMessage.ClickedConfirm(),
    }).children('تأیید'),
  )

const JalaliPickerDef = Html.component({
  name: 'JalaliPicker',
  props: JalaliPickerProps,
  model: JalaliPickerModel,
  message: PickerMessage,
  events: PickerEvents,
  restore: false,
})

/**
 * The picker dialog. Mount it once per open, re-keyed by the consumer:
 *
 * ```ts
 * JalaliPicker(h, {
 *   key: `picker-${model.openTarget}`,
 *   props: { open: model.isPickerOpen, mode, value, today, title },
 *   onEmit: {
 *     PickedValue: ({ value }) => Message.PickedPickerValue({ value }),
 *     ClearedValue: () => Message.ClearedPickerValue(),
 *     RequestedClose: () => Message.RequestedClosePicker(),
 *   },
 * })
 * ```
 */
export const JalaliPicker = JalaliPickerDef.make({
  init: ($): JalaliPickerModel => {
    const values = seedValues($.props)

    const anchor =
      values.dateValue === '' && isValidIsoDate($.props.today)
        ? $.props.today
        : values.dateValue

    const fields = jalaliMonthOf(anchor)

    return {
      viewYear: fields.year,
      viewMonth: fields.month,
      dateValue: values.dateValue,
      timeValue: values.timeValue,
    }
  },

  update: {
    ClickedPreviousMonth: $ => $.evolve(shiftedMonth($.model, -1)),
    ClickedNextMonth: $ => $.evolve(shiftedMonth($.model, 1)),

    ClickedDay: ($, { date }) => $.evolve({ dateValue: date }),

    UpdatedHour: ($, { value }) => {
      if (value === null) {
        return $.model
      }

      const current = clockParts($.model.timeValue)

      return $.evolve({
        timeValue: timeOf(clamp(value, 0, 23), current.minute),
      })
    },

    UpdatedMinute: ($, { value }) => {
      if (value === null) {
        return $.model
      }

      const current = clockParts($.model.timeValue)

      return $.evolve({
        timeValue: timeOf(current.hour, clamp(value, 0, 59)),
      })
    },

    ClickedToday: $ => {
      if (!isValidIsoDate($.props.today)) {
        return $.model
      }

      const fields = jalaliMonthOf($.props.today)

      return $.evolve({
        dateValue: $.props.today,
        viewYear: fields.year,
        viewMonth: fields.month,
      })
    },

    ClickedClear: $ => $.emit(PickerEvents.ClearedValue()),

    ClickedConfirm: $ => {
      const value = valueOf($.model, $.props.mode)

      return value === ''
        ? $.model
        : $.emit(PickerEvents.PickedValue({ value }))
    },

    RequestedClosePicker: $ => $.emit(PickerEvents.RequestedClose()),
  },

  view: (h, model) => {
    const isDateMode = h.props.mode === 'date'
    const isTimeMode = h.props.mode === 'time'

    return Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) =>
          PickerMessage.RequestedClosePicker({ reason }),
        Settled: () => undefined,
      },
      view: dialog =>
        h.div.class('contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('app-modal-backdrop')),
            dialog
              .viewport(
                h.div.class('fixed inset-0 grid place-items-center p-4'),
              )
              .children(
                dialog.popup(h.div.class(PANEL_CLASS)).children(
                  h.div
                    .attr('aria-hidden', 'true')
                    .class(
                      'mx-auto h-1.5 w-10 rounded-full bg-base-content/15 sm:hidden',
                    ),
                  h.div
                    .class('flex items-center justify-between gap-2')
                    .children(
                      dialog
                        .title(h.h2.class('m-0 text-[0.95rem] font-bold'))
                        .children(h.props.title),
                      dialog
                        .close(
                          actionButton(h, {
                            variant: 'ghost',
                            size: 'sm',
                            square: true,
                            ariaLabel: 'بستن',
                          }),
                        )
                        .children(closeIcon(h, 'size-4')),
                    ),
                  isTimeMode ? undefined : monthNavView(h, model),
                  isTimeMode
                    ? undefined
                    : monthGridView(h, model, h.props.today),
                  isDateMode ? undefined : timeView(h, model),
                  footer(h, h.props.mode),
                ),
              ),
          ),
        ),
    })
  },
})

// TRIGGER

export type PickerTriggerConfig<Message> = Readonly<{
  label: string
  onClick: Message
  /** The icon builder to show at the end; the calendar icon by default. */
  icon?: (h: Html.H<Message>, className: string) => View.Content<Message>
  /** The formatted current value, from `pickerDisplayValue`. */
  value?: string
  placeholder?: string
  hint?: string
  id?: string
  disabled?: boolean
  class?: string
}>

/**
 * The labelled trigger a screen draws at a date or time field. It sends the
 * caller's message on press; the caller formats `value` with
 * `pickerDisplayValue` first.
 */
export const pickerTrigger = <Message>(
  h: Html.H<Message>,
  config: PickerTriggerConfig<Message>,
) => {
  const hasValue = config.value !== undefined && config.value !== ''

  const display = hasValue
    ? (config.value ?? '')
    : (config.placeholder ?? 'انتخاب کنید')

  const icon = config.icon ?? calendarIcon

  const trigger = actionButton(h, {
    variant: 'outline',
    disabled: config.disabled === true,
    ariaLabel: hasValue ? `${config.label}، ${display}` : config.label,
    onClick: config.onClick,
    class: classNames(
      'min-h-11 w-full justify-between text-start font-normal',
      config.class,
    ),
  })

  if (config.id !== undefined) {
    trigger.attr('id', config.id)
  }

  return h.div
    .class('grid min-w-0 gap-1')
    .children(
      h.label
        .attr('for', config.id)
        .class('text-[0.76rem] leading-6 text-base-content/70')
        .children(config.label),
      trigger.children(
        h.span
          .class(
            classNames(
              'truncate text-[0.84rem]',
              hasValue ? 'text-base-content' : 'text-base-content/70',
            ),
          )
          .children(display),
        icon(h, 'size-4 shrink-0 text-base-content/70'),
      ),
      config.hint === undefined
        ? undefined
        : h.span
            .class('text-[0.68rem] leading-5 text-base-content/70')
            .children(config.hint),
    )
}
