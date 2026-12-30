import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { logoutIcon, settingsIcon } from '../ui/icons'
import { menuPlacement } from '../ui/popup'

/**
 * The header account menu, on `effect/ui/kit`'s `Menu`.
 *
 * The menu owns keyboard navigation, typeahead, focus and placement; the App
 * root owns whether it is open and turns `Picked` into navigation or a
 * sign-out Command.
 */
export type AccountItem = 'settings' | 'signout'

const isAccountItem = (value: string): value is AccountItem =>
  value === 'settings' || value === 'signout'

const ITEMS = [
  { value: 'settings', label: 'تنظیمات' },
  { value: 'signout', label: 'خروج' },
]

export const AccountMenu = <M>(
  h: Html.H<M>,
  options: {
    readonly open: boolean
    readonly displayName: string
    readonly isSigningOut: boolean
    readonly onOpen: M
    readonly onClose: M
    readonly onPick: (item: AccountItem) => M
  },
) =>
  Menu(h, {
    key: 'account-menu',
    props: {
      open: options.open,
      items: ITEMS.map(item => ({
        ...item,
        disabled: options.isSigningOut,
      })),
      ...menuPlacement,
    },
    onEmit: {
      RequestedOpen: () => options.onOpen,
      RequestedClose: () => options.onClose,
      Picked: ({ value }) =>
        isAccountItem(value) ? options.onPick(value) : undefined,
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: menu =>
      h.div.children(
        menu
          .trigger({
            element: h.button
              .attr('type', 'button')
              .attr('aria-label', 'حساب کاربری')
              .attr('title', 'حساب کاربری')
              .class(
                'btn btn-ghost btn-circle min-h-11 w-11 data-popup-open:bg-primary/10',
              ),
          })
          .children(
            h.span
              .class(
                'grid size-9 place-items-center rounded-full bg-secondary/15 text-base font-bold text-secondary',
              )
              .children((options.displayName.trim().charAt(0) || '؟') ?? '؟'),
          ),
        menu.positioner(h.div).children(
          menu
            .popup(h.div)
            .class('menu-panel')
            .children(
              menu.group({ element: h.div, group: 'account' }).children(
                menu
                  .groupLabel({ element: h.div, group: 'account' })
                  .class('menu-heading mb-1 border-b border-base-300')
                  .children(
                    h.span
                      .class('block truncate')
                      .children(options.displayName),
                  ),
                menu
                  .item({ element: h.div, value: 'settings' })
                  .class('menu-option')
                  .children(settingsIcon(h, 'size-4'), 'تنظیمات'),
                menu
                  .item({ element: h.div, value: 'signout' })
                  .class('menu-option text-error')
                  .children(
                    logoutIcon(h, 'size-4'),
                    options.isSigningOut ? 'در حال خروج…' : 'خروج',
                  ),
              ),
            ),
        ),
      ),
  })
