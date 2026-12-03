import type { Html } from 'effect/ui/html'
import { Button, type ButtonElement } from 'effect/ui/kit'

import { classNames } from './class-names'

/**
 * The shared button primitive on `effect/ui/kit`'s `Button`.
 *
 * The kit owns the disabled, focusable-when-disabled and form-action rules;
 * this wrapper owns the house variants, sizes and the loading spinner. Colours
 * come from the owned `.btn` rules in `styles.css`.
 */

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'accent'
  | 'neutral'
  | 'ghost'
  | 'outline'
  | 'soft'
  | 'error'
  | 'success'

export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg'

const VARIANT_CLASS: Readonly<Record<ButtonVariant, string>> = {
  primary: 'btn-primary',
  secondary: 'btn-secondary',
  accent: 'btn-accent',
  neutral: 'btn-neutral',
  ghost: 'btn-ghost',
  outline: 'btn-outline',
  soft: 'btn-soft',
  error: 'btn-error',
  success: 'btn-success',
}

const SIZE_CLASS: Readonly<Record<ButtonSize, string>> = {
  xs: 'btn-xs',
  sm: 'btn-sm',
  md: '',
  lg: 'btn-lg',
}

export type ButtonConfig<Message> = Readonly<{
  onClick?: Message
  variant?: ButtonVariant
  size?: ButtonSize
  /** Square icon-only button; pair it with `ariaLabel`. */
  square?: boolean
  /** Round icon-only button; pair it with `ariaLabel`. */
  circle?: boolean
  /** Shows a spinner and keeps the button inert while the action runs. */
  loading?: boolean
  disabled?: boolean
  type?: 'button' | 'submit' | 'reset'
  ariaLabel?: string
  title?: string
  id?: string
  class?: string
  /**
   * A button builder from another kit part, such as `toolbar.button` or
   * `menu.trigger`, so this wrapper can stack under it.
   */
  element?: ButtonElement<Message>
}>

export const actionButton = <Message>(
  h: Html.H<Message>,
  config: ButtonConfig<Message> = {},
) => {
  const isInactive = config.disabled === true || config.loading === true

  let button = Button(h, {
    element: config.element,
    onPress: isInactive ? undefined : config.onClick,
    props: {
      disabled: isInactive,
      focusableWhenDisabled: config.loading === true,
      type: config.type ?? 'button',
    },
  }).class(
    classNames(
      'btn',
      VARIANT_CLASS[config.variant ?? 'primary'],
      SIZE_CLASS[config.size ?? 'md'],
      config.square === true ? 'btn-square' : undefined,
      config.circle === true ? 'btn-circle' : undefined,
      config.class,
    ),
  )

  if (config.loading === true) {
    button = button.attr('aria-busy', 'true')
  }

  if (config.id !== undefined) {
    button = button.attr('id', config.id)
  }

  if (config.ariaLabel !== undefined) {
    button = button.attr('aria-label', config.ariaLabel)
  }

  if (config.title !== undefined) {
    button = button.attr('title', config.title)
  }

  return config.loading === true
    ? button.children(
        h.span.attr('aria-hidden', 'true').class('spinner spinner-xs'),
        h.span
          .attr('role', 'status')
          .class('sr-only')
          .children('در حال ارسال…'),
      )
    : button
}
