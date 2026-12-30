import { Schema } from 'effect'
import { Command } from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'
import { Field, Fieldset, Input, TimeOfDay } from 'effect/ui/kit'

import { localizeDigits, toLatinDigits } from '@tali/domain'

import { actionButton } from './button'
import { classNames } from './class-names'

export const TimePart = Schema.Literals(['hour', 'minute'])

type TimePart = typeof TimePart.Type

const Segment = Html.ref('TimePickerSegment', 'input')

export const focusTimePart = (part: TimePart) =>
  HtmlCommand.Focus.make({ ref: Segment.at(part) }).pipe(Command.asNoop)

export const selectTimePart = (part: TimePart) =>
  HtmlCommand.Select.make({ ref: Segment.at(part) }).pipe(Command.asNoop)

const pad = (value: string | number) => String(value).padStart(2, '0')
const limit = (part: TimePart) => (part === 'hour' ? 24 : 60)

const valid = (part: TimePart, value: string) =>
  /^\d{1,2}$/.test(value) && Number(value) < limit(part)

/** Keep missing or out-of-range segments in the draft, never in the wire value. */
export const clockValue = (draft: string): string | undefined => {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(draft)

  if (!match) return undefined

  const time = `${pad(match[1] ?? '')}:${pad(match[2] ?? '')}`

  return Schema.is(TimeOfDay)(time) ? time : undefined
}

const stepClock = (clock: string, delta: number) => {
  const minutes = Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))
  const next = (minutes + delta + 1440) % 1440

  return `${pad(Math.floor(next / 60))}:${pad(next % 60)}`
}

type Config<Message> = {
  value: string
  autoFocus: boolean
  onUpdate: (value: string, advance?: boolean) => Message
  onFocus: (part: TimePart) => Message
  onSelect: (part: TimePart) => Message
  onConfirm: Message
}

/** Two labelled, numeric fields in clock order, even inside an RTL dialog.
 * The dialog owns the entire draft, so Confirm never depends on a blur event.
 */
export const TimePicker = <Message>(
  h: Html.H<Message>,
  config: Config<Message>,
) => {
  const [hour = '', minute = ''] = config.value.split(':')
  const clock = clockValue(config.value)

  const segment = (part: TimePart) => {
    const isHour = part === 'hour'
    const value = isHour ? hour : minute
    const invalid = !valid(part, value)

    const replace = (next: string) =>
      isHour ? `${next}:${minute}` : `${hour}:${next}`

    const edit = ({ value: raw, inputType, composing }: Html.InputPayload) => {
      const next = toLatinDigits(raw)

      if (!/^\d{0,2}$/.test(next)) return config.onUpdate(config.value)

      const advance =
        isHour &&
        !composing &&
        !inputType.startsWith('delete') &&
        valid(part, next) &&
        (next.length === 2 || Number(next) > 2)

      return config.onUpdate(replace(next), advance)
    }

    const keydown = (key: Html.KeyPayload) => {
      if (key.composing || key.ctrl || key.meta || key.alt) return undefined

      if (key.key === 'Enter')
        return isHour ? config.onFocus('minute') : config.onConfirm

      if (key.key === ':') return config.onFocus('minute')

      if (key.shift) return undefined

      if (key.key === 'Backspace' && !isHour && value === '')
        return config.onFocus('hour')

      if (key.key !== 'ArrowUp' && key.key !== 'ArrowDown') return undefined

      const step = key.key === 'ArrowUp' ? 1 : -1
      const range = limit(part)
      const next = invalid ? 0 : (Number(value) + step + range) % range

      return config.onUpdate(replace(pad(next)))
    }

    return Field(h, {
      key: part,
      props: { invalid, filled: value !== '' },
      view: field =>
        field
          .root(
            h.div.class(
              'grid min-w-0 grid-rows-[auto_auto_minmax(1rem,auto)] gap-1 text-center',
            ),
          )
          .children(
            field
              .label(h.label.class('text-xs font-medium text-base-content/75'))
              .children(isHour ? 'ساعت' : 'دقیقه'),
            Input(h, {
              element: field.control(h.input),
              props: { value: localizeDigits(value) },
            })
              .ref(Segment.at(part))
              .attr('type', 'text')
              .attr('dir', 'ltr')
              .attr('inputmode', 'numeric')
              .attr('autocomplete', 'off')
              .attr('autofocus', config.autoFocus && isHour ? '' : undefined)
              .attr('enterkeyhint', isHour ? 'next' : 'done')
              .attr('placeholder', '––')
              .class(
                'field-input min-h-14 px-1 text-center text-2xl font-bold tabular-nums',
              )
              .on('input', edit)
              .on('focus', config.onSelect(part))
              .on('mousedown', config.onFocus(part), { preventDefault: true })
              .on('click', config.onSelect(part))
              .on('blur', () =>
                !invalid && value.length === 1
                  ? config.onUpdate(replace(pad(value)))
                  : undefined,
              )
              .on('keydown', keydown, { preventDefault: true })
              .on(
                'paste',
                ({ text }) => {
                  const digits = toLatinDigits(text.trim())
                  const full = /^(\d{1,2}):?(\d{2})$/.exec(digits)

                  if (full)
                    return config.onUpdate(`${pad(full[1] ?? '')}:${full[2]}`)

                  return /^\d{1,2}$/.test(digits)
                    ? config.onUpdate(replace(digits))
                    : config.onUpdate(config.value)
                },
                { preventDefault: true },
              ),
            field
              .error(
                h.span
                  .attr('dir', 'rtl')
                  .class('text-xs font-medium text-error'),
              )
              ?.children(isHour ? '۰ تا ۲۳' : '۰ تا ۵۹'),
          ),
    })
  }

  const step = (delta: number) => {
    const press: { onClick?: Message } =
      clock === undefined
        ? {}
        : { onClick: config.onUpdate(stepClock(clock, delta)) }

    return actionButton(h, {
      variant: 'soft',
      ariaLabel: delta < 0 ? '۵ دقیقه قبل' : '۵ دقیقه بعد',
      disabled: clock === undefined,
      ...press,
      class: classNames(
        'mt-6 min-h-11 min-w-11 whitespace-nowrap px-2 text-base tabular-nums @max-[16rem]/time:row-start-2 @max-[16rem]/time:mt-0',
        delta < 0
          ? '@max-[16rem]/time:col-start-1'
          : '@max-[16rem]/time:col-start-3',
      ),
    }).children(delta < 0 ? '−۵' : '+۵')
  }

  return Fieldset(h, {
    view: group =>
      group
        .root(h.fieldset.class('@container/time min-w-0'))
        .children(
          group.legend(h.div.class('sr-only')).children('زمان ۲۴ ساعته'),
          h.div
            .attr('dir', 'ltr')
            .class(
              'grid grid-cols-[auto_minmax(0,5rem)_auto_minmax(0,5rem)_auto] items-start justify-center gap-2 @max-[16rem]/time:grid-cols-[minmax(0,5rem)_auto_minmax(0,5rem)]',
            )
            .children(
              step(-5),
              segment('hour'),
              h.span
                .attr('aria-hidden', 'true')
                .class(
                  'mt-5 grid h-14 place-items-center text-2xl font-semibold text-base-content/65',
                )
                .children(':'),
              segment('minute'),
              step(5),
            ),
        ),
  })
}
