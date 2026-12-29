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

const brand = <M>(h: Html.H<M>, isCollapsed: boolean) =>
  h.a
    .attr('href', AppRoute.Today.href())
    .attr('aria-label', 'تالی — امروز')
    .class(
      'inline-flex min-w-0 items-center gap-2.5 rounded-xl text-2xl font-black',
    )
    .children(
      h.span
        .attr('aria-hidden', 'true')
        .class('brand-mark size-[min(2.25rem,40px)] lg:size-10'),
      isCollapsed
        ? undefined
        : h.span.class('max-[340px]:hidden').children('تالی'),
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
                'min-h-0 flex-1 overflow-y-auto py-4',
                isCollapsed ? 'px-2' : 'px-4',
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
                      section === 'Lists' || section === 'Capture'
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
                            'flex min-h-11 items-center rounded-xl text-[0.95rem] font-medium transition-colors',
                            isCollapsed
                              ? 'justify-center px-0'
                              : 'gap-3 px-3.5',
                            active
                              ? 'bg-primary/10 font-bold text-primary'
                              : 'text-base-content/80 hover:bg-base-content/[0.04] hover:text-base-content',
                          ),
                        ),
                      active,
                    })
                    .children(
                      item.icon(h, 'size-5 flex-none'),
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
    .class('hidden min-h-0 flex-1 flex-col lg:flex')
    .children(
      h.div
        .class(
          classNames(
            'flex flex-none items-center px-4',
            config.isSidebarCollapsed
              ? 'min-h-16 flex-col justify-center gap-1.5 py-2'
              : 'h-20 justify-between gap-2 ps-7',
          ),
        )
        .children(
          brand(h, config.isSidebarCollapsed),
          actionButton(h, {
            onClick: config.onToggleSidebar,
            variant: 'ghost',
            size: 'md',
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
              'phone-tabs fixed inset-x-0 bottom-0 z-40 border-t border-base-300 bg-base-100/95 pb-[env(safe-area-inset-bottom)] ps-[env(safe-area-inset-right)] pe-[env(safe-area-inset-left)] backdrop-blur-xl lg:hidden',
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

                return navigation.item(h.li.key(section)).children(
                  navigation
                    .link({
                      element: h.a
                        .attr('href', item.href)
                        .class(
                          classNames(
                            'flex min-h-16 min-w-0 flex-col text-center wrap-anywhere leading-snug items-center justify-center gap-0.5 py-2.5 text-xs font-medium',
                            active
                              ? 'font-bold text-primary'
                              : 'text-base-content/75',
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
                        .children(item.icon(h, 'size-[1.35rem]')),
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
          h.div
            .class(
              classNames(
                'contents lg:sticky lg:top-0 lg:flex lg:h-dvh lg:shrink-0 lg:flex-col lg:border-e lg:border-base-300 lg:bg-base-100 lg:transition-[width]',
                config.isSidebarCollapsed ? 'lg:w-20' : 'lg:w-60',
              ),
            )
            .children(
              sidebar(h, config),
              h.header
                .class(
                  'shell-actions sticky top-0 z-40 flex min-h-14 items-center justify-between gap-1 border-b border-base-300 bg-base-100/95 px-3 backdrop-blur-xl lg:static lg:justify-center lg:border-t lg:border-b-0 lg:px-2 lg:py-4',
                )
                .children(
                  h.div.class('lg:hidden').children(brand(h, false)),
                  h.div
                    .class(
                      classNames(
                        'min-w-0',
                        config.isSidebarCollapsed
                          ? 'lg:[&>div]:flex-col lg:[&>div]:text-center'
                          : 'lg:w-full lg:[&>div]:justify-around',
                      ),
                    )
                    .children(config.actions),
                ),
            ),
          h.div
            .class('min-w-0 lg:flex-1')
            .children(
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
          'welcome-screen relative grid min-h-dvh place-items-center bg-base-200 px-4 py-16',
        )
        .children(
          h.div.class('absolute end-4 top-4 z-10').children(config.actions),
          config.children,
        ),
  })
