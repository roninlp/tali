import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { ToasterRelay, ToastProvider } from 'effect/ui/kit'

/**
 * The app's toast host, on `effect/ui/kit`'s `ToastProvider`.
 *
 * Pages post with `$.send(ToastProvider, { _tag: 'RequestedAdd', toast })`;
 * the provider owns the list, the timers and the layering, and this module
 * only draws the house `toast-entry` shell. The viewport sits in the browser's
 * top layer, so it stays above dialogs.
 */

export type ToastTone = 'Success' | 'Warning' | 'Error' | 'Info'

const toneOf = (type: string | undefined): ToastTone =>
  type === 'Success' || type === 'Warning' || type === 'Error' ? type : 'Info'

const TONE_MARK: Readonly<Record<ToastTone, string>> = {
  Success: '✓',
  Warning: '!',
  Error: '✕',
  Info: '•',
}

export const Toasts = <M, R>(
  h: Html.H<M>,
  options: { readonly children: View.Content<M, R> },
) =>
  ToastProvider(h, {
    props: { limit: 3, swipeDirections: ['left', 'right'] },
    view: toastProvider =>
      h.div.children(
        ToasterRelay(h, {}),
        options.children,
        toastProvider
          .viewport(
            h.div
              // The viewport is a top-layer popover: reset the UA box and
              // place the stack at the inline-end of the block-end edge.
              .style({
                insetBlockStart: 'auto',
                insetInlineStart: 'auto',
                insetBlockEnd: '1rem',
                insetInlineEnd: '1rem',
                margin: '0',
                border: '0',
                padding: '0',
                background: 'none',
                overflow: 'visible',
                width: 'auto',
                height: 'auto',
              })
              .class('grid gap-2'),
          )
          .children(
            toastProvider.toasts.map(toast =>
              toastProvider
                .root({ element: h.div.class('toast-entry'), toast })
                .attr('data-variant', toast.type ?? 'Info')
                .children(
                  h.div
                    .class('flex items-start gap-2')
                    .children(
                      h.span
                        .attr('aria-hidden', 'true')
                        .class('text-sm leading-7')
                        .children(TONE_MARK[toneOf(toast.type)]),
                      h.div
                        .class('grid min-w-0 flex-1 gap-0.5')
                        .children(
                          toast.title === undefined
                            ? undefined
                            : toastProvider
                                .title({ element: h.strong, toast })
                                .class('text-sm')
                                .children(toast.title),
                          toast.description === undefined
                            ? undefined
                            : toastProvider
                                .description({ element: h.p, toast })
                                .class(
                                  'm-0 text-sm leading-7 text-base-content/70',
                                )
                                .children(toast.description),
                        ),
                    ),
                  toastProvider
                    .close({ element: h.button.attr('type', 'button'), toast })
                    .class('toast-dismiss')
                    .attr('aria-label', 'بستن')
                    .children('×'),
                ),
            ),
          ),
      ),
  })
