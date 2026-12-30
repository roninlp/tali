import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

/** Shared sign-in and onboarding layout. */
export const AuthCard = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly title: string
    readonly subtitle: string
    readonly error?: string | undefined
    readonly children: C
  },
) =>
  h.div
    .class('auth-layout')
    .children(
      h.div
        .class('auth-garden')
        .children(
          h.p
            .class('m-0 text-center text-xl font-bold')
            .children('کارها و روزهای خانه، یک‌جا و ساده.'),
        ),
      h.section
        .class('auth-form')
        .children(
          h.div
            .class('flex items-center gap-2 text-2xl font-black')
            .children(
              h.span.attr('aria-hidden', 'true').class('brand-mark size-10'),
              'تالی',
            ),
          h.div
            .class('grid gap-6')
            .children(
              h.header
                .class('grid gap-1.5')
                .children(
                  h.h1
                    .class('m-0 text-3xl font-extrabold')
                    .children(options.title),
                  options.error === undefined
                    ? h.p
                        .class(
                          'm-0 min-h-14 text-sm leading-7 text-base-content/70',
                        )
                        .children(options.subtitle)
                    : h.p
                        .attr('role', 'alert')
                        .class(
                          'm-0 min-h-14 text-sm font-medium leading-7 text-error',
                        )
                        .children(options.error),
                ),
              options.children,
            ),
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
