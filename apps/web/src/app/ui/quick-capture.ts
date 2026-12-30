import { Effect, Equal, Predicate, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, Subscription } from 'effect/ui'
import { Html, HtmlSubscription } from 'effect/ui/html'
import { Dialog } from 'effect/ui/kit'

import {
  initialDrafts,
  prepareCapture,
  type CaptureDrafts,
  type CaptureKind,
} from '../../lib/quick-capture'
import { initialSnapshot, MirrorQuery } from '../data/sync'
import { actionButton } from './button'
import { captureForm, capturePicker } from './capture-form'
import {
  CaptureModel,
  CaptureProps,
  Message,
  StoreCapture,
  UndoCapture,
  CreateDestination,
  ObserveEntry,
  FitCaptureSheet,
  focusCapture,
  lastList,
  listKey,
} from './capture-state'
import { plusIcon, closeIcon } from './icons'
import { DIALOG_VIEWPORT_CLASS } from './popup'

/** Clear one-shot options together with the text. A delayed receipt must
 * never reach back into an already edited draft, including a new category. */
const afterSubmit = (drafts: CaptureDrafts, kind: CaptureKind) => {
  const defaults = initialDrafts()

  if (kind === 'task')
    return {
      ...drafts,
      task: { ...defaults.task, visibility: drafts.task.visibility },
    }

  if (kind === 'budgetTransaction')
    return {
      ...drafts,
      budgetTransaction: {
        ...defaults.budgetTransaction,
        categoryName: drafts.budgetTransaction.categoryName,
      },
    }

  return { ...drafts, [kind]: { ...drafts[kind], text: '' } }
}

export const QuickCaptureNoDeps = Html.component({
  name: 'QuickCapture',
  props: CaptureProps,
  model: CaptureModel,
  message: Message,
  queries: { mirror: { query: MirrorQuery, args: () => ({}) } },
}).make({
  init: $ => ({
    kind: 'task',
    drafts: initialDrafts($.props.initialText),
    details: false,
    select: null,
    picker: null,
    pending: null,
    failed: [],
    receipt: null,
    error: null,
    savingDestination: false,
    undoing: false,
    offscreen: false,
    sheet: false,
    height: 0,
  }),
  update: {
    RequestedEntry: $ =>
      $.model.offscreen
        ? $.evolve({ sheet: true })
        : $.run(focusCapture($.model.kind)),
    DismissedEntry: $ =>
      $.evolve({
        sheet: false,
        details: false,
        select: null,
        picker: null,
      }),
    ChangedVisibility: ($, { offscreen, height }) =>
      $.model.sheet ? $.model : $.evolve({ offscreen, height }),
    ToggledDetails: $ => $.evolve({ details: !$.model.details }),
    PickedKind: ($, { kind }) =>
      $.evolve({
        kind,
        details: false,
        select: null,
        error: null,
      }).run(focusCapture(kind)),
    UpdatedValue: ($, { value }) => {
      const { kind, drafts } = $.model

      return $.evolve({
        drafts: { ...drafts, [kind]: { ...drafts[kind], text: value } },
      })
    },
    UpdatedTask: ($, { draft }) =>
      $.evolve({ drafts: { ...$.model.drafts, task: draft }, select: null }),
    UpdatedList: ($, { draft }) =>
      $.evolve({
        drafts: { ...$.model.drafts, listItem: draft },
        select: null,
      }),
    UpdatedExpense: ($, { draft }) =>
      $.evolve({
        drafts: { ...$.model.drafts, budgetTransaction: draft },
        select: null,
      }),
    RequestedPicker: ($, { picker }) => $.evolve({ picker }),
    RequestedSelect: ($, { select }) => $.evolve({ select }),
    PickedDate: ($, { value }) => {
      const { picker, drafts } = $.model

      if (picker === 'expenseDate')
        return $.evolve({
          picker: null,
          drafts: {
            ...drafts,
            budgetTransaction: {
              ...drafts.budgetTransaction,
              day: value || null,
            },
          },
        })

      const task =
        picker === 'time'
          ? { ...drafts.task, time: value }
          : { ...drafts.task, day: value, time: value ? drafts.task.time : '' }

      return $.evolve({ picker: null, drafts: { ...drafts, task } })
    },
    RestoredList: ($, { listId }) => {
      const { drafts } = $.model

      if (
        !listId ||
        drafts.listItem.listId ||
        $.props.initialText !== undefined
      )
        return $.model

      return $.evolve({
        drafts: { ...drafts, listItem: { ...drafts.listItem, listId } },
      })
    },
    RequestedDestination: $ => {
      const { kind, drafts, savingDestination } = $.model

      if (
        savingDestination ||
        (kind !== 'listItem' && kind !== 'budgetTransaction')
      )
        return $.model

      const name =
        kind === 'listItem'
          ? drafts.listItem.listTitle
          : drafts.budgetTransaction.categoryName

      if (!name.trim()) return $.model

      return $.evolve({ savingDestination: true, error: null }).run(
        CreateDestination.make({
          kind,
          name,
          checkedPlacement: $.props.preferences.checkedItemPlacement,
          privateList: drafts.listItem.visibility === 'private',
        }),
      )
    },
    CreatedDestination: ($, { kind, id }) => {
      const { drafts } = $.model

      const next =
        kind === 'listItem'
          ? {
              ...drafts,
              listItem: { ...drafts.listItem, listId: id, listTitle: '' },
            }
          : {
              ...drafts,
              budgetTransaction: {
                ...drafts.budgetTransaction,
                categoryId: id,
                categoryName: '',
              },
            }

      return $.evolve({
        savingDestination: false,
        drafts: next,
        details: false,
      }).run(focusCapture($.model.kind))
    },
    FailedDestination: ($, { message }) =>
      $.evolve({ savingDestination: false, error: message }),
    Submitted: $ => {
      const { kind, drafts, pending, undoing, savingDestination } = $.model
      const snapshot = $.queries.mirror

      if (pending || undoing || savingDestination || !drafts[kind].text.trim())
        return $.model

      if (
        !AsyncResult.isSuccess(snapshot) ||
        snapshot.value.status !== 'ready' ||
        !snapshot.value.hasHousehold ||
        snapshot.value.isHalted
      )
        return $.evolve({
          error: 'حافظه یا دسترسی خانه آماده نیست. دوباره تلاش کنید.',
        })

      const { today, selectedDay, preferences } = $.props

      const draft = prepareCapture(
        kind,
        drafts,
        snapshot.value.mirror,
        today,
        selectedDay ?? today,
        preferences.timeZone,
      )

      if (Predicate.isString(draft)) return $.evolve({ error: draft })

      // Make room for the next entry immediately. The exact submitted draft is
      // retained alongside its cleared state and recovered on failure, even after more typing.
      const empty = afterSubmit(drafts, kind)

      return $.evolve({
        pending: { kind, before: drafts, after: empty },
        drafts: empty,
        error: null,
      })
        .run(StoreCapture.make({ draft, key: listKey($.props) }))
        .run(focusCapture(kind))
    },
    Completed: ($, { receipt }) => $.evolve({ pending: null, receipt }),
    Failed: ($, { message }) => {
      const { drafts, failed, pending } = $.model

      if (!pending) return $.model
      const { kind, before, after } = pending
      const newer = !Equal.equals(drafts[kind], after[kind])

      return $.evolve({
        pending: null,
        error: message,
        failed: newer ? [...failed, { kind, before }] : failed,
        drafts: newer ? drafts : { ...drafts, [kind]: before[kind] },
      })
    },
    RetrievedDraft: $ => {
      const { drafts, failed } = $.model
      const first = failed[0]

      if (!first || drafts[first.kind].text !== '') return $.model

      const kind = first.kind

      return $.evolve({
        kind,
        failed: failed.slice(1),
        error: null,
        drafts: { ...drafts, [kind]: first.before[kind] },
      }).run(focusCapture(kind))
    },
    ClickedUndo: $ => {
      const { receipt, undoing, pending } = $.model

      if (!receipt || undoing || pending) return $.model

      return $.evolve({ undoing: true, error: null }).run(
        UndoCapture.make({ receipt }),
      )
    },
    Undone: $ => $.evolve({ undoing: false, receipt: null }),
    FailedUndo: ($, { message }) =>
      $.evolve({ undoing: false, error: message }),
  },
  subscriptions: ({ props, model }) =>
    props.initialText !== undefined
      ? []
      : [
          Subscription.make('capture/restore', listKey(props), (key: string) =>
            Stream.fromEffect(
              Effect.sync(() =>
                Message.RestoredList({ listId: lastList(key) }),
              ),
            ),
          ),
          ...(!model.picker && !model.select && !model.sheet
            ? [
                HtmlSubscription.shortcuts([
                  { key: 'c', message: Message.RequestedEntry() },
                ]),
              ]
            : []),
        ],
  view: (h, model) => {
    const snapshot = h.queries.mirror

    // The parent agenda can paint a frame before this child's mirror query.
    // Use the real responsive form for that frame, with interaction disabled.
    const current = AsyncResult.isSuccess(snapshot)
      ? snapshot.value
      : initialSnapshot()

    const ready = current.status === 'ready'
    const inline = h.props.initialText !== undefined
    const form = () => captureForm(h, model, h.props, current)

    return h.div
      .class('min-w-0')
      .attr('inert', ready ? undefined : '')
      .attr('aria-busy', ready ? undefined : 'true')
      .children(
        model.sheet
          ? h.div.style({ height: model.height + 'px' })
          : inline
            ? form()
            : h.div.onMount(ObserveEntry({})).children(form()),
        !inline && model.offscreen && !model.sheet
          ? actionButton(h, {
              ariaLabel: 'افزودن سریع',
              onClick: Message.RequestedEntry(),
              class:
                'fixed bottom-[calc(5rem+env(safe-area-inset-bottom))] end-4 z-40 size-12 rounded-2xl shadow-lg lg:bottom-6',
            }).children(plusIcon(h, 'size-6'))
          : undefined,
        Dialog(h, {
          key: 'capture-sheet',
          props: { open: model.sheet },
          onEmit: {
            RequestedOpen: () => undefined,
            RequestedClose: () => Message.DismissedEntry(),
            Settled: () => undefined,
          },
          view: dialog =>
            h.div.class('contents').children(
              dialog.portal(h.div)?.children(
                dialog.backdrop(h.div.class('app-dialog-backdrop')),
                dialog
                  .viewport(
                    h.div
                      .class(DIALOG_VIEWPORT_CLASS)
                      .onMount(FitCaptureSheet({})),
                  )
                  .children(
                    dialog
                      .popup(
                        h.div.class(
                          'app-dialog-popup app-dialog-sheet float-card grid max-h-[min(90dvh,var(--capture-height,90dvh))] w-full min-w-0 sm:max-w-xl gap-2 overflow-y-auto overscroll-contain rounded-b-none rounded-t-3xl p-3 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:rounded-2xl',
                        ),
                      )
                      .children(
                        h.div
                          .class('flex items-center justify-between')
                          .children(
                            dialog
                              .title(h.h2.class('m-0 text-lg font-bold'))
                              .children('افزودن سریع'),
                            dialog
                              .close(
                                actionButton(h, {
                                  variant: 'ghost',
                                  square: true,
                                  ariaLabel: 'بستن',
                                }),
                              )
                              .children(closeIcon(h, 'size-5')),
                          ),
                        model.sheet ? form() : undefined,
                      ),
                  ),
              ),
            ),
        }),
        capturePicker(h, model, h.props),
      )
  },
})

export const QuickCapture = QuickCaptureNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    StoreCapture.layer,
    CreateDestination.layer,
    UndoCapture.layer,
  ]),
)
