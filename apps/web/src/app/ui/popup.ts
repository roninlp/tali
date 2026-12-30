import type { MenuProps, SelectProps } from 'effect/ui/kit'

export const popupPlacement = {
  modal: false,
  align: 'start',
  sideOffset: 6,
  collisionPadding: 12,
} satisfies Partial<SelectProps>

/** Keep the field visible on mouse, keyboard and touch. The kit handles
 * flipping at the viewport edge and dismissal without locking page scroll. */
export const selectPlacement = {
  ...popupPlacement,
  alignItemWithTrigger: false,
} satisfies Partial<SelectProps>

export const menuPlacement = {
  ...popupPlacement,
  align: 'end',
} satisfies Partial<MenuProps>

// Sheets fill the phone edge to edge, including the space below the actions.
// Keep the width cap on larger screens, where the dialog is centred.
export const DIALOG_VIEWPORT_CLASS =
  'fixed inset-0 z-[80] grid items-end justify-items-center sm:items-center sm:p-4'

export const DIALOG_POPUP_CLASS =
  'app-dialog-popup app-dialog-sheet panel grid min-w-0 max-h-[calc(100dvh-1rem)] w-full gap-3 overflow-y-auto overscroll-contain rounded-b-none rounded-t-3xl p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-lift sm:max-w-lg sm:rounded-2xl sm:p-5'
