import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { DirectionProvider, NavigationLinks } from 'effect/ui/kit'

import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { classNames } from '../ui/class-names'
import { chevronLeftIcon, chevronRightIcon } from '../ui/icons'
import {
  DESKTOP_SECTIONS,
  MOBILE_PRIMARY_SECTIONS,
  NAV_ITEMS,
  type AppSection,
} from './nav'

/**
 * The app chrome, rebuilt on `effect/ui/kit`'s `NavigationLinks`.
 *
 * Both landmarks keep the Foldkit app's markup: the desktop sidebar with its
 * icon-rail collapse, and the phone tab bar with four primary destinations
 * plus the caller's "more" popover. `NavigationLinks` writes the
 * `aria-current="page"` marker; the classes stay here.
 */

const brand = <M>(h: Html.H<M>, isCollapsed: boolean) =>
  h.a
    .attr('href', AppRoute.Today.href())
    .attr('aria-label', 'تالی — امروز')
    .class(
      classNames(
        'flex min-w-0 shrink-0 items-center gap-2 rounded-xl px-1 py-1',
        isCollapsed ? 'justify-center' : undefined,
      ),
    )
    .children(
      h.span
        .class(
          'grid size-[min(2rem,40px)] flex-none place-items-center rounded-xl bg-primary text-sm font-black text-primary-content',
        )
        .children('ت'),
      isCollapsed
        ? undefined
        : h.span
            .class('hidden truncate text-xl font-bold tracking-tight sm:inline')
            .children('تالی'),
    )

const desktopNav = <M>(
  h: Html.H<M>,
  activeSection: AppSection | undefined,
  isCollapsed: boolean,
) =>
  NavigationLinks(h, {
    key: 'desktop-nav',
    props: { orientation: 'vertical' },
    view: navigation =>
      navigation
        .root(
          h.nav
            .attr('aria-label', 'بخش‌های تالی')
            .class(
              classNames(
                'min-h-0 flex-1 overflow-y-auto py-3',
                isCollapsed ? 'px-2' : 'px-2.5',
              ),
            ),
        )
        .children(
          navigation.list(h.ul.class('grid gap-1')).children(
            DESKTOP_SECTIONS.map(section => {
              const item = NAV_ITEMS[section]
              const active = activeSection === section

              return navigation
                .item(
                  h.li
                    .key(section)
                    .class(
                      section === 'Lists' || section === 'Settings'
                        ? 'mt-3 border-t border-base-300/70 pt-4'
                        : '',
                    ),
                )
                .children(
                  navigation
                    .link({
                      element: h.a
                        .attr('href', item.href)
                        .attr(
                          'aria-label',
                          isCollapsed ? item.label : undefined,
                        )
                        .attr('title', isCollapsed ? item.label : undefined)
                        .class(
                          classNames(
                            'flex min-h-10 items-center rounded-lg text-sm font-medium transition-colors',
                            isCollapsed
                              ? 'justify-center px-0'
                              : 'gap-2.5 px-3',
                            active
                              ? 'bg-primary/10 font-bold text-primary'
                              : 'text-base-content/70 hover:bg-base-content/[0.04] hover:text-base-content',
                          ),
                        ),
                      active,
                    })
                    .children(
                      item.icon(h, 'size-[1.15rem] flex-none'),
                      isCollapsed ? undefined : item.label,
                    ),
                )
            }),
          ),
        ),
  })

const sidebar = <M, RA, RC, RM, RF>(
  h: Html.H<M>,
  config: ShellConfig<M, RA, RC, RM, RF>,
) =>
  h.aside
    .attr('id', 'app-sidebar')
    .attr('aria-label', 'نوار کنار تالی')
    .class(
      classNames(
        'hidden shrink-0 flex-col border-e border-base-300/70 bg-base-100 transition-[width] duration-200 lg:sticky lg:top-0 lg:flex lg:h-dvh',
        config.isSidebarCollapsed ? 'lg:w-[4.5rem]' : 'lg:w-[14rem]',
      ),
    )
    .children(
      h.div
        .class(
          classNames(
            'flex flex-none items-center border-b border-base-300/60 px-3',
            config.isSidebarCollapsed
              ? 'min-h-16 flex-col justify-center gap-1.5 py-2'
              : 'h-16 justify-between gap-2',
          ),
        )
        .children(
          brand(h, config.isSidebarCollapsed),
          actionButton(h, {
            onClick: config.onToggleSidebar,
            variant: 'ghost',
            size: 'sm',
            square: true,
            ariaLabel: config.isSidebarCollapsed
              ? 'باز کردن نوار کنار'
              : 'بستن نوار کنار',
          })
            .attr('aria-expanded', config.isSidebarCollapsed ? 'false' : 'true')
            .attr('aria-controls', 'app-sidebar')
            .children(
              config.isSidebarCollapsed
                ? chevronLeftIcon(h, 'size-4')
                : chevronRightIcon(h, 'size-4'),
            ),
        ),
      desktopNav(h, config.activeSection, config.isSidebarCollapsed),
    )

const mobileTabBar = <M, RA, RC, RM, RF>(
  h: Html.H<M>,
  config: ShellConfig<M, RA, RC, RM, RF>,
) =>
  NavigationLinks(h, {
    key: 'mobile-nav',
    props: { orientation: 'horizontal' },
    view: navigation =>
      navigation
        .root(
          h.nav
            .attr('aria-label', 'نوار پایین تالی')
            .class(
              'fixed inset-x-0 bottom-0 z-40 border-t border-base-300/70 bg-base-100/95 pb-[env(safe-area-inset-bottom)] ps-[env(safe-area-inset-left)] pe-[env(safe-area-inset-right)] backdrop-blur-xl lg:hidden',
            ),
        )
        .children(
          navigation
            .list(
              h.ul.class('mx-auto grid max-w-lg grid-cols-5 [&>li]:min-w-0'),
            )
            .children(
              MOBILE_PRIMARY_SECTIONS.map(section => {
                const item = NAV_ITEMS[section]
                const active = config.activeSection === section

                return navigation
                  .item(
                    h.li
                      .key(section)
                      .class(
                        section === 'Lists' || section === 'Settings'
                          ? 'mt-3 border-t border-base-300/70 pt-4'
                          : '',
                      ),
                  )
                  .children(
                    navigation
                      .link({
                        element: h.a
                          .attr('href', item.href)
                          .class(
                            classNames(
                              'flex min-h-[3.25rem] min-w-0 flex-col text-center wrap-anywhere leading-snug items-center justify-center gap-0.5 py-2.5 text-[0.68rem] font-medium',
                              active ? 'text-primary' : 'text-base-content/70',
                            ),
                          ),
                        active,
                      })
                      .children(
                        h.span
                          .class(
                            classNames(
                              'flex h-7 w-12 max-w-full items-center justify-center rounded-full transition-colors',
                              active ? 'bg-primary/10 text-primary' : undefined,
                            ),
                          )
                          .children(item.icon(h, 'size-5')),
                        item.label,
                      ),
                  )
              }),
              h.li.class('w-full').key('more').children(config.moreMenu),
            ),
        ),
  })

export type ShellConfig<Message, RA, RC, RM, RF = never> = Readonly<{
  /** Header actions, rendered at the inline-end of the top bar. */
  actions: View.Content<Message, RA>
  /** The active route's content. */
  content: View.Content<Message, RC>
  /** The floating layer (the Today create button and its dialog). */
  floating?: View.Content<Message, RF>
  /** Whether the wide-screen sidebar is collapsed to its icon rail. */
  isSidebarCollapsed: boolean
  /** The section the navigation highlights, if the route belongs to one. */
  activeSection: AppSection | undefined
  /** The phone tab bar's "more" popover, drawn in the fifth slot. */
  moreMenu: View.Content<Message, RM>
  /** Toggles the wide-screen sidebar between its full and icon widths. */
  onToggleSidebar: Message
}>

export const Shell = <M, RA, RC, RM, RF = never>(
  h: Html.H<M>,
  config: ShellConfig<M, RA, RC, RM, RF>,
) =>
  DirectionProvider(h, {
    props: { direction: 'rtl' },
    view: () =>
      h.div
        .class('min-h-dvh bg-base-200 lg:flex')
        .children(
          h.a
            .attr('href', '#app-main')
            .class(
              'sr-only focus:not-sr-only focus:fixed focus:start-2 focus:top-2 focus:z-[60] focus:rounded-lg focus:bg-base-100 focus:px-3 focus:py-2 focus:text-sm',
            )
            .children('پرش به محتوا'),
          sidebar(h, config),
          h.div
            .class(
              'grid min-h-dvh min-w-0 grid-cols-1 grid-rows-[auto_1fr] lg:min-h-dvh lg:flex-1',
            )
            .children(
              h.header
                .class(
                  'sticky inset-x-0 top-0 z-40 border-b border-base-300/70 bg-base-100/80 backdrop-blur-xl',
                )
                .children(
                  h.div
                    .class(
                      'mx-auto flex min-h-14 w-full min-w-0 max-w-7xl items-center gap-1 px-[clamp(6px,3vw,12px)] sm:min-h-16 sm:px-8',
                    )
                    .children(
                      h.div.class('lg:hidden').children(brand(h, false)),
                      config.activeSection === undefined
                        ? undefined
                        : h.span
                            .class(
                              'hidden items-center gap-2 text-sm font-semibold text-base-content/75 lg:flex',
                            )
                            .children(
                              NAV_ITEMS[config.activeSection].icon(
                                h,
                                'size-4 text-primary',
                              ),
                              NAV_ITEMS[config.activeSection].label,
                            ),
                      h.div
                        .class('ms-auto flex min-w-0 items-center gap-1')
                        .children(config.actions),
                    ),
                ),
              h.main
                .attr('id', 'app-main')
                .attr('tabindex', '-1')
                .children(config.content),
              config.floating === undefined
                ? undefined
                : h.div
                    .class('pointer-events-none fixed inset-0 z-50')
                    .children(config.floating),
              mobileTabBar(h, config),
            ),
        ),
  })

/** The full-page layout for screens with no section navigation. */
export const Standalone = <M, RA, RC>(
  h: Html.H<M>,
  config: Readonly<{
    actions: View.Content<M, RA>
    children: View.Content<M, RC>
  }>,
) =>
  DirectionProvider(h, {
    props: { direction: 'rtl' },
    view: () =>
      h.main
        .class(
          'relative grid min-h-dvh place-items-center bg-base-200 px-4 py-14',
        )
        .children(
          h.div.class('absolute end-4 top-4 z-10').children(config.actions),
          config.children,
        ),
  })
