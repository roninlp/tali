import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { AlertDialog } from 'effect/ui/kit'

import { actionButton } from './button'

/**
 * The shared confirmation dialog on the kit's `AlertDialog`.
 *
 * The consumer owns `open` and the copy, opens it by setting the prop, and
 * handles the two events. `AlertDialog` owns the modal, focus trap, Escape
 * and the alertdialog role, so a press on the backdrop never confirms or
 * cancels by itself.
 */

export const ConfirmMessage = UiSchema.TaggedEnum({
  ClickedConfirm: {},
  RequestedCloseConfirm: {},
})

export type ConfirmMessage = typeof ConfirmMessage.Type

export const ConfirmEvents = UiSchema.TaggedEnum({
  Confirmed: {},
  Cancelled: {},
})

export type ConfirmEvents = typeof ConfirmEvents.Type

export const ConfirmDialogProps = Schema.Struct({
  open: Schema.Boolean,
  title: Schema.String,
  body: Schema.String,
  confirmLabel: Schema.String,
  cancelLabel: Schema.String,
  /** Paints the accept button with the error tones. */
  danger: Schema.optional(Schema.Boolean),
})

export type ConfirmDialogProps = typeof ConfirmDialogProps.Type

const ConfirmDialogDef = Html.component({
  name: 'ConfirmDialog',
  props: ConfirmDialogProps,
  model: Schema.Struct({}),
  message: ConfirmMessage,
  events: ConfirmEvents,
  restore: false,
})

export const ConfirmDialog = ConfirmDialogDef.make({
  init: () => ({}),

  update: {
    ClickedConfirm: $ => $.emit(ConfirmEvents.Confirmed()),
    RequestedCloseConfirm: $ => $.emit(ConfirmEvents.Cancelled()),
  },

  view: h =>
    AlertDialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => ConfirmMessage.RequestedCloseConfirm(),
        Settled: () => undefined,
      },
      view: dialog =>
        h.div.class('contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('app-dialog-backdrop')),
            dialog
              .viewport(
                h.div.class('fixed inset-0 grid place-items-center p-4'),
              )
              .children(
                dialog
                  .popup(h.div.class('float-card app-confirm app-dialog-popup'))
                  .children(
                    dialog
                      .title(h.h2.class('app-confirm-title'))
                      .children(h.props.title),
                    dialog
                      .description(h.p.class('app-confirm-body'))
                      .children(h.props.body),
                    h.div.class('app-confirm-actions').children(
                      dialog
                        .initialFocus(
                          dialog.close(
                            actionButton(h, { variant: 'outline', size: 'sm' }),
                          ),
                        )
                        .children(h.props.cancelLabel),
                      actionButton(h, {
                        variant: h.props.danger === true ? 'error' : 'primary',
                        size: 'sm',
                        onClick: ConfirmMessage.ClickedConfirm(),
                      }).children(h.props.confirmLabel),
                    ),
                  ),
              ),
          ),
        ),
    }),
})
