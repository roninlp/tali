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
  options.actions === undefined
    ? h.header
        .class('grid gap-1.5')
        .children(
          h.h1
            .class('m-0 text-2xl font-bold tracking-tight sm:text-3xl')
            .children(options.title),
          h.p
            .class('m-0 text-sm leading-7 text-base-content/70')
            .children(options.subtitle),
        )
    : h.header
        .class('flex flex-wrap items-center justify-between gap-3')
        .children(
          h.div
            .class('grid gap-1.5')
            .children(
              h.h1
                .class('m-0 text-2xl font-bold tracking-tight sm:text-3xl')
                .children(options.title),
              h.p
                .class('m-0 text-sm leading-7 text-base-content/70')
                .children(options.subtitle),
            ),
          options.actions,
        )
