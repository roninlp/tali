import { Command } from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'
import { Input } from 'effect/ui/kit'

import { actionButton } from './button'
import { calendarIcon, plusIcon } from './icons'
import { pickerDisplayValue } from './picker'

const EntryRef = Html.ref('QuickEntry', 'input')

export const focusEntry = (id: string, preventScroll = true) =>
  HtmlCommand.Focus.make({
    ref: EntryRef.at(id),
    options: { preventScroll },
  }).pipe(Command.asNoop)

/** Centres an entry in the viewport, clear of the fixed app chrome. */
export const revealEntry = (id: string) =>
  HtmlCommand.ScrollIntoView.make({
    ref: EntryRef.at(id),
    options: { block: 'center', inline: 'nearest' },
  }).pipe(Command.asNoop)

/** Keep the input mounted and focusable while the local write is in flight. */
export const quickEntry = <M>(
  h: Html.H<M>,
  config: {
    id: string
    label: string
    placeholder: string
    value: string
    busy: boolean
    submitLabel: string
    onUpdate: (value: string) => M
  },
) =>
  h.div.class('entry-line flex min-w-0 items-center gap-2').children(
    Input(h, {
      props: { value: config.value },
      onUpdate: ({ value }) => config.onUpdate(value),
    })
      .ref(EntryRef.at(config.id))
      .attr('id', config.id)
      .attr('aria-label', config.label)
      .attr('placeholder', config.placeholder)
      .attr('autocomplete', 'off')
      .attr('enterkeyhint', 'done')
      .class('field-input min-h-11 min-w-0 flex-1 text-base'),
    actionButton(h, {
      type: 'submit',
      disabled: config.busy || config.value.trim() === '',
      loading: config.busy,
      ariaLabel: config.submitLabel,
      class: 'min-h-11 max-sm:size-11 max-sm:p-0',
    }).children(
      plusIcon(h, 'size-5'),
      h.span.class('hidden sm:inline').children('افزودن'),
    ),
  )

export const dueShortcuts = <M>(
  h: Html.H<M>,
  config: {
    choices: ReadonlyArray<{ label: string; value: string }>
    due: string
    onPick: (value: string) => M
    onOpen: M
  },
) => {
  const custom = !config.choices.some(choice => choice.value === config.due)

  return h.div
    .attr('role', 'group')
    .attr('aria-label', 'موعد')
    .class('entry-dates flex flex-wrap items-center gap-1')
    .children(
      config.choices.map(choice =>
        h.button
          .key(choice.value || 'undated')
          .attr('type', 'button')
          .attr('aria-pressed', config.due === choice.value ? 'true' : 'false')
          .on('click', config.onPick(choice.value))
          .children(choice.label),
      ),
      h.button
        .attr('type', 'button')
        .attr('aria-pressed', custom ? 'true' : 'false')
        .attr(
          'aria-label',
          custom
            ? `تغییر تاریخ موعد، ${pickerDisplayValue('date', config.due) ?? config.due}`
            : 'انتخاب تاریخ موعد',
        )
        .on('click', config.onOpen)
        .children(
          calendarIcon(h, 'size-4'),
          custom
            ? (pickerDisplayValue('date', config.due) ?? config.due)
            : h.span.class('hidden sm:inline').children('تاریخ'),
        ),
    )
}
