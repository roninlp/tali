import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { ToasterRelay, ToastProvider } from 'effect/ui/kit'

/**
 * The app's toast host, on `effect/ui/kit`'s `ToastProvider`.
 *
 * Pages post with `$.send(ToastProvider, AppToast.show({...}))`; the provider
 * owns the list, the timers and the layering, and this module only draws the
 * house `toast-entry` shell. The viewport sits in the browser's top layer, so
 * it stays above dialogs.
 */

export type ToastTone = 'Success' | 'Warning' | 'Error' | 'Info'

const toneOf = (type: string | undefined): ToastTone =>
  type === 'Success' || type === 'Warning' || type === 'Error' ? type : 'Info'

export const AppToast = {
  show: (options: {
    readonly id: string
    readonly title: string
    readonly description?: string
    readonly tone?: ToastTone
    readonly timeout?: number
  }) => ({
    _tag: 'RequestedAdd' as const,
    toast: {
      id: options.id,
      title: options.title,
      description: options.description,
      type: options.tone ?? 'Info',
      timeout: options.timeout,
    },
  }),

  close: (id: string) => ({ _tag: 'RequestedClose' as const, id }),
}

const TONE_MARK: Readonly<Record<ToastTone, string>> = {
  Success: '✓',
  Warning: '!',
  Error: '✕',
  Info: '۱',
}

export const Toasts = <M, R>(
  h: Html.H<M>,
  options: { readonly children: View.Content<M, R> },
) =>
  ToastProvider(h, {
    props: { limit: 3 },
    view: toastProvider =>
      h.div.children(
        ToasterRelay(h, {}),
        options.children,
        toastProvider
          .viewport(
            h.div
              .class('fixed bottom-4 end-4 z-[70] grid gap-2')
              .attr('aria-live', 'polite'),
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
