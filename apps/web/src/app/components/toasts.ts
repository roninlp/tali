import { Option } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { ToasterRelay, ToastProvider } from 'effect/ui/kit'

import { createdToastTarget } from '../ui/created-toast'

/**
 * The app's toast host, on `effect/ui/kit`'s `ToastProvider`.
 *
 * Pages post with `$.send(ToastProvider, { _tag: 'RequestedAdd', toast })`;
 * the provider owns the list, the timers and the layering, and this module
 * only draws the house `toast-entry` shell. The viewport sits in the browser's
 * top layer, so it stays above dialogs.
 *
 * A created-item toast (see `ui/created-toast`) carries an «باز کردن» action;
 * its click is the caller's `onAction`, which the root maps to a navigation.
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
  options: {
    readonly children: View.Content<M, R>
    readonly onAction?: (toastId: string) => M
  },
) =>
  ToastProvider(h, {
    props: { limit: 3, swipeDirections: ['left', 'right'] },
    view: toastProvider =>
      h.div.children(
        ToasterRelay(h, {}),
        options.children,
        toastProvider
          .viewport(
            // The viewport is a top-layer popover; `toast-viewport` resets the
            // UA box and keeps the stack clear of the phone tab bar.
            h.div.class('toast-viewport grid gap-2'),
          )
          .children(
            toastProvider.toasts.map(toast =>
              toastProvider
                .root({ element: h.div.class('toast-entry'), toast })
                .attr('data-variant', toast.type ?? 'Info')
                .children(
                  h.div.class('flex items-start gap-2').children(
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
                    options.onAction === undefined ||
                      Option.isNone(createdToastTarget(toast.id))
                      ? undefined
                      : toastProvider
                          .action({
                            element: h.button.attr('type', 'button'),
                            toast,
                          })
                          .class('toast-undo')
                          .on('click', options.onAction(toast.id))
                          .children('باز کردن'),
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
