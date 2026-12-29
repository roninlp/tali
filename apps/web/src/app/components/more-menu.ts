import type { Html } from 'effect/ui/html'
import { NavigationMenu } from 'effect/ui/kit'

import { classNames } from '../ui/class-names'
import { moreIcon } from '../ui/icons'
import { MORE_SECTIONS, NAV_ITEMS, type AppSection } from './nav'

/**
 * The phone tab bar's "more" panel, on `effect/ui/kit`'s `NavigationMenu`.
 *
 * The kit owns the disclosure trigger's `aria-expanded`/`aria-controls`, the
 * panel's place in the top layer, the arrow keys and — with `closeOnClick` —
 * closing the panel once a section is picked. The App root owns whether the
 * panel is open and stores what the kit's events ask for.
 */
export const MoreMenu = <M>(
  h: Html.H<M>,
  options: {
    readonly open: boolean
    readonly activeSection: AppSection | undefined
    readonly onOpen: M
    readonly onClose: M
  },
) =>
  NavigationMenu(h, {
    key: 'more-menu',
    props: {
      value: options.open ? 'more' : null,
      side: 'top',
      align: 'end',
      sideOffset: 8,
    },
    onEmit: {
      RequestedOpen: () => options.onOpen,
      RequestedClose: () => options.onClose,
      Settled: () => undefined,
    },
    view: navigation => {
      const link = (section: AppSection) => {
        const item = NAV_ITEMS[section]
        const active = options.activeSection === section

        return navigation
          .link({
            element: h.a
              .attr('href', item.href)
              .class(
                classNames(
                  'flex items-center gap-2 rounded-lg px-3 py-2 text-sm',
                  active
                    ? 'bg-primary/10 text-primary'
                    : 'text-base-content/80 hover:bg-base-content/5',
                ),
              ),
            active,
            closeOnClick: true,
          })
          .children(item.icon(h, 'size-4'), item.label)
      }

      const isActive =
        options.activeSection !== undefined &&
        MORE_SECTIONS.includes(options.activeSection)

      return navigation
        .root(h.nav.attr('aria-label', 'بخش‌های بیشتر').class('relative w-full'))
        .children(
          navigation.list(h.ul.class('grid min-w-0 grid-cols-1')).children(
            navigation.item(h.li.class('min-w-0')).children(
              navigation
                .trigger({
                  element: h.button
                    .attr('type', 'button')
                    .class(
                      classNames(
                        'flex min-h-[3.25rem] w-full min-w-0 cursor-pointer flex-col wrap-anywhere items-center justify-center gap-0.5 py-2.5 text-[0.68rem] font-medium',
                        isActive ? 'text-primary' : 'text-base-content/70',
                      ),
                    ),
                  value: 'more',
                })
                .children(
                  h.span
                    .class(
                      classNames(
                        'flex h-7 w-12 max-w-full items-center justify-center rounded-full transition-colors',
                        isActive ? 'bg-primary/10 text-primary' : undefined,
                      ),
                    )
                    .children(moreIcon(h, 'size-5')),
                  'بیشتر',
                ),
            ),
          ),
          navigation.portal(h.div)?.children(
            navigation.positioner(h.div).children(
              navigation
                .popup(h.div)
                .class('float-card z-[55] w-52 max-w-[90vw] p-1.5')
                .children(
                  navigation
                    .viewport(h.div.class('grid gap-0.5'))
                    .children(MORE_SECTIONS.map(link)),
                ),
            ),
          ),
        )
    },
  })
