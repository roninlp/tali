import type { Html } from 'effect/ui/html'

/**
 * The repeated feedback primitives: the dashed empty state and the
 * `role="alert"` inline error. Copy stays at the call site.
 */
const EMPTY_STATE_CLASS =
  'm-0 rounded-2xl border border-dashed border-base-300 px-6 py-10 text-center text-sm leading-7 text-base-content/70'

const INLINE_ALERT_CLASS = 'notice notice-error m-0 text-sm leading-7'

export const EmptyState = <M>(h: Html.H<M>, text: string) =>
  h.p.class(EMPTY_STATE_CLASS).children(text)

/** A `role="alert"` paragraph for a message the screen already holds. */
export const InlineAlert = <M>(
  h: Html.H<M>,
  maybeMessage: string | undefined,
) =>
  maybeMessage === undefined
    ? undefined
    : h.p.attr('role', 'alert').class(INLINE_ALERT_CLASS).children(maybeMessage)
