import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { sparklesIcon } from './icons'

/**
 * The auth-screen card shared by login, register, and household onboarding.
 * The standalone layout that centres it lives in the App root.
 */
export const AuthCard = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly title: string
    readonly subtitle: string
    readonly children: C
  },
) =>
  h.section
    .class('panel w-full max-w-sm p-6 sm:p-8')
    .children(
      h.div
        .class('grid gap-5')
        .children(
          h.header
            .class('grid gap-2')
            .children(
              h.span
                .class('flex items-center gap-2 text-primary')
                .children(
                  h.span
                    .class(
                      'grid size-9 place-items-center rounded-xl bg-primary text-primary-content shadow-sm',
                    )
                    .children(sparklesIcon(h, 'size-5')),
                  h.span
                    .class('text-sm font-bold tracking-tight')
                    .children('تالی'),
                ),
              h.h1
                .class('text-2xl font-bold tracking-tight')
                .children(options.title),
              h.p
                .class('text-sm leading-7 text-base-content/70')
                .children(options.subtitle),
            ),
          options.children,
        ),
    )

/** The "already have an account?" footer under an auth form. */
export const AuthFooterLink = <M>(
  h: Html.H<M>,
  options: {
    readonly href: string
    readonly text: string
    readonly linkText: string
  },
) =>
  // One link is not a landmark: a single-item `<nav>` adds noise for screen
  // readers, so this stays a paragraph.
  h.p
    .class('m-0 text-center text-sm text-base-content/70')
    .children(
      options.text,
      ' ',
      h.a
        .attr('href', options.href)
        .class('font-medium text-primary underline-offset-4 hover:underline')
        .children(options.linkText),
    )
