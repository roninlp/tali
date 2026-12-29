import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

/** The shared page chrome: a title block plus the screen's content. */
export const PageHeader = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string
    readonly subtitle: string
    readonly actions?: View.Content<M>
  },
) =>
  h.header
    .class('flex min-w-0 flex-wrap items-center justify-between gap-3')
    .children(
      h.div
        .class('grid min-w-0 gap-1')
        .children(
          h.h1
            .class(
              'm-0 text-[1.7rem] leading-snug font-extrabold wrap-anywhere sm:text-[2.125rem]',
            )
            .children(options.title),
          options.subtitle
            ? h.p
                .class(
                  'm-0 text-sm leading-7 text-base-content/75 sm:text-[0.95rem]',
                )
                .children(options.subtitle)
            : undefined,
        ),
      options.actions,
    )
