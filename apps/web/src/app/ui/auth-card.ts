import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

/**
 * The auth-screen card shared by login, register, and household onboarding.
 * The standalone layout that centres it lives in the App root.
 *
 * The brand mark sits above the card, as on the phone-first reference shell,
 * while the card itself carries the page title and the form.
 */
export const AuthCard = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly title: string
    readonly subtitle: string
    readonly children: C
  },
) =>
  h.div
    .class('grid w-full max-w-sm justify-items-center gap-6')
    .children(
      h.div
        .class('grid justify-items-center gap-2 text-center')
        .children(
          h.span
            .class(
              'grid size-12 place-items-center rounded-2xl bg-primary text-lg font-black text-primary-content shadow-sm',
            )
            .children('ت'),
          h.span
            .class('text-2xl font-semibold tracking-tight')
            .children('تالی'),
          h.p
            .class('m-0 text-sm leading-7 text-base-content/70')
            .children('کارها و روزهای خانه، یک‌جا و ساده.'),
        ),
      h.section
        .class('panel w-full rounded-3xl p-5 shadow-soft sm:p-6')
        .children(
          h.div
            .class('grid gap-4')
            .children(
              h.header
                .class('grid gap-1.5')
                .children(
                  h.h1
                    .class('m-0 text-xl font-semibold tracking-tight')
                    .children(options.title),
                  h.p
                    .class('m-0 text-sm leading-7 text-base-content/70')
                    .children(options.subtitle),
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
