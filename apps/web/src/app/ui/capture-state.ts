import { Effect, Schema, Queue, Stream } from 'effect'
import { Command, Mount, UiSchema } from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'

import { uuidV7 } from '@tali/domain'

import { createBudgetCategoryInMirror } from '../../lib/budget-writes'
import { createListInMirror } from '../../lib/list-writes'
import {
  Capture,
  CaptureDrafts,
  CaptureKind,
  CaptureReceipt,
  saveCapture,
  undoCapture,
} from '../../lib/quick-capture'
import { Preferences } from '../../preferences-model'
import { Sync } from '../data/sync'

export const CaptureProps = Schema.Struct({
  preferences: Preferences,
  today: Schema.String,
  selectedDay: Schema.optionalKey(Schema.String),
  householdId: Schema.optionalKey(Schema.String),
  initialText: Schema.optionalKey(Schema.String),
})

export type CaptureProps = typeof CaptureProps.Type

const Picker = Schema.Literals(['due', 'time', 'expenseDate'])
const Destination = Schema.Literals(['listItem', 'budgetTransaction'])
const Selector = Schema.Literals(['list', 'category', 'card', 'project'])

export type Selector = typeof Selector.Type

export const CaptureModel = Schema.Struct({
  kind: CaptureKind,
  drafts: CaptureDrafts,
  expanded: Schema.Boolean,
  details: Schema.Boolean,
  select: Schema.NullOr(Selector),
  picker: Schema.NullOr(Picker),
  pending: Schema.NullOr(
    Schema.Struct({
      kind: CaptureKind,
      before: CaptureDrafts,
      after: CaptureDrafts,
    }),
  ),
  failed: Schema.Array(
    Schema.Struct({ kind: CaptureKind, before: CaptureDrafts }),
  ),
  receipt: Schema.NullOr(CaptureReceipt),
  error: Schema.NullOr(Schema.String),
  savingDestination: Schema.Boolean,
  undoing: Schema.Boolean,
  offscreen: Schema.Boolean,
  sheet: Schema.Boolean,
  height: Schema.Finite,
})

export type CaptureModel = typeof CaptureModel.Type

export const Message = UiSchema.TaggedEnum({
  FocusedEntry: {},
  RequestedEntry: {},
  DismissedEntry: {},
  ChangedVisibility: { offscreen: Schema.Boolean, height: Schema.Finite },
  ToggledDetails: {},
  PickedKind: { kind: CaptureKind },
  UpdatedValue: { value: Schema.String },
  UpdatedTask: { draft: CaptureDrafts.fields.task },
  UpdatedList: { draft: CaptureDrafts.fields.listItem },
  UpdatedExpense: { draft: CaptureDrafts.fields.budgetTransaction },
  RequestedPicker: { picker: Schema.NullOr(Picker) },
  PickedDate: { value: Schema.String },
  RequestedSelect: { select: Schema.NullOr(Selector) },
  RestoredList: { listId: Schema.String },
  RequestedDestination: {},
  CreatedDestination: { kind: Destination, id: Schema.String },
  FailedDestination: { message: Schema.String },
  Submitted: {},
  Completed: { receipt: CaptureReceipt },
  Failed: { message: Schema.String },
  RetrievedDraft: {},
  ClickedUndo: {},
  Undone: {},
  FailedUndo: { message: Schema.String },
})

export type Message = typeof Message.Type

const CheckedPlacement = Preferences.fields.checkedItemPlacement

export const listKey = ({ preferences, householdId }: CaptureProps) =>
  householdId ? 'tali.lastList.' + preferences.userId + '.' + householdId : ''

/** The sole persisted preference is an opaque list ID, never a draft. */
export const lastList = (key: string) => {
  try {
    return key ? (localStorage.getItem(key) ?? '') : ''
  } catch {
    return ''
  }
}

export class StoreCapture extends Command.Service<StoreCapture>()(
  'capture/StoreCapture',
  {
    args: { draft: Capture, key: Schema.String },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ draft, key }) =>
        sync
          .write((store, now) =>
            saveCapture(store, draft, uuidV7(Date.parse(now)), now),
          )
          .pipe(
            Effect.match({
              onSuccess: receipt => {
                if (key && receipt.listId) {
                  try {
                    localStorage.setItem(key, receipt.listId)
                  } catch {
                    // Storage of this optional preference cannot invalidate a committed item.
                  }
                }

                return Message.Completed({ receipt })
              },
              onFailure: error => Message.Failed({ message: error.message }),
            }),
          )
    }),
  )
}

export class CreateDestination extends Command.Service<CreateDestination>()(
  'capture/CreateDestination',
  {
    args: {
      kind: Destination,
      name: Schema.String,
      checkedPlacement: CheckedPlacement,
      privateList: Schema.Boolean,
    },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ kind, name, checkedPlacement, privateList }) =>
        sync
          .write((store, now) => {
            const id = uuidV7(Date.parse(now))

            return kind === 'listItem'
              ? createListInMirror(
                  store,
                  {
                    title: name,
                    checkedPlacement,
                    visibility: privateList ? 'private' : 'shared',
                  },
                  id,
                  now,
                )
              : createBudgetCategoryInMirror(
                  store,
                  { name, kind: 'expense' },
                  id,
                  now,
                )
          })
          .pipe(
            Effect.match({
              onSuccess: id => Message.CreatedDestination({ kind, id }),
              onFailure: error =>
                Message.FailedDestination({ message: error.message }),
            }),
          )
    }),
  )
}

export class UndoCapture extends Command.Service<UndoCapture>()(
  'capture/UndoCapture',
  {
    args: { receipt: CaptureReceipt },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ receipt }) =>
        sync
          .write((store, now) => undoCapture(store, receipt, now))
          .pipe(
            Effect.match({
              onSuccess: () => Message.Undone(),
              onFailure: error =>
                Message.FailedUndo({ message: error.message }),
            }),
          )
    }),
  )
}

export const EntryRef = Html.ref('capture', 'input')
export const NoteRef = Html.ref('capture-note', 'textarea')

export const focusCapture = (kind: CaptureKind) =>
  HtmlCommand.Focus.make({
    ref: kind === 'note' ? NoteRef : EntryRef,
    options: { preventScroll: false },
  }).pipe(Command.asNoop)

export const ObserveEntry = Mount.makeStream(
  'capture/ObserveEntry',
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<Message>(
      Effect.fnUntraced(function* (queue) {
        if (typeof IntersectionObserver === 'undefined') return

        const observer = new IntersectionObserver(
          ([entry]) => {
            if (!entry) return

            Queue.offerUnsafe(
              queue,
              Message.ChangedVisibility({
                offscreen: !entry.isIntersecting,
                height: node.getBoundingClientRect().height,
              }),
            )
          },
          { rootMargin: '-64px 0px -72px' },
        )

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            observer.observe(node.querySelector('.entry-line') ?? node),
          ),
          () => Effect.sync(() => observer.disconnect()),
        )
      }),
    ),
)

/** On mobile the software keyboard can shrink the visual viewport while
 * leaving the layout viewport (and even dvh) unchanged. Keep the dialog
 * viewport and its scrolling surface inside the area the user can see. */
export const FitCaptureSheet = Mount.makeStream(
  'capture/FitSheet',
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        const viewport = node.ownerDocument.defaultView?.visualViewport

        if (!viewport) return

        const resize = () => {
          node.style.height = viewport.height + 'px'
          node.style.top = viewport.offsetTop + 'px'
          node.style.setProperty(
            '--capture-height',
            Math.max(1, viewport.height - 16) + 'px',
          )
        }

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            resize()
            viewport.addEventListener('resize', resize)
            viewport.addEventListener('scroll', resize)
          }),
          () =>
            Effect.sync(() => {
              viewport.removeEventListener('resize', resize)
              viewport.removeEventListener('scroll', resize)
            }),
        )
      }),
    ),
)
