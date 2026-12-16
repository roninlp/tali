import { Schema } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

/**
 * The repeated feedback primitives: the dashed empty state and the
 * `role="alert"` inline error. Copy stays at the call site.
 *
 * `EmptyState` accepts either a plain line of copy (the original call shape)
 * or a richer `{ title, description, icon, action }` block for the pages that
 * have room for the illustration and a next step, as on the phone-first
 * screens.
 */
const EMPTY_STATE_CLASS =
  'm-0 rounded-2xl border border-dashed border-base-300 px-6 py-10 text-center text-sm leading-7 text-base-content/70'

const INLINE_ALERT_CLASS = 'notice notice-error m-0 text-sm leading-7'

export type EmptyStateContent<M> = Readonly<{
  readonly title: string
  readonly description?: string
  readonly icon?: View.Content<M>
  readonly action?: View.Content<M>
}>

const isString = Schema.is(Schema.String)

export const EmptyState = <M>(
  h: Html.H<M>,
  content: string | EmptyStateContent<M>,
) =>
  isString(content)
    ? h.p.class(EMPTY_STATE_CLASS).children(content)
    : h.div
        .class(
          'grid justify-items-center gap-3 rounded-3xl border border-dashed border-base-300 bg-base-100/60 px-6 py-10 text-center',
        )
        .children(
          content.icon === undefined
            ? undefined
            : h.span
                .attr('aria-hidden', 'true')
                .class(
                  'grid size-11 place-items-center rounded-2xl bg-primary/10 text-primary',
                )
                .children(content.icon),
          h.div
            .class('grid gap-1')
            .children(
              h.p
                .class('m-0 text-[0.92rem] font-semibold text-base-content')
                .children(content.title),
              content.description === undefined
                ? undefined
                : h.p
                    .class(
                      'm-0 max-w-sm text-sm leading-7 text-base-content/70',
                    )
                    .children(content.description),
            ),
          content.action,
        )

/** A `role="alert"` paragraph for a message the screen already holds. */
export const InlineAlert = <M>(
  h: Html.H<M>,
  maybeMessage: string | undefined,
) =>
  maybeMessage === undefined
    ? undefined
    : h.p.attr('role', 'alert').class(INLINE_ALERT_CLASS).children(maybeMessage)
