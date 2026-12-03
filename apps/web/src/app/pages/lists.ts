import { Array, Clock, Effect, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import {
  AlertDialog,
  Button,
  Checkbox,
  Dialog,
  Menu,
  Progress,
  RadioGroup,
} from 'effect/ui/kit'

import { localizeDigits, uuidV7 } from '@tali/domain'

import {
  createListItemInMirror,
  createListInMirror,
  deleteListItemInMirror,
  deleteListInMirror,
  readListItems,
  reorderListItemsInMirror,
  setListItemCheckedInMirror,
  updateListItemInMirror,
  updateListInMirror,
} from '../../lib/list-writes'
import {
  COLOR_CHOICES,
  CheckedPlacement,
  ICON_CHOICES,
  ListItemRow,
  ListRow,
  ListSort,
  ListSummary,
  ListVisibility,
  buildListItemsView,
  findListRow,
  listItemsFor,
  listSummaries,
  manualOrder,
  movedOrder,
  nextItemOrder,
  writtenByOther,
  UPDATED_BY_OTHER_LABEL,
} from '../../lists-model'
import { pendingIdsOf } from '../../mirror'
import { MirrorQuery, Sync, type SyncSnapshot } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { textField } from '../ui/field'
import { PageHeader } from '../ui/page'

/**
 * The `/lists` index and `/lists/:listId` detail, ported to Effect UI.
 *
 * Both screens read the one `MirrorQuery` snapshot, so counts, pending badges
 * and rows stay correct offline and update as soon as a local write commits.
 * Every write is a page-local `Command.Service` over `Sync.write`; the
 * IndexedDB row and its outbox entry land in one transaction and the mirror
 * stream carries the result back, so no command calls RPC.
 *
 * Ordering, summaries and checked placement come from `lists-model.ts`; the
 * views only hand the pure helpers the current mirror rows.
 */

// ── Events ────────────────────────────────────────────────────────────────

export const ListsEvents = UiSchema.TaggedEnum({
  CreatedList: { listId: Schema.String },
  DeletedList: { listId: Schema.String },
})

export type ListsEvents = typeof ListsEvents.Type

export const ListEvents = UiSchema.TaggedEnum({
  DeletedList: { listId: Schema.String },
})

export type ListEvents = typeof ListEvents.Type

// ── Index messages and commands ───────────────────────────────────────────

export const ListsMessage = UiSchema.TaggedEnum({
  RequestedOpenCreate: {},
  RequestedCloseCreate: {},
  UpdatedIndexTitle: { value: Schema.String },
  SelectedIndexColor: { color: Schema.String },
  SelectedIndexIcon: { icon: Schema.String },
  ToggledIndexVisibility: { isPrivate: Schema.Boolean },
  SubmittedCreateList: {},
  CompletedCreateList: { listId: Schema.String, title: Schema.String },
  FailedCreateList: { message: Schema.String },
  ClickedDeleteList: {
    listId: Schema.String,
    title: Schema.String,
    itemIds: Schema.Array(Schema.String),
  },
  RequestedCloseDelete: {},
  ConfirmedDeleteList: {},
  CompletedDeleteList: { listId: Schema.String },
  FailedDeleteList: { message: Schema.String },
})

export type ListsMessage = typeof ListsMessage.Type

export class CreateList extends Command.Service<CreateList>()(
  'lists/CreateList',
  {
    args: {
      title: Schema.String,
      color: Schema.String,
      icon: Schema.String,
      sort: ListSort,
      checkedPlacement: CheckedPlacement,
      visibility: ListVisibility,
    },
    success: ListsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly color: string
        readonly icon: string
        readonly sort: ListSort
        readonly checkedPlacement: CheckedPlacement
        readonly visibility: ListVisibility
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          const listId = yield* sync.write((store, instant) =>
            createListInMirror(
              store,
              {
                title: draft.title,
                color: draft.color,
                icon: draft.icon,
                sort: draft.sort,
                checkedPlacement: draft.checkedPlacement,
                visibility: draft.visibility,
              },
              uuidV7(now),
              instant,
            ),
          )

          return listId
        }).pipe(
          Effect.match({
            onSuccess: listId =>
              ListsMessage.CompletedCreateList({
                listId,
                title: draft.title.trim(),
              }),
            onFailure: error =>
              ListsMessage.FailedCreateList({ message: error.message }),
          }),
        )
    }),
  )
}

export class DeleteList extends Command.Service<DeleteList>()(
  'lists/DeleteList',
  {
    args: {
      listId: Schema.String,
      itemIds: Schema.Array(Schema.String),
    },
    success: ListsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        listId,
        itemIds,
      }: {
        readonly listId: string
        readonly itemIds: ReadonlyArray<string>
      }) =>
        sync
          .write((store, now) =>
            deleteListInMirror(store, listId, itemIds, now),
          )
          .pipe(
            Effect.match({
              onSuccess: () => ListsMessage.CompletedDeleteList({ listId }),
              onFailure: error =>
                ListsMessage.FailedDeleteList({ message: error.message }),
            }),
          )
    }),
  )
}

// ── Detail messages and commands ──────────────────────────────────────────

export const ListDetailMessage = UiSchema.TaggedEnum({
  RequestedOpenEdit: {
    title: Schema.String,
    color: Schema.NullOr(Schema.String),
    icon: Schema.NullOr(Schema.String),
    sort: ListSort,
    checkedPlacement: CheckedPlacement,
    visibility: ListVisibility,
  },
  RequestedCloseEdit: {},
  UpdatedEditTitle: { value: Schema.String },
  SelectedEditColor: { color: Schema.String },
  SelectedEditIcon: { icon: Schema.String },
  SelectedEditSort: { sort: ListSort },
  SelectedEditPlacement: { placement: CheckedPlacement },
  SelectedEditVisibility: { visibility: ListVisibility },
  SubmittedSaveList: {},
  CompletedSaveList: { title: Schema.String },
  FailedSaveList: { message: Schema.String },
  ClickedDeleteList: {
    listId: Schema.String,
    title: Schema.String,
    itemIds: Schema.Array(Schema.String),
  },
  RequestedCloseDelete: {},
  ConfirmedDeleteList: {},
  CompletedDeleteList: { listId: Schema.String },
  FailedDeleteList: { message: Schema.String },
  UpdatedItemDraft: { value: Schema.String },
  SubmittedAddItem: { order: Schema.Int },
  CompletedCreateItem: { name: Schema.String },
  FailedCreateItem: { message: Schema.String },
  ClickedToggleItem: {
    itemId: Schema.String,
    name: Schema.String,
    checked: Schema.Boolean,
    wasDone: Schema.Boolean,
    maybeCheckedAt: Schema.Option(Schema.String),
  },
  CompletedSetItemChecked: {
    itemId: Schema.String,
    name: Schema.String,
    checked: Schema.Boolean,
  },
  FailedSetItemChecked: { message: Schema.String },
  RequestedOpenItemMenu: { itemId: Schema.String },
  RequestedCloseItemMenu: {},
  RequestedEditItem: { itemId: Schema.String, name: Schema.String },
  RequestedCloseEditItem: {},
  UpdatedItemName: { value: Schema.String },
  SubmittedUpdateItem: {},
  CompletedUpdateItem: { itemId: Schema.String, name: Schema.String },
  FailedUpdateItem: { message: Schema.String },
  ClickedDeleteItem: { itemId: Schema.String, name: Schema.String },
  CompletedDeleteItem: { name: Schema.String },
  FailedDeleteItem: { message: Schema.String },
  ReorderedItems: { orderedIds: Schema.Array(Schema.String) },
  CompletedReorderItems: {},
  FailedReorderItems: { message: Schema.String },
})

export type ListDetailMessage = typeof ListDetailMessage.Type

export class SaveList extends Command.Service<SaveList>()(
  'list-detail/SaveList',
  {
    args: {
      listId: Schema.String,
      title: Schema.String,
      color: Schema.String,
      icon: Schema.String,
      sort: ListSort,
      checkedPlacement: CheckedPlacement,
      visibility: ListVisibility,
    },
    success: ListDetailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (edit: {
        readonly listId: string
        readonly title: string
        readonly color: string
        readonly icon: string
        readonly sort: ListSort
        readonly checkedPlacement: CheckedPlacement
        readonly visibility: ListVisibility
      }) =>
        sync
          .write((store, now) =>
            updateListInMirror(
              store,
              edit.listId,
              {
                title: edit.title,
                color: edit.color,
                icon: edit.icon,
                sort: edit.sort,
                checkedPlacement: edit.checkedPlacement,
                visibility: edit.visibility,
              },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                ListDetailMessage.CompletedSaveList({ title: edit.title }),
              onFailure: error =>
                ListDetailMessage.FailedSaveList({ message: error.message }),
            }),
          )
    }),
  )
}

export class RemoveList extends Command.Service<RemoveList>()(
  'list-detail/RemoveList',
  {
    args: {
      listId: Schema.String,
      itemIds: Schema.Array(Schema.String),
    },
    success: ListDetailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        listId,
        itemIds,
      }: {
        readonly listId: string
        readonly itemIds: ReadonlyArray<string>
      }) =>
        sync
          .write((store, now) =>
            deleteListInMirror(store, listId, itemIds, now),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                ListDetailMessage.CompletedDeleteList({ listId }),
              onFailure: error =>
                ListDetailMessage.FailedDeleteList({ message: error.message }),
            }),
          )
    }),
  )
}

export class CreateItem extends Command.Service<CreateItem>()(
  'list-detail/CreateItem',
  {
    args: {
      listId: Schema.String,
      name: Schema.String,
      order: Schema.Int,
    },
    success: ListDetailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly listId: string
        readonly name: string
        readonly order: number
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          yield* sync.write((store, instant) =>
            createListItemInMirror(
              store,
              draft.listId,
              { name: draft.name, order: draft.order },
              uuidV7(now),
              instant,
            ),
          )

          return draft.name
        }).pipe(
          Effect.match({
            onSuccess: name => ListDetailMessage.CompletedCreateItem({ name }),
            onFailure: error =>
              ListDetailMessage.FailedCreateItem({ message: error.message }),
          }),
        )
    }),
  )
}

export class SetItemChecked extends Command.Service<SetItemChecked>()(
  'list-detail/SetItemChecked',
  {
    args: {
      itemId: Schema.String,
      name: Schema.String,
      checked: Schema.Boolean,
      wasDone: Schema.Boolean,
      maybeCheckedAt: Schema.Option(Schema.String),
    },
    success: ListDetailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly itemId: string
        readonly name: string
        readonly checked: boolean
        readonly wasDone: boolean
        readonly maybeCheckedAt: Option.Option<string>
      }) =>
        sync
          .write((store, now) =>
            setListItemCheckedInMirror(
              store,
              {
                id: change.itemId,
                done: change.wasDone,
                checkedAt: Option.getOrNull(change.maybeCheckedAt),
              },
              change.checked,
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                ListDetailMessage.CompletedSetItemChecked({
                  itemId: change.itemId,
                  name: change.name,
                  checked: change.checked,
                }),
              onFailure: error =>
                ListDetailMessage.FailedSetItemChecked({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class UpdateItem extends Command.Service<UpdateItem>()(
  'list-detail/UpdateItem',
  {
    args: { itemId: Schema.String, name: Schema.String },
    success: ListDetailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (edit: { readonly itemId: string; readonly name: string }) =>
        sync
          .write((store, now) =>
            updateListItemInMirror(
              store,
              edit.itemId,
              { name: edit.name },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                ListDetailMessage.CompletedUpdateItem({
                  itemId: edit.itemId,
                  name: edit.name,
                }),
              onFailure: error =>
                ListDetailMessage.FailedUpdateItem({ message: error.message }),
            }),
          )
    }),
  )
}

export class DeleteItem extends Command.Service<DeleteItem>()(
  'list-detail/DeleteItem',
  {
    args: { itemId: Schema.String, name: Schema.String },
    success: ListDetailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (item: { readonly itemId: string; readonly name: string }) =>
        sync
          .write((store, now) =>
            deleteListItemInMirror(store, item.itemId, now),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                ListDetailMessage.CompletedDeleteItem({ name: item.name }),
              onFailure: error =>
                ListDetailMessage.FailedDeleteItem({ message: error.message }),
            }),
          )
    }),
  )
}

export class ReorderItems extends Command.Service<ReorderItems>()(
  'list-detail/ReorderItems',
  {
    args: {
      listId: Schema.String,
      orderedIds: Schema.Array(Schema.String),
    },
    success: ListDetailMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly listId: string
        readonly orderedIds: ReadonlyArray<string>
      }) =>
        sync
          .write(async (store, now) => {
            const items = await readListItems(store)

            await reorderListItemsInMirror(store, items, change.orderedIds, now)
          })
          .pipe(
            Effect.match({
              onSuccess: () => ListDetailMessage.CompletedReorderItems(),
              onFailure: error =>
                ListDetailMessage.FailedReorderItems({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

// ── Shared model pieces and copy ──────────────────────────────────────────

const PendingDelete = Schema.Struct({
  listId: Schema.String,
  title: Schema.String,
  itemIds: Schema.Array(Schema.String),
  scope: Schema.Literals(['index', 'detail']),
})

type PendingDelete = typeof PendingDelete.Type

const ItemEditor = Schema.Struct({
  itemId: Schema.String,
  name: Schema.String,
})

type ItemEditor = typeof ItemEditor.Type

const SORT_OPTIONS: ReadonlyArray<{
  readonly value: ListSort
  readonly label: string
}> = [
  { value: 'manual', label: 'دستی' },
  { value: 'alpha', label: 'الفبا' },
  { value: 'status', label: 'وضعیت' },
]

const PLACEMENT_OPTIONS: ReadonlyArray<{
  readonly value: CheckedPlacement
  readonly label: string
}> = [
  { value: 'bottom', label: 'انتهای فهرست' },
  { value: 'inPlace', label: 'همان‌جا' },
]

const VISIBILITY_OPTIONS: ReadonlyArray<{
  readonly value: ListVisibility
  readonly label: string
}> = [
  { value: 'shared', label: 'مشترک با خانه' },
  { value: 'private', label: 'فقط خودم' },
]

const ITEM_ACTIONS = [
  { value: 'up', label: 'بالا' },
  { value: 'down', label: 'پایین' },
  { value: 'edit', label: 'ویرایش' },
  { value: 'delete', label: 'حذف' },
]

const DIALOG_POPUP_CLASS = 'panel grid w-full max-w-lg gap-3 p-5'

const DIALOG_VIEWPORT_CLASS =
  'fixed inset-0 z-[80] grid place-items-center bg-black/40 p-4'

const SWATCH_CLASS =
  'size-9 flex-none cursor-pointer rounded-full p-0 ring-1 ring-base-300 ring-inset transition-shadow aria-pressed:ring-2 aria-pressed:ring-base-content'

const ICON_CHOICE_CLASS =
  'inline-flex size-10 flex-none items-center justify-center rounded-full border border-base-300 bg-base-100 p-0 text-[1.05rem] text-base-content/70 transition-colors hover:border-base-content/25 aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary'

const SEGMENTED_OPTION_CLASS =
  'segmented-option aria-checked:bg-base-100 aria-checked:font-semibold aria-checked:text-base-content aria-checked:shadow-panel'

const deleteQuestion = (title: string, includesItems: boolean): string =>
  includesItems
    ? `فهرست «${title}» حذف شود؟ موارد آن هم از نمای شما پنهان می‌شوند.`
    : `فهرست «${title}» حذف شود؟`

const pendingBadge = <M>(h: Html.H<M>) =>
  h.span
    .class('badge badge-warning badge-sm')
    .attr('aria-label', 'در انتظار همگام‌سازی')
    .children('در انتظار ارسال')

const errorBadge = <M>(h: Html.H<M>) =>
  h.span.class('badge badge-error badge-sm').children('خطا در همگام‌سازی')

const loadingState = <M>(h: Html.H<M>, text: string) =>
  EmptyState(h, text).attr('role', 'status')

const failureState = <M>(h: Html.H<M>, maybeMessage: string | undefined) =>
  h.p
    .attr('role', 'alert')
    .class('notice notice-error m-0 text-sm leading-7')
    .children(maybeMessage ?? 'حافظه‌ی محلی باز نشد.')

// ── Shared form pieces ────────────────────────────────────────────────────

const swatchPicker = <M>(
  h: Html.H<M>,
  selected: string,
  onSelect: (color: string) => M,
) =>
  h.fieldset.class('m-0 grid gap-1.5 border-0 p-0').children(
    h.legend
      .class('p-0 text-sm font-medium text-base-content/70')
      .children('رنگ'),
    h.div.class('flex flex-wrap gap-2').children(
      COLOR_CHOICES.map(color =>
        h.button
          .attr('type', 'button')
          .class(SWATCH_CLASS)
          .attr('aria-label', `رنگ ${color}`)
          .attr('aria-pressed', selected === color ? 'true' : 'false')
          .attr('style', `background: ${color}`)
          .on('click', onSelect(color)),
      ),
    ),
  )

const iconPicker = <M>(
  h: Html.H<M>,
  selected: string,
  onSelect: (icon: string) => M,
) =>
  h.fieldset.class('m-0 grid gap-1.5 border-0 p-0').children(
    h.legend
      .class('p-0 text-sm font-medium text-base-content/70')
      .children('نماد'),
    h.div.class('flex flex-wrap gap-1.5').children(
      ICON_CHOICES.map(icon =>
        h.button
          .attr('type', 'button')
          .class(ICON_CHOICE_CLASS)
          .attr('aria-label', `نماد ${icon}`)
          .attr('aria-pressed', selected === icon ? 'true' : 'false')
          .on('click', onSelect(icon))
          .children(icon),
      ),
    ),
  )

const asSort = Schema.decodeUnknownOption(ListSort)

const asPlacement = Schema.decodeUnknownOption(CheckedPlacement)

const asVisibility = Schema.decodeUnknownOption(ListVisibility)

const segmentedField = (
  h: Html.H<ListDetailMessage>,
  config: {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly items: ReadonlyArray<{
      readonly value: string
      readonly label: string
    }>
    readonly disabled?: boolean
    readonly onPick: (value: string) => ListDetailMessage
  },
) =>
  h.div.class('grid gap-1.5').children(
    h.span
      .class('text-sm font-medium text-base-content/70')
      .children(config.label),
    RadioGroup(h, {
      key: config.key,
      props: {
        value: config.value,
        items: config.items,
        disabled: config.disabled,
      },
      onEmit: {
        Picked: ({ value }) => config.onPick(value),
      },
      view: group =>
        group.root(h.div.class('segmented')).children(
          config.items.map(item =>
            group
              .radio({
                element: h.button.class(SEGMENTED_OPTION_CLASS),
                value: item.value,
              })
              .children(item.label),
          ),
        ),
    }),
  )

// ── Index view ────────────────────────────────────────────────────────────

const listCard = (
  h: Html.H<ListsMessage>,
  entry: ListSummary,
  itemIds: ReadonlyArray<string>,
  isPending: boolean,
  hasSyncError: boolean,
) => {
  const list = entry.list

  return h.article
    .key(list.id)
    .class('panel grid min-w-0 gap-2 p-4')
    .children(
      h.a
        .attr('href', AppRoute.List.href({ params: { listId: list.id } }))
        .class('grid min-w-0 cursor-pointer gap-1 rounded-xl')
        .children(
          h.h3
            .class('m-0 flex min-w-0 items-center gap-2')
            .children(
              list.icon === null
                ? undefined
                : h.span.class('shrink-0').children(list.icon),
              h.span
                .class(
                  'min-w-0 text-[1.02rem] leading-7 font-semibold break-words',
                )
                .children(list.title),
            ),
          h.p
            .class(
              'm-0 text-[0.8rem] leading-6 break-words text-base-content/70',
            )
            .children(
              `${localizeDigits(entry.open)} باز · ${localizeDigits(
                entry.done,
              )} انجام‌شده${list.visibility === 'private' ? ' · خصوصی' : ''}`,
            ),
          entry.preview.length === 0
            ? undefined
            : h.ul
                .class(
                  'm-0 list-disc ps-[1.1em] text-[0.8rem] leading-6 text-base-content/70',
                )
                .children(
                  entry.preview.map(name =>
                    h.li.class('break-words').children(name),
                  ),
                ),
        ),
      h.div.class('flex flex-wrap items-center justify-end gap-1.5').children(
        isPending ? pendingBadge(h) : undefined,
        hasSyncError ? errorBadge(h) : undefined,
        actionButton(h, {
          onClick: ListsMessage.ClickedDeleteList({
            listId: list.id,
            title: list.title,
            itemIds,
          }),
          size: 'sm',
          variant: 'error',
          ariaLabel: `حذف فهرست ${list.title}`,
        }).children('حذف'),
      ),
    )
}

const createListDialog = (h: Html.H<ListsMessage>, model: ListsModel) =>
  Dialog(h, {
    key: 'lists-create-dialog',
    props: { open: model.isCreateOpen },
    onEmit: {
      RequestedOpen: () => ListsMessage.RequestedOpenCreate(),
      RequestedClose: () => ListsMessage.RequestedCloseCreate(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children('فهرست تازه'),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children(
                  'عنوان، رنگ و نماد را انتخاب کنید. هر تغییر اول روی همین دستگاه ذخیره می‌شود.',
                ),
              h.form
                .class('grid gap-3')
                .on('submit', ListsMessage.SubmittedCreateList())
                .children(
                  textField(h, {
                    key: 'lists-title',
                    id: 'lists-title',
                    label: 'عنوان',
                    value: model.indexTitle,
                    placeholder: 'مثلاً خرید هفتگی',
                    autoComplete: 'off',
                    disabled: model.isCreating,
                    required: true,
                    onUpdate: value =>
                      ListsMessage.UpdatedIndexTitle({ value }),
                  }),
                  h.div.class('grid gap-3 sm:grid-cols-2').children(
                    swatchPicker(h, model.indexColor, color =>
                      ListsMessage.SelectedIndexColor({ color }),
                    ),
                    iconPicker(h, model.indexIcon, icon =>
                      ListsMessage.SelectedIndexIcon({ icon }),
                    ),
                  ),
                  Checkbox(h, {
                    key: 'lists-private-check',
                    props: {
                      checked: model.indexVisibility === 'private',
                      disabled: model.isCreating,
                    },
                    onEmit: {
                      Toggled: ({ checked }) =>
                        ListsMessage.ToggledIndexVisibility({
                          isPrivate: checked,
                        }),
                    },
                    view: checkbox =>
                      h.label
                        .class('flex items-center gap-2 text-sm')
                        .children(
                          checkbox
                            .root(h.button.class('form-check'))
                            .children(checkbox.indicator(h.span)),
                          'فقط خودم ببینم (خصوصی)',
                        ),
                  }),
                  InlineAlert(h, Option.getOrUndefined(model.maybeError)),
                  h.div.class('flex justify-end gap-2').children(
                    Button(h, {
                      element: dialog.close(h.button.class('btn btn-ghost')),
                    }).children('انصراف'),
                    actionButton(h, {
                      type: 'submit',
                      loading: model.isCreating,
                      disabled: model.indexTitle.trim() === '',
                    }).children('ساختن فهرست'),
                  ),
                ),
            ),
          ),
        ),
      ),
  })

const deleteListDialog = <M>(
  h: Html.H<M>,
  pending: PendingDelete | undefined,
  onClose: M,
  onConfirm: M,
) =>
  AlertDialog(h, {
    key: 'lists-delete-dialog',
    props: { open: pending !== undefined },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => onClose,
      Settled: () => undefined,
    },
    view: alertDialog =>
      h.div.children(
        alertDialog.portal(h.div)?.children(
          alertDialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            alertDialog
              .popup(
                h.div.class(
                  'panel grid w-[22rem] max-w-[calc(100vw-2rem)] gap-3 p-5',
                ),
              )
              .children(
                alertDialog
                  .title(h.h2.class('m-0 text-base font-bold'))
                  .children('حذف فهرست'),
                alertDialog
                  .description(
                    h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                  )
                  .children(
                    pending === undefined
                      ? ''
                      : deleteQuestion(
                          pending.title,
                          pending.scope === 'index',
                        ),
                  ),
                h.div.class('flex justify-start gap-2').children(
                  alertDialog
                    .initialFocus(
                      alertDialog.close(h.button.class('btn btn-ghost')),
                    )
                    .children('انصراف'),
                  actionButton(h, {
                    variant: 'error',
                    onClick: onConfirm,
                  }).children('حذف'),
                ),
              ),
          ),
        ),
      ),
  })

const listsIndexView = (
  h: Html.H<ListsMessage>,
  model: ListsModel,
  snapshot: SyncSnapshot,
) => {
  const summaries = listSummaries(
    snapshot.mirror.lists,
    snapshot.mirror.listItems,
  )

  const pendingListIds = pendingIdsOf('list', snapshot.pendingKeys)

  const pendingItemIds = pendingIdsOf('listItem', snapshot.pendingKeys)

  const isPending = (entry: ListSummary): boolean =>
    Array.contains(pendingListIds, entry.list.id) ||
    Array.some(listItemsFor(snapshot.mirror.listItems, entry.list.id), item =>
      Array.contains(pendingItemIds, item.id),
    )

  const hasSyncError = (entry: ListSummary): boolean =>
    entry.list.hasSyncError ||
    Array.some(
      listItemsFor(snapshot.mirror.listItems, entry.list.id),
      item => item.hasSyncError,
    )

  return h.div.class('page-wrap grid gap-4').children(
    PageHeader(h, {
      title: 'فهرست‌ها',
      subtitle:
        'فهرست خرید، کارهای خانه یا هر چک‌لیست مشترک. هر تغییر اول روی همین دستگاه ذخیره می‌شود.',
      actions: actionButton(h, {
        onClick: ListsMessage.RequestedOpenCreate(),
      }).children('فهرست تازه'),
    }),
    snapshot.isOnline
      ? undefined
      : h.p
          .attr('role', 'status')
          .class('notice notice-warning m-0')
          .children(
            'آفلاین هستید: ساخت فهرست و افزودن مورد کار می‌کند و بعداً همگام می‌شود.',
          ),
    snapshot.pending > 0
      ? h.p
          .attr('role', 'status')
          .attr('aria-live', 'polite')
          .class('m-0 text-[0.78rem] leading-6 text-base-content/70')
          .children(
            `${localizeDigits(snapshot.pending)} تغییر در صف همگام‌سازی است.`,
          )
      : undefined,
    h.section.class('grid gap-3').children(
      h.div
        .class('flex flex-wrap items-baseline justify-between gap-2')
        .children(
          h.h2.class('m-0 text-lg font-bold').children('همه‌ی فهرست‌ها'),
          h.span
            .class('text-[0.8rem] text-base-content/70')
            .children(`${localizeDigits(summaries.length)} فهرست`),
        ),
      summaries.length === 0
        ? EmptyState(
            h,
            'هنوز فهرستی نساخته‌اید. یک عنوان بگذارید و «ساختن فهرست» را بزنید.',
          )
        : h.div.class('grid min-w-0 gap-3 sm:grid-cols-2').children(
            summaries.map(entry =>
              listCard(
                h,
                entry,
                Array.map(
                  listItemsFor(snapshot.mirror.listItems, entry.list.id),
                  item => item.id,
                ),
                isPending(entry),
                hasSyncError(entry),
              ),
            ),
          ),
    ),
    createListDialog(h, model),
    deleteListDialog(
      h,
      Option.getOrUndefined(model.maybePendingDelete),
      ListsMessage.RequestedCloseDelete(),
      ListsMessage.ConfirmedDeleteList(),
    ),
    h.p
      .class('sr-only')
      .attr('role', 'status')
      .attr('aria-live', 'polite')
      .children(model.announcement),
  )
}

// ── Detail view ───────────────────────────────────────────────────────────

const editListDialog = (
  h: Html.H<ListDetailMessage>,
  model: ListDetailModel,
  isOwner: boolean,
) =>
  Dialog(h, {
    key: 'list-edit-dialog',
    props: { open: model.isEditOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => ListDetailMessage.RequestedCloseEdit(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children('ویرایش فهرست'),
              h.form
                .class('grid gap-3')
                .on('submit', ListDetailMessage.SubmittedSaveList())
                .children(
                  textField(h, {
                    key: 'list-title',
                    id: 'list-title',
                    label: 'عنوان فهرست',
                    value: model.editTitle,
                    disabled: model.isSaving,
                    required: true,
                    onUpdate: value =>
                      ListDetailMessage.UpdatedEditTitle({ value }),
                  }),
                  h.div.class('grid gap-3 sm:grid-cols-2').children(
                    swatchPicker(h, model.editColor, color =>
                      ListDetailMessage.SelectedEditColor({ color }),
                    ),
                    iconPicker(h, model.editIcon, icon =>
                      ListDetailMessage.SelectedEditIcon({ icon }),
                    ),
                  ),
                  h.div.class('grid gap-3 sm:grid-cols-3').children(
                    segmentedField(h, {
                      key: 'list-sort',
                      label: 'مرتب‌سازی',
                      value: model.editSort,
                      items: SORT_OPTIONS,
                      disabled: model.isSaving,
                      onPick: sort =>
                        ListDetailMessage.SelectedEditSort({
                          sort: Option.getOrElse(asSort(sort), () => 'manual'),
                        }),
                    }),
                    segmentedField(h, {
                      key: 'list-placement',
                      label: 'جای موارد تیک‌خورده',
                      value: model.editPlacement,
                      items: PLACEMENT_OPTIONS,
                      disabled: model.isSaving,
                      onPick: placement =>
                        ListDetailMessage.SelectedEditPlacement({
                          placement: Option.getOrElse(
                            asPlacement(placement),
                            () => 'bottom',
                          ),
                        }),
                    }),
                    segmentedField(h, {
                      key: 'list-visibility',
                      label: 'دسترسی',
                      value: model.editVisibility,
                      items: VISIBILITY_OPTIONS,
                      disabled: model.isSaving || !isOwner,
                      onPick: visibility =>
                        ListDetailMessage.SelectedEditVisibility({
                          visibility: Option.getOrElse(
                            asVisibility(visibility),
                            () => 'shared',
                          ),
                        }),
                    }),
                  ),
                  InlineAlert(h, Option.getOrUndefined(model.maybeEditError)),
                  h.div.class('flex justify-end gap-2').children(
                    Button(h, {
                      element: dialog.close(h.button.class('btn btn-ghost')),
                    }).children('انصراف'),
                    actionButton(h, {
                      type: 'submit',
                      loading: model.isSaving,
                      disabled: model.editTitle.trim() === '',
                    }).children('ذخیره‌ی فهرست'),
                  ),
                ),
            ),
          ),
        ),
      ),
  })

const editItemDialog = (h: Html.H<ListDetailMessage>, model: ListDetailModel) =>
  Option.match(model.maybeEditingItem, {
    onNone: () => undefined,
    onSome: editor =>
      Dialog(h, {
        key: 'list-item-edit-dialog',
        props: { open: true },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => ListDetailMessage.RequestedCloseEditItem(),
          Settled: () => undefined,
        },
        view: dialog =>
          h.div.children(
            dialog.portal(h.div)?.children(
              dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
                dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
                  dialog
                    .title(h.h2.class('m-0 text-lg font-bold'))
                    .children('ویرایش مورد'),
                  h.form
                    .class('grid gap-3')
                    .on('submit', ListDetailMessage.SubmittedUpdateItem())
                    .children(
                      textField(h, {
                        key: `list-item-name-${editor.itemId}`,
                        id: 'list-item-name',
                        label: 'نام مورد',
                        value: editor.name,
                        disabled: model.isUpdatingItem,
                        required: true,
                        onUpdate: value =>
                          ListDetailMessage.UpdatedItemName({ value }),
                      }),
                      h.div.class('flex justify-end gap-2').children(
                        Button(h, {
                          element: dialog.close(
                            h.button.class('btn btn-ghost'),
                          ),
                        }).children('انصراف'),
                        actionButton(h, {
                          type: 'submit',
                          loading: model.isUpdatingItem,
                          disabled: editor.name.trim() === '',
                        }).children('ذخیره‌ی مورد'),
                      ),
                    ),
                ),
              ),
            ),
          ),
      }),
  })

const itemMenu = (
  h: Html.H<ListDetailMessage>,
  model: ListDetailModel,
  item: ListItemRow,
  isManual: boolean,
  manualIds: ReadonlyArray<string>,
  items: ReadonlyArray<ListItemRow>,
) => {
  const manualIndex = manualIds.indexOf(item.id)

  const reorderMessage = (direction: -1 | 1) => {
    const orderedIds = movedOrder(items, item.id, direction)

    const unchanged = orderedIds.every((id, index) => id === manualIds[index])

    return unchanged
      ? undefined
      : ListDetailMessage.ReorderedItems({ orderedIds })
  }

  const onPick = (value: string): ListDetailMessage | undefined => {
    if (value === 'up') {
      return reorderMessage(-1)
    }

    if (value === 'down') {
      return reorderMessage(1)
    }

    if (value === 'edit') {
      return ListDetailMessage.RequestedEditItem({
        itemId: item.id,
        name: item.name,
      })
    }

    if (value === 'delete') {
      return ListDetailMessage.ClickedDeleteItem({
        itemId: item.id,
        name: item.name,
      })
    }

    return undefined
  }

  const actions = ITEM_ACTIONS.map(action => {
    if (action.value === 'up') {
      return { ...action, disabled: !isManual || manualIndex <= 0 }
    }

    if (action.value === 'down') {
      return {
        ...action,
        disabled:
          !isManual ||
          manualIndex === -1 ||
          manualIndex >= manualIds.length - 1,
      }
    }

    return action
  })

  return Menu(h, {
    key: `${item.id}-actions`,
    props: {
      open: Option.contains(model.maybeItemMenu, item.id),
      items: actions,
      modal: false,
    },
    onEmit: {
      RequestedOpen: () =>
        ListDetailMessage.RequestedOpenItemMenu({ itemId: item.id }),
      RequestedClose: () => ListDetailMessage.RequestedCloseItemMenu(),
      Picked: ({ value }) => onPick(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: menu =>
      h.div.class('flex-none').children(
        menu
          .trigger({
            element: h.button.class('btn btn-ghost btn-sm btn-square'),
          })
          .attr('aria-label', `دستورهای ${item.name}`)
          .children('⋮'),
        menu.positioner(h.div).children(
          menu.popup(h.div.class('float-card w-44 p-1')).children(
            actions.map(action =>
              menu
                .item({
                  element: h.div.class('menu-option'),
                  value: action.value,
                })
                .children(action.label),
            ),
          ),
        ),
      ),
  })
}

const itemRow = (
  h: Html.H<ListDetailMessage>,
  model: ListDetailModel,
  item: ListItemRow,
  isManual: boolean,
  isPending: boolean,
  maybeUserId: Option.Option<string>,
  manualIds: ReadonlyArray<string>,
  items: ReadonlyArray<ListItemRow>,
) =>
  h.li
    .key(item.id)
    .class(
      'flex min-w-0 items-start gap-2.5 px-4 py-3 transition-colors hover:bg-base-content/[0.03]',
    )
    .children(
      Checkbox(h, {
        key: `${item.id}-check`,
        props: { checked: item.done },
        onEmit: {
          Toggled: ({ checked }) =>
            ListDetailMessage.ClickedToggleItem({
              itemId: item.id,
              name: item.name,
              checked,
              wasDone: item.done,
              maybeCheckedAt: Option.fromNullishOr(item.checkedAt),
            }),
        },
        view: checkbox =>
          checkbox
            .root(
              h.button
                .class(
                  'relative grid size-6 flex-none place-items-center rounded-full border-[1.5px] border-base-300 bg-base-100 text-[0.72rem] text-transparent transition-colors aria-checked:border-secondary aria-checked:bg-secondary aria-checked:text-secondary-content',
                )
                .attr('aria-label', `تیک ${item.name}`),
            )
            .children(checkbox.indicator(h.span).children('✓')),
      }),
      h.div
        .class('grid min-w-0 flex-1 gap-0.5')
        .children(
          h.span
            .class(
              item.done
                ? 'min-w-0 break-words leading-7 text-base-content/70 line-through'
                : 'min-w-0 break-words leading-7',
            )
            .children(item.name),
          h.div
            .class(
              'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[0.72rem] text-base-content/70',
            )
            .children(
              isPending
                ? h.span.class('text-warning').children('در انتظار ارسال')
                : undefined,
              item.done ? h.span.children('انجام‌شده') : undefined,
              item.hasSyncError
                ? h.span.class('text-error').children('خطا در همگام‌سازی')
                : undefined,
              writtenByOther(item.lastWriterId, maybeUserId, item.version)
                ? h.span.children(UPDATED_BY_OTHER_LABEL)
                : undefined,
            ),
        ),
      itemMenu(h, model, item, isManual, manualIds, items),
      actionButton(h, {
        onClick: ListDetailMessage.ClickedDeleteItem({
          itemId: item.id,
          name: item.name,
        }),
        size: 'sm',
        variant: 'error',
        ariaLabel: `حذف ${item.name}`,
      }).children('حذف'),
    )

const progressBar = (
  h: Html.H<ListDetailMessage>,
  total: number,
  done: number,
) =>
  Progress(h, {
    props: { value: done, max: total === 0 ? 1 : total },
    view: progress =>
      progress
        .root(h.div.class('grid gap-1'))
        .children(
          h.div
            .class('flex items-center justify-between text-xs')
            .children(
              progress
                .label(h.span.class('text-base-content/70'))
                .children('پیشرفت'),
              progress
                .value(h.span.class('text-base-content/70'))
                .children(
                  `${localizeDigits(done)} از ${localizeDigits(total)}`,
                ),
            ),
          progress
            .track(
              h.div.class('h-1.5 overflow-hidden rounded-full bg-base-300'),
            )
            .children(
              progress.indicator(h.div.class('h-full rounded-full bg-primary')),
            ),
        ),
  })

const backLink = (h: Html.H<ListDetailMessage>) =>
  h.a
    .attr('href', AppRoute.Lists.href())
    .class(
      'inline-flex min-h-10 flex-none items-center rounded-full border border-base-300 bg-base-100 px-3 py-0.5 text-[0.78rem] text-base-content/70 transition-colors hover:border-primary hover:text-primary sm:min-h-8',
    )
    .children('→ همه‌ی فهرست‌ها')

const detailBody = (
  h: Html.H<ListDetailMessage>,
  model: ListDetailModel,
  snapshot: SyncSnapshot,
  list: ListRow,
) => {
  const items = listItemsFor(snapshot.mirror.listItems, list.id)

  const itemsView = buildListItemsView(list, items)

  const manualIds = manualOrder(items)

  const pendingListIds = pendingIdsOf('list', snapshot.pendingKeys)

  const pendingItemIds = pendingIdsOf('listItem', snapshot.pendingKeys)

  const pendingItemSet = new Set(pendingItemIds)

  const maybeUserId = snapshot.maybeUserId

  const isOwner = Option.exists(maybeUserId, userId => userId === list.ownerId)

  const isPending =
    Array.contains(pendingListIds, list.id) ||
    Array.some(items, item => pendingItemSet.has(item.id))

  const hasSyncError =
    list.hasSyncError || Array.some(items, item => item.hasSyncError)

  return h.div.class('grid min-w-0 gap-4').children(
    PageHeader(h, {
      title: list.title,
      subtitle: `${localizeDigits(itemsView.total)} مورد · ${localizeDigits(
        itemsView.doneCount,
      )} انجام‌شده${list.visibility === 'private' ? ' · خصوصی' : ''}`,
      actions: h.div.class('flex flex-wrap items-center gap-1.5').children(
        actionButton(h, {
          size: 'sm',
          variant: 'soft',
          onClick: ListDetailMessage.RequestedOpenEdit({
            title: list.title,
            color: list.color,
            icon: list.icon,
            sort: list.sort,
            checkedPlacement: list.checkedPlacement,
            visibility: list.visibility,
          }),
        }).children('ویرایش فهرست'),
        actionButton(h, {
          size: 'sm',
          variant: 'error',
          disabled: model.isDeletingList,
          onClick: ListDetailMessage.ClickedDeleteList({
            listId: list.id,
            title: list.title,
            itemIds: Array.map(items, item => item.id),
          }),
        }).children('حذف فهرست'),
      ),
    }),
    progressBar(h, itemsView.total, itemsView.doneCount),
    h.div
      .class(
        'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[0.72rem] text-base-content/70',
      )
      .attr('aria-live', 'polite')
      .children(
        isPending
          ? h.span.class('text-warning').children('در انتظار ارسال')
          : undefined,
        hasSyncError
          ? h.span.class('text-error').children('خطا در همگام‌سازی')
          : undefined,
        writtenByOther(list.lastWriterId, maybeUserId, list.version)
          ? h.span.children(UPDATED_BY_OTHER_LABEL)
          : undefined,
      ),
    InlineAlert(h, Option.getOrUndefined(model.maybeDetailError)),
    h.section
      .class('panel grid grid-cols-1 gap-2 p-4 sm:p-5')
      .attr('aria-labelledby', 'lists-entry-title')
      .children(
        h.h2
          .class('m-0 text-lg font-bold')
          .attr('id', 'lists-entry-title')
          .children('افزودن مورد'),
        h.form
          .class('flex min-w-0 items-center gap-2')
          .on(
            'submit',
            ListDetailMessage.SubmittedAddItem({
              order: nextItemOrder(items),
            }),
          )
          .children(
            textField(h, {
              key: 'lists-item-draft',
              id: 'lists-item-draft',
              label: 'نام مورد تازه',
              value: model.itemDraft,
              placeholder: 'مورد تازه… (Enter برای مورد بعد)',
              autoComplete: 'off',
              disabled: model.isAddingItem,
              class: 'min-w-0 flex-1',
              onUpdate: value => ListDetailMessage.UpdatedItemDraft({ value }),
            }),
            actionButton(h, {
              type: 'submit',
              loading: model.isAddingItem,
              disabled: model.itemDraft.trim() === '',
            }).children('افزودن'),
          ),
        h.p
          .class('soft-note m-0')
          .children(
            'تایپ کنید و Enter بزنید؛ نشانگر در همین کادر می‌ماند تا مورد بعدی را بنویسید.',
          ),
      ),
    itemsView.visible.length === 0
      ? EmptyState(h, 'هنوز موردی ندارد. اولین مورد را از کادر بالا اضافه کنید.')
      : h.div.class('grid gap-2').children(
          h.ul
            .class(
              'panel m-0 list-none divide-y divide-base-300 overflow-hidden p-0',
            )
            .attr('aria-label', 'موارد فهرست')
            .children(
              itemsView.visible.map(item =>
                itemRow(
                  h,
                  model,
                  item,
                  list.sort === 'manual',
                  pendingItemSet.has(item.id),
                  maybeUserId,
                  manualIds,
                  items,
                ),
              ),
            ),
          list.sort === 'manual'
            ? h.p
                .class('soft-note m-0')
                .children(
                  'برای جابه‌جایی دستی، از منوی هر مورد بالا یا پایین را بزنید.',
                )
            : undefined,
        ),
    editListDialog(h, model, isOwner),
    editItemDialog(h, model),
    deleteListDialog(
      h,
      Option.getOrUndefined(model.maybePendingDelete),
      ListDetailMessage.RequestedCloseDelete(),
      ListDetailMessage.ConfirmedDeleteList(),
    ),
    h.p
      .class('sr-only')
      .attr('role', 'status')
      .attr('aria-live', 'polite')
      .children(model.announcement),
  )
}

const listDetailView = (
  h: Html.H<ListDetailMessage>,
  model: ListDetailModel,
  snapshot: SyncSnapshot,
  listId: string,
) => {
  const maybeList = findListRow(snapshot.mirror.lists, listId)

  return h.div.class('page-wrap grid gap-4').children(
    h.h1.class('sr-only').children('فهرست'),
    h.div.class('flex flex-wrap gap-1.5').children(backLink(h)),
    Option.match(maybeList, {
      onNone: () =>
        snapshot.hasSyncedOnce
          ? loadingState(h, 'این فهرست پیدا نشد یا حذف شده است.')
          : loadingState(h, 'در حال آماده‌سازی فهرست…'),
      onSome: list => detailBody(h, model, snapshot, list),
    }),
  )
}

// ── Boards ────────────────────────────────────────────────────────────────

const ListsModel = Schema.Struct({
  indexTitle: Schema.String,
  indexColor: Schema.String,
  indexIcon: Schema.String,
  indexVisibility: ListVisibility,
  isCreateOpen: Schema.Boolean,
  isCreating: Schema.Boolean,
  isDeletingList: Schema.Boolean,
  maybeError: Schema.Option(Schema.String),
  maybePendingDelete: Schema.Option(PendingDelete),
  announcement: Schema.String,
})

type ListsModel = typeof ListsModel.Type

const ListDetailModel = Schema.Struct({
  isEditOpen: Schema.Boolean,
  isSaving: Schema.Boolean,
  editTitle: Schema.String,
  editColor: Schema.String,
  editIcon: Schema.String,
  editSort: ListSort,
  editPlacement: CheckedPlacement,
  editVisibility: ListVisibility,
  maybeEditError: Schema.Option(Schema.String),
  itemDraft: Schema.String,
  isAddingItem: Schema.Boolean,
  maybeItemMenu: Schema.Option(Schema.String),
  maybeEditingItem: Schema.Option(ItemEditor),
  isUpdatingItem: Schema.Boolean,
  isDeletingList: Schema.Boolean,
  maybePendingDelete: Schema.Option(PendingDelete),
  maybeDetailError: Schema.Option(Schema.String),
  announcement: Schema.String,
})

type ListDetailModel = typeof ListDetailModel.Type

const ListsPageDef = Html.component({
  name: 'ListsPage',
  model: ListsModel,
  message: ListsMessage,
  events: ListsEvents,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
  },
})

const ListPageDef = Html.component({
  name: 'ListPage',
  props: Schema.Struct({ listId: Schema.String }),
  model: ListDetailModel,
  message: ListDetailMessage,
  events: ListEvents,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
  },
})

export const ListsPageNoDeps = ListsPageDef.make({
  init: () => ({
    indexTitle: '',
    indexColor: COLOR_CHOICES[0] ?? '',
    indexIcon: ICON_CHOICES[0] ?? '',
    indexVisibility: 'shared',
    isCreateOpen: false,
    isCreating: false,
    isDeletingList: false,
    maybeError: Option.none(),
    maybePendingDelete: Option.none(),
    announcement: '',
  }),

  update: {
    RequestedOpenCreate: $ =>
      $.evolve({
        isCreateOpen: true,
        indexTitle: '',
        indexColor: COLOR_CHOICES[0] ?? '',
        indexIcon: ICON_CHOICES[0] ?? '',
        indexVisibility: 'shared',
        maybeError: Option.none(),
      }),

    RequestedCloseCreate: $ => $.evolve({ isCreateOpen: false }),

    UpdatedIndexTitle: ($, { value }) => $.evolve({ indexTitle: value }),

    SelectedIndexColor: ($, { color }) =>
      Array.contains(COLOR_CHOICES, color)
        ? $.evolve({ indexColor: color })
        : $.model,

    SelectedIndexIcon: ($, { icon }) =>
      Array.contains(ICON_CHOICES, icon)
        ? $.evolve({ indexIcon: icon })
        : $.model,

    ToggledIndexVisibility: ($, { isPrivate }) =>
      $.evolve({ indexVisibility: isPrivate ? 'private' : 'shared' }),

    SubmittedCreateList: $ => {
      const title = $.model.indexTitle.trim()

      if ($.model.isCreating || title === '') {
        return $.model
      }

      return $.evolve({
        isCreating: true,
        maybeError: Option.none(),
      }).run(
        CreateList.make({
          title,
          color: $.model.indexColor,
          icon: $.model.indexIcon,
          sort: 'manual',
          checkedPlacement: 'bottom',
          visibility: $.model.indexVisibility,
        }),
      )
    },

    CompletedCreateList: ($, { listId, title }) =>
      $.evolve({
        isCreating: false,
        isCreateOpen: false,
        indexTitle: '',
        maybeError: Option.none(),
        announcement: `فهرست تازه: ${title}`,
      }).emit(ListsEvents.CreatedList({ listId })),

    FailedCreateList: ($, { message }) =>
      $.evolve({ isCreating: false, maybeError: Option.some(message) }),

    ClickedDeleteList: ($, { listId, title, itemIds }) =>
      $.evolve({
        maybePendingDelete: Option.some({
          listId,
          title,
          itemIds,
          scope: 'index',
        }),
      }),

    RequestedCloseDelete: $ => $.evolve({ maybePendingDelete: Option.none() }),

    ConfirmedDeleteList: $ =>
      Option.match($.model.maybePendingDelete, {
        onNone: () => $.model,
        onSome: pending =>
          $.evolve({
            maybePendingDelete: Option.none(),
            isDeletingList: true,
            maybeError: Option.none(),
          }).run(
            DeleteList.make({
              listId: pending.listId,
              itemIds: pending.itemIds,
            }),
          ),
      }),

    CompletedDeleteList: ($, { listId }) =>
      $.evolve({
        isDeletingList: false,
        announcement: 'فهرست حذف شد',
      }).emit(ListsEvents.DeletedList({ listId })),

    FailedDeleteList: ($, { message }) =>
      $.evolve({
        isDeletingList: false,
        maybeError: Option.some(message),
      }),
  },

  head: () => [Head.title('فهرست‌ها | تالی')],

  view: (h, model) =>
    AsyncResult.match(h.queries.mirror, {
      onInitial: () => loadingState(h, 'در حال خواندن فهرست‌ها…'),
      onFailure: () => failureState(h, 'ارتباط با حافظه‌ی محلی قطع شد.'),
      onSuccess: ({ value }) => {
        if (value.status === 'failed') {
          return failureState(h, Option.getOrUndefined(value.maybeError))
        }

        if (value.status !== 'ready') {
          return loadingState(h, 'در حال آماده‌سازی…')
        }

        return listsIndexView(h, model, value)
      },
    }),
})

export const ListPageNoDeps = ListPageDef.make({
  init: () => ({
    isEditOpen: false,
    isSaving: false,
    editTitle: '',
    editColor: COLOR_CHOICES[0] ?? '',
    editIcon: ICON_CHOICES[0] ?? '',
    editSort: 'manual',
    editPlacement: 'bottom',
    editVisibility: 'shared',
    maybeEditError: Option.none(),
    itemDraft: '',
    isAddingItem: false,
    maybeItemMenu: Option.none(),
    maybeEditingItem: Option.none(),
    isUpdatingItem: false,
    isDeletingList: false,
    maybePendingDelete: Option.none(),
    maybeDetailError: Option.none(),
    announcement: '',
  }),

  update: {
    RequestedOpenEdit: (
      $,
      { title, color, icon, sort, checkedPlacement, visibility },
    ) =>
      $.evolve({
        isEditOpen: true,
        editTitle: title,
        editColor: color ?? COLOR_CHOICES[0] ?? '',
        editIcon: icon ?? ICON_CHOICES[0] ?? '',
        editSort: sort,
        editPlacement: checkedPlacement,
        editVisibility: visibility,
        maybeEditError: Option.none(),
      }),

    RequestedCloseEdit: $ =>
      $.evolve({ isEditOpen: false, maybeEditError: Option.none() }),

    UpdatedEditTitle: ($, { value }) => $.evolve({ editTitle: value }),

    SelectedEditColor: ($, { color }) =>
      Array.contains(COLOR_CHOICES, color)
        ? $.evolve({ editColor: color })
        : $.model,

    SelectedEditIcon: ($, { icon }) =>
      Array.contains(ICON_CHOICES, icon)
        ? $.evolve({ editIcon: icon })
        : $.model,

    SelectedEditSort: ($, { sort }) => $.evolve({ editSort: sort }),

    SelectedEditPlacement: ($, { placement }) =>
      $.evolve({ editPlacement: placement }),

    SelectedEditVisibility: ($, { visibility }) =>
      $.evolve({ editVisibility: visibility }),

    SubmittedSaveList: $ => {
      const title = $.model.editTitle.trim()

      if ($.model.isSaving || title === '') {
        return $.model
      }

      return $.evolve({
        isSaving: true,
        maybeEditError: Option.none(),
      }).run(
        SaveList.make({
          listId: $.props.listId,
          title,
          color: $.model.editColor,
          icon: $.model.editIcon,
          sort: $.model.editSort,
          checkedPlacement: $.model.editPlacement,
          visibility: $.model.editVisibility,
        }),
      )
    },

    CompletedSaveList: ($, { title }) =>
      $.evolve({
        isSaving: false,
        isEditOpen: false,
        maybeEditError: Option.none(),
        maybeDetailError: Option.none(),
        announcement: `فهرست به‌روز شد: ${title}`,
      }),

    FailedSaveList: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeEditError: Option.some(message),
        maybeDetailError: Option.some(message),
      }),

    ClickedDeleteList: ($, { listId, title, itemIds }) =>
      $.evolve({
        maybePendingDelete: Option.some({
          listId,
          title,
          itemIds,
          scope: 'detail',
        }),
        maybeItemMenu: Option.none(),
      }),

    RequestedCloseDelete: $ => $.evolve({ maybePendingDelete: Option.none() }),

    ConfirmedDeleteList: $ =>
      Option.match($.model.maybePendingDelete, {
        onNone: () => $.model,
        onSome: pending =>
          $.evolve({
            maybePendingDelete: Option.none(),
            isDeletingList: true,
            maybeDetailError: Option.none(),
          }).run(
            RemoveList.make({
              listId: pending.listId,
              itemIds: pending.itemIds,
            }),
          ),
      }),

    CompletedDeleteList: ($, { listId }) =>
      $.evolve({
        isDeletingList: false,
        announcement: 'فهرست حذف شد',
      }).emit(ListEvents.DeletedList({ listId })),

    FailedDeleteList: ($, { message }) =>
      $.evolve({
        isDeletingList: false,
        maybeDetailError: Option.some(message),
      }),

    UpdatedItemDraft: ($, { value }) => $.evolve({ itemDraft: value }),

    SubmittedAddItem: ($, { order }) => {
      const name = $.model.itemDraft.trim()

      if ($.model.isAddingItem || name === '') {
        return $.model
      }

      return $.evolve({
        isAddingItem: true,
        maybeDetailError: Option.none(),
      }).run(CreateItem.make({ listId: $.props.listId, name, order }))
    },

    CompletedCreateItem: ($, { name }) =>
      $.evolve({
        isAddingItem: false,
        itemDraft: $.model.itemDraft.trim() === name ? '' : $.model.itemDraft,
        maybeDetailError: Option.none(),
        announcement: `مورد تازه: ${name}`,
      }),

    FailedCreateItem: ($, { message }) =>
      $.evolve({
        isAddingItem: false,
        maybeDetailError: Option.some(message),
      }),

    ClickedToggleItem: (
      $,
      { itemId, name, checked, wasDone, maybeCheckedAt },
    ) =>
      $.evolve({ maybeDetailError: Option.none() }).run(
        SetItemChecked.make({
          itemId,
          name,
          checked,
          wasDone,
          maybeCheckedAt,
        }),
      ),

    CompletedSetItemChecked: ($, { name, checked }) =>
      $.evolve({
        maybeDetailError: Option.none(),
        announcement: checked ? `تیک خورد: ${name}` : `تیک برداشته شد: ${name}`,
      }),

    FailedSetItemChecked: ($, { message }) =>
      $.evolve({ maybeDetailError: Option.some(message) }),

    RequestedOpenItemMenu: ($, { itemId }) =>
      $.evolve({ maybeItemMenu: Option.some(itemId) }),

    RequestedCloseItemMenu: $ => $.evolve({ maybeItemMenu: Option.none() }),

    RequestedEditItem: ($, { itemId, name }) =>
      $.evolve({
        maybeItemMenu: Option.none(),
        maybeEditingItem: Option.some({ itemId, name }),
      }),

    RequestedCloseEditItem: $ => $.evolve({ maybeEditingItem: Option.none() }),

    UpdatedItemName: ($, { value }) =>
      Option.match($.model.maybeEditingItem, {
        onNone: () => $.model,
        onSome: editor =>
          $.evolve({
            maybeEditingItem: Option.some({ ...editor, name: value }),
          }),
      }),

    SubmittedUpdateItem: $ =>
      Option.match($.model.maybeEditingItem, {
        onNone: () => $.model,
        onSome: editor => {
          const name = editor.name.trim()

          if ($.model.isUpdatingItem || name === '') {
            return $.model
          }

          return $.evolve({
            isUpdatingItem: true,
            maybeDetailError: Option.none(),
          }).run(UpdateItem.make({ itemId: editor.itemId, name }))
        },
      }),

    CompletedUpdateItem: ($, { name }) =>
      $.evolve({
        isUpdatingItem: false,
        maybeEditingItem: Option.none(),
        maybeDetailError: Option.none(),
        announcement: `مورد به‌روز شد: ${name}`,
      }),

    FailedUpdateItem: ($, { message }) =>
      $.evolve({
        isUpdatingItem: false,
        maybeDetailError: Option.some(message),
      }),

    ClickedDeleteItem: ($, { itemId, name }) =>
      $.evolve({
        maybeItemMenu: Option.none(),
        maybeDetailError: Option.none(),
      }).run(DeleteItem.make({ itemId, name })),

    CompletedDeleteItem: ($, { name }) =>
      $.evolve({
        maybeDetailError: Option.none(),
        announcement: `مورد حذف شد: ${name}`,
      }),

    FailedDeleteItem: ($, { message }) =>
      $.evolve({ maybeDetailError: Option.some(message) }),

    ReorderedItems: ($, { orderedIds }) =>
      $.evolve({ maybeDetailError: Option.none() }).run(
        ReorderItems.make({ listId: $.props.listId, orderedIds }),
      ),

    CompletedReorderItems: $ =>
      $.evolve({
        maybeDetailError: Option.none(),
        announcement: 'ترتیب موارد به‌روز شد',
      }),

    FailedReorderItems: ($, { message }) =>
      $.evolve({ maybeDetailError: Option.some(message) }),
  },

  head: () => [Head.title('فهرست | تالی')],

  view: (h, model) =>
    AsyncResult.match(h.queries.mirror, {
      onInitial: () => loadingState(h, 'در حال آماده‌سازی فهرست…'),
      onFailure: () => failureState(h, 'ارتباط با حافظه‌ی محلی قطع شد.'),
      onSuccess: ({ value }) => {
        if (value.status === 'failed') {
          return failureState(h, Option.getOrUndefined(value.maybeError))
        }

        if (value.status !== 'ready') {
          return loadingState(h, 'در حال آماده‌سازی فهرست…')
        }

        return listDetailView(h, model, value, h.props.listId)
      },
    }),
})

export const ListsPage = ListsPageNoDeps.pipe(
  Component.provide([MirrorQuery.layer, CreateList.layer, DeleteList.layer]),
)

export const ListPage = ListPageNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    SaveList.layer,
    RemoveList.layer,
    CreateItem.layer,
    SetItemChecked.layer,
    UpdateItem.layer,
    DeleteItem.layer,
    ReorderItems.layer,
  ]),
)
