import type { Html } from 'effect/ui/html'
import { Field, Input } from 'effect/ui/kit'

import { classNames } from './class-names'
import { InlineAlert } from './feedback'
import { eyeIcon, eyeOffIcon } from './icons'

/**
 * Form primitives on `effect/ui/kit`'s `Field` and `Input`.
 *
 * `Field` owns the label/description/error ids, the touched and focused state
 * and the `aria-invalid` wiring; this module owns the house layout and the
 * owned `field-input` classes. Every control is a `Field` child, so a screen
 * never renders a bare `<input>`.
 */

const LABEL_CLASS = 'text-sm font-medium text-base-content/70'
const HINT_CLASS = 'text-xs leading-6 text-base-content/70'
const ERROR_CLASS = 'text-xs leading-6 text-error'
const CONTROL_CLASS = 'field-input min-h-[2.75rem] text-base'

export type TextFieldConfig<Message> = Readonly<{
  /** Names the field among its siblings; a list row uses its own id. */
  key: string
  id?: string
  label: string
  value: string
  onUpdate: (value: string) => Message
  hint?: string
  error?: string
  type?: 'text' | 'email' | 'password' | 'search' | 'tel' | 'url'
  name?: string
  autoComplete?: string
  dir?: 'ltr' | 'rtl' | 'auto'
  placeholder?: string
  /** Id of a `<datalist>` with suggestions for this input. */
  listId?: string
  disabled?: boolean
  required?: boolean
  invalid?: boolean
  class?: string
}>

export const textField = <Message>(
  h: Html.H<Message>,
  config: TextFieldConfig<Message>,
) =>
  Field(h, {
    key: config.key,
    props: {
      id: config.id,
      disabled: config.disabled,
      invalid: config.error === undefined ? undefined : config.invalid,
      described: config.hint !== undefined,
      filled: config.value !== '',
    },
    view: field =>
      field
        .root(h.div.class(classNames('grid gap-1.5', config.class)))
        .children(
          field.label(h.label).class(LABEL_CLASS).children(config.label),
          Input(h, {
            element: field.control(h.input),
            props: { value: config.value, disabled: config.disabled },
            onUpdate: ({ value }) => config.onUpdate(value),
          })
            .class(CONTROL_CLASS)
            .attr('type', config.type ?? 'text')
            .attr('name', config.name)
            .attr('autocomplete', config.autoComplete)
            .attr('dir', config.dir)
            .attr('placeholder', config.placeholder)
            .attr('list', config.listId)
            .attr('required', config.required === true ? '' : undefined),
          config.hint === undefined
            ? undefined
            : field.description(h.span.class(HINT_CLASS)).children(config.hint),
          config.error === undefined
            ? undefined
            : field.error(h.span.class(ERROR_CLASS))?.children(config.error),
        ),
  })

export type TextAreaFieldConfig<Message> = Readonly<{
  key: string
  id?: string
  label: string
  value: string
  onUpdate: (value: string) => Message
  hint?: string
  error?: string
  name?: string
  rows?: number
  placeholder?: string
  disabled?: boolean
  invalid?: boolean
  spellcheck?: boolean
  class?: string
}>

export const textAreaField = <Message>(
  h: Html.H<Message>,
  config: TextAreaFieldConfig<Message>,
) =>
  Field(h, {
    key: config.key,
    props: {
      id: config.id,
      disabled: config.disabled,
      invalid: config.error === undefined ? undefined : config.invalid,
      described: config.hint !== undefined,
      filled: config.value !== '',
    },
    view: field =>
      field
        .root(h.div.class(classNames('grid gap-1.5', config.class)))
        .children(
          field.label(h.label).class(LABEL_CLASS).children(config.label),
          field
            .control(h.textarea)
            .class(CONTROL_CLASS)
            .value(config.value)
            .attr('name', config.name)
            .attr('rows', String(config.rows ?? 4))
            .attr('placeholder', config.placeholder)
            .attr(
              'spellcheck',
              config.spellcheck === false ? 'false' : undefined,
            )
            .attr('dir', 'rtl') // Persian prose stays right-to-left.
            .on('input', ({ value }: { readonly value: string }) =>
              config.onUpdate(value),
            ),
          config.hint === undefined
            ? undefined
            : field.description(h.span.class(HINT_CLASS)).children(config.hint),
          config.error === undefined
            ? undefined
            : field.error(h.span.class(ERROR_CLASS))?.children(config.error),
        ),
  })

/** A `role="alert"` banner for a message the screen already holds. */
export const formError = InlineAlert

export type PasswordFieldConfig<Message> = Readonly<{
  key: string
  id?: string
  label: string
  value: string
  onUpdate: (value: string) => Message
  isVisible: boolean
  onToggleVisibility: () => Message
  hint?: string
  error?: string
  name?: string
  autoComplete?: string
  disabled?: boolean
  invalid?: boolean
}>

/**
 * A password field with an inline reveal toggle, matching the shared auth
 * screens' show/hide affordance. The input itself stays LTR like the other
 * credential fields; the eye button sits at its inline end.
 */
export const passwordField = <Message>(
  h: Html.H<Message>,
  config: PasswordFieldConfig<Message>,
) =>
  Field(h, {
    key: config.key,
    props: {
      id: config.id,
      disabled: config.disabled,
      invalid: config.error === undefined ? undefined : config.invalid,
      described: config.hint !== undefined,
      filled: config.value !== '',
    },
    view: field =>
      field.root(h.div.class('grid gap-1.5')).children(
        field.label(h.label).class(LABEL_CLASS).children(config.label),
        h.div
          .class('relative')
          .attr('dir', 'ltr')
          .children(
            Input(h, {
              element: field.control(h.input),
              props: { value: config.value, disabled: config.disabled },
              onUpdate: ({ value }) => config.onUpdate(value),
            })
              .class(`${CONTROL_CLASS} pe-11`)
              .attr('type', config.isVisible ? 'text' : 'password')
              .attr('name', config.name)
              .attr('autocomplete', config.autoComplete)
              .attr('required', undefined),
            h.button
              .attr('type', 'button')
              .attr(
                'aria-label',
                config.isVisible ? 'پنهان کردن رمز' : 'نمایش رمز',
              )
              .attr('aria-pressed', config.isVisible ? 'true' : 'false')
              .class(
                'absolute inset-y-0 end-0 flex w-10 cursor-pointer items-center justify-center rounded-e-xl text-base-content/70 transition-colors hover:text-base-content focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-primary/25',
              )
              .on('click', config.onToggleVisibility())
              .children(
                config.isVisible
                  ? eyeOffIcon(h, 'size-4')
                  : eyeIcon(h, 'size-4'),
              ),
          ),
        config.hint === undefined
          ? undefined
          : field.description(h.span.class(HINT_CLASS)).children(config.hint),
        config.error === undefined
          ? undefined
          : field.error(h.span.class(ERROR_CLASS))?.children(config.error),
      ),
  })
