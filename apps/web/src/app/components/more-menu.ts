import type { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { classNames } from '../ui/class-names'
import { listsIcon } from '../ui/icons'
import { MORE_SECTIONS, NAV_ITEMS, type AppSection } from './nav'

/**
 * The phone tab bar's "more" popover, on `effect/ui/kit`'s `Popover`.
 * The open state lives in the App root; the popover is placed in the top
 * layer above the tab bar and the floating create button.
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
  Popover(h, {
    key: 'more-menu',
    props: { open: options.open, side: 'top', align: 'end', sideOffset: 8 },
    onEmit: {
      RequestedOpen: () => options.onOpen,
      RequestedClose: () => options.onClose,
      Settled: () => undefined,
    },
    view: popover =>
      h.div.class('relative w-full').children(
        popover
          .trigger({
            element: h.button
              .attr('type', 'button')
              .attr('aria-label', 'بخش‌های بیشتر')
              .class(
                'flex w-full cursor-pointer flex-col items-center gap-0.5 py-2 text-[0.68rem] font-medium text-base-content/70',
              ),
          })
          .children(
            h.span
              .class('grid size-8 place-items-center rounded-xl')
              .children(listsIcon(h, 'size-5')),
            'بیشتر',
          ),
        popover.portal(h.div)?.children(
          popover.positioner(h.div).children(
            popover
              .popup(h.div)
              .class('float-card z-[55] w-44 p-1.5')
              .children(
                popover.title(h.h2).class('sr-only').children('بخش‌های بیشتر'),
                h.nav.attr('aria-label', 'بخش‌های بیشتر').children(
                  MORE_SECTIONS.map(section => {
                    const item = NAV_ITEMS[section]
                    const active = options.activeSection === section

                    return h.a
                      .key(section)
                      .attr('href', item.href)
                      .attr('aria-current', active ? 'page' : undefined)
                      .class(
                        classNames(
                          'flex items-center gap-2 rounded-lg px-3 py-2 text-sm',
                          active
                            ? 'bg-primary/10 text-primary'
                            : 'text-base-content/80 hover:bg-base-content/5',
                        ),
                      )
                      .children(item.icon(h, 'size-4'), item.label)
                  }),
                ),
              ),
          ),
        ),
      ),
  })
