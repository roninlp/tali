import { Option, Schema } from 'effect'
import type { Html } from 'effect/ui/html'
import { Field, TimeField, TimeOfDay, timeOfDayParts } from 'effect/ui/kit'

import { localizeDigits } from '@tali/domain'

import { actionButton } from './button'

/**
 * The shared time control on `effect/ui/kit`'s `TimeField`.
 *
 * The owner holds the value as the app's `HH:mm` wire format and maps the
 * emitted `HH:mm` back into its Model; the field keeps its own draft while the
 * user types and commits on blur or Enter. The two steppers walk the same
 * pipeline in five-minute steps and wrap around midnight, so `00:00` minus
 * five is `23:55` and `23:55` plus five is `00:00`.
 *
 * `fa-IR` both formats and reads the Persian digits: the kit normalizes typed
 * text to ASCII digits before parsing, and its formatter is pinned to UTC, so
 * the wall clock the app holds is what the input shows.
 */

const LOCALE = 'fa-IR'
const STEP_MINUTES = 5
const MINUTES_PER_DAY = 24 * 60

const PREVIEW_CLASS =
  'rounded-lg bg-primary/10 px-2.5 py-1 text-[1.05rem] font-bold tabular-nums text-primary'

const INPUT_CLASS =
  'field-input min-h-10 w-24 text-center text-[0.95rem] font-medium tabular-nums tracking-[0.06em]'

const STEPPER_CLASS = 'min-h-10'

const HINT = 'ساعت را ۲۴ ساعتی وارد کنید یا با دکمه‌ها پنج دقیقه جابه‌جا شوید.'

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** Wraps minutes into one day, so stepping past midnight lands in the day. */
const wrapMinutes = (minutes: number): number =>
  ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY

const clockOfMinutes = (minutes: number): string => {
  const wrapped = wrapMinutes(minutes)

  return `${pad2(Math.floor(wrapped / 60))}:${pad2(wrapped % 60)}`
}

const minutesOfClock = (time: TimeOfDay): number => {
  const { hour, minute } = timeOfDayParts(time)

  return hour * 60 + minute
}

const decodeClock = (value: string): TimeOfDay | undefined =>
  Option.getOrUndefined(Schema.decodeOption(TimeOfDay)(value))

export type TimePickerConfig<Message> = Readonly<{
  /** Names the field among its siblings; a stable name, never a list index. */
  key: string
  /** The current wall clock as `HH:mm`, the picker's wire format. */
  value: string
  /** The visible label tied to the input. Defaults to «ساعت». */
  label?: string
  /** The new `HH:mm` from a commit or a stepper press. */
  onUpdate: (value: string) => Message
}>

/**
 * A labelled, 24-hour time field with five-minute steppers.
 *
 * ```ts
 * TimePicker(h, {
 *   key: 'reminder-time',
 *   value: model.time,
 *   onUpdate: value => Message.UpdatedTime({ value }),
 * })
 * ```
 */
export const TimePicker = <Message>(
  h: Html.H<Message>,
  config: TimePickerConfig<Message>,
) => {
  const time = decodeClock(config.value)

  const earlier =
    time === undefined
      ? undefined
      : clockOfMinutes(minutesOfClock(time) - STEP_MINUTES)

  const later =
    time === undefined
      ? undefined
      : clockOfMinutes(minutesOfClock(time) + STEP_MINUTES)

  const preview =
    time === undefined
      ? '—'
      : localizeDigits(clockOfMinutes(minutesOfClock(time)))

  const press = (target: string | undefined): Readonly<{ onClick?: Message }> =>
    target === undefined ? {} : { onClick: config.onUpdate(target) }

  return Field(h, {
    key: config.key,
    props: { filled: time !== undefined, described: true },
    view: field =>
      field.root(h.div.class('grid gap-2')).children(
        h.div
          .class('flex items-center justify-between gap-2')
          .children(
            field
              .label(
                h.label.class(
                  'text-[0.72rem] font-medium text-base-content/70',
                ),
              )
              .children(config.label ?? 'ساعت'),
            h.span
              .attr('aria-live', 'polite')
              .class(PREVIEW_CLASS)
              .children(preview),
          ),
        h.div.class('flex items-center justify-center gap-2').children(
          actionButton(h, {
            variant: 'ghost',
            size: 'sm',
            square: true,
            class: STEPPER_CLASS,
            ariaLabel: '۵ دقیقه قبل',
            disabled: earlier === undefined,
            ...press(earlier),
          }).children('−'),
          TimeField(h, {
            key: config.key,
            props: {
              value: time === undefined ? null : time,
              locale: LOCALE,
              hourCycle: 'h23',
            },
            onEmit: {
              Committed: ({ time: committed }) =>
                committed === null
                  ? undefined
                  : config.onUpdate(clockOfMinutes(minutesOfClock(committed))),
            },
            view: timeField =>
              timeField
                .input(field.control(h.input.class(INPUT_CLASS)))
                .attr('dir', 'ltr')
                .attr('inputmode', 'numeric'),
          }),
          actionButton(h, {
            variant: 'ghost',
            size: 'sm',
            square: true,
            class: STEPPER_CLASS,
            ariaLabel: '۵ دقیقه بعد',
            disabled: later === undefined,
            ...press(later),
          }).children('+'),
        ),
        field
          .description(
            h.p.class(
              'm-0 text-center text-[0.66rem] leading-5 text-base-content/70',
            ),
          )
          .children(HINT),
      ),
  })
}
