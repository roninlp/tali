import { Match, Option, Schema } from 'effect'
import { type Html, HtmlKeyboard } from 'effect/ui/html'
import { Select, Form, Input } from 'effect/ui/kit'

import { entityKey, localizeDigits } from '@tali/domain'

import {
  type CaptureKind,
  type CaptureReceipt,
  expenseCategories,
} from '../../lib/quick-capture'
import { type MirrorSnapshot } from '../../mirror'
import { shiftLocalDate, PRIORITY_CHOICES } from '../../page/tasks-model'
import { formatTodayHeading } from '../../page/today-model'
import type { SyncSnapshot } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from './button'
import {
  type CaptureModel,
  type CaptureProps,
  EntryRef,
  Message,
  NoteRef,
  type Selector,
} from './capture-state'
import { InlineAlert } from './feedback'
import { textField } from './field'
import {
  calendarIcon,
  checkIcon,
  chevronDownIcon,
  plusIcon,
  notesIcon,
  tasksIcon,
  shoppingIcon,
  walletIcon,
  lockIcon,
} from './icons'
import { JalaliPicker } from './picker'
import { selectPlacement } from './popup'
import { dueShortcuts } from './quick-entry'

type H = Html.H<Message>

const modes: ReadonlyArray<CaptureKind> = [
  'task',
  'listItem',
  'budgetTransaction',
  'note',
]

const labels = {
  task: 'کار',
  listItem: 'خرید',
  budgetTransaction: 'هزینه',
  note: 'یادداشت',
}

const modeIcons = {
  task: tasksIcon,
  listItem: shoppingIcon,
  budgetTransaction: walletIcon,
  note: notesIcon,
}

const prompts = {
  task: 'چه کاری؟',
  listItem: 'چه چیزی بخریم؟',
  budgetTransaction: 'مبلغ به تومان',
  note: 'متن یادداشت',
}

const choice = (
  h: H,
  model: CaptureModel,
  key: Selector,
  label: string,
  value: string,
  items: ReadonlyArray<{ value: string; label: string }>,
  pick: (value: string) => Message,
) =>
  Select(h, {
    key,
    props: { ...selectPlacement, open: model.select === key, value, items },
    onEmit: {
      RequestedOpen: () => Message.RequestedSelect({ select: key }),
      RequestedClose: () => Message.RequestedSelect({ select: null }),
      Picked: ({ value }) => pick(Schema.is(Schema.String)(value) ? value : ''),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class('min-w-0 max-w-full').children(
        select
          .trigger(
            h.button
              .attr('type', 'button')
              .attr('aria-label', label)
              .class('listbox-trigger text-sm @max-[14rem]/capture:px-1'),
          )
          .children(
            h.span
              .class('min-w-0 truncate')
              .children(
                items.find(item => item.value === value)?.label ?? label,
              ),
            select.icon(h.span).children(chevronDownIcon(h, 'size-4')),
          ),
        select.positioner(h.div).children(
          select
            .popup(h.div)
            .class('select-panel')
            .children(
              items.map(item =>
                select
                  .item({ element: h.div, value: item.value })
                  .class('menu-option')
                  .children(
                    select
                      .itemText(
                        h.div.class('min-w-0 whitespace-normal wrap-anywhere'),
                      )
                      .children(item.label),
                    select
                      .itemIndicator({ element: h.span, value: item.value })
                      ?.children(checkIcon(h, 'size-4')),
                  ),
              ),
            ),
        ),
      ),
  })

const audience = (visibility: string) =>
  visibility === 'private' ? 'خصوصی' : 'مشترک با خانه'

const dateLabel = (date: string, props: CaptureProps) =>
  date === props.today
    ? 'امروز'
    : date === shiftLocalDate(props.today, 1)
      ? 'فردا'
      : date === ''
        ? 'بدون تاریخ'
        : formatTodayHeading(date, props.preferences.digits)

const taskOptions = (
  h: H,
  model: CaptureModel,
  props: CaptureProps,
  mirror: MirrorSnapshot,
) => {
  const draft = model.drafts.task
  const due = draft.day ?? props.selectedDay ?? props.today

  return h.div.class('grid min-w-0 grid-cols-1 gap-1').children(
    h.div
      .class(
        'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 text-sm leading-5 text-base-content/75',
      )
      .children(
        h.span
          .class('inline-flex min-w-0 items-center gap-1.5 ps-1 text-[0.83rem]')
          .children(
            draft.visibility === 'private'
              ? lockIcon(h, 'size-4 shrink-0')
              : calendarIcon(h, 'size-4 shrink-0'),
            dateLabel(due, props),
            draft.time
              ? ' · ' + localizeDigits(draft.time, props.preferences.digits)
              : '',
            ' · ',
            audience(draft.visibility),
          ),
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          class: 'min-h-11',
          onClick: Message.ToggledDetails(),
        })
          .attr('aria-expanded', model.details ? 'true' : 'false')
          .children(
            'جزئیات',
            chevronDownIcon(h, model.details ? 'size-4 rotate-180' : 'size-4'),
          ),
      ),
    model.details
      ? h.div
          .class('grid min-w-0 gap-2 border-t border-base-300 pt-2')
          .children(
            dueShortcuts(h, {
              choices: [
                { label: 'امروز', value: props.today },
                { label: 'فردا', value: shiftLocalDate(props.today, 1) },
                { label: 'بدون تاریخ', value: '' },
              ],
              due,
              onPick: day =>
                Message.UpdatedTask({
                  draft: { ...draft, day, time: day ? draft.time : '' },
                }),
              onOpen: Message.RequestedPicker({ picker: 'due' }),
            }),
            h.div
              .class(
                'grid grid-cols-2 gap-1 @min-[24rem]/capture:grid-cols-[8rem_7rem_minmax(0,1fr)] @max-[24rem]/capture:[&>div]:col-span-2 [&_.listbox-trigger]:w-full',
              )
              .children(
                actionButton(h, {
                  variant: 'outline',
                  class: 'min-h-11 px-2',
                  disabled: !due,
                  onClick: Message.RequestedPicker({ picker: 'time' }),
                }).children(
                  draft.time
                    ? localizeDigits(draft.time, props.preferences.digits)
                    : 'افزودن ساعت',
                ),
                actionButton(h, {
                  variant: 'outline',
                  class: 'min-h-11 px-2',
                  onClick: Message.UpdatedTask({
                    draft: {
                      ...draft,
                      visibility:
                        draft.visibility === 'shared' ? 'private' : 'shared',
                    },
                  }),
                })
                  .attr(
                    'aria-pressed',
                    draft.visibility === 'private' ? 'true' : 'false',
                  )
                  .children(
                    'خصوصی',
                    draft.visibility === 'private'
                      ? checkIcon(h, 'size-4')
                      : undefined,
                  ),
                mirror.projects.length
                  ? choice(
                      h,
                      model,
                      'project',
                      'پروژه',
                      draft.projectId,
                      [
                        { value: '', label: 'بدون پروژه' },
                        ...mirror.projects.map(row => ({
                          value: row.id,
                          label: row.title,
                        })),
                      ],
                      projectId =>
                        Message.UpdatedTask({ draft: { ...draft, projectId } }),
                    )
                  : undefined,
              ),
            h.div
              .attr('role', 'group')
              .attr('aria-label', 'اولویت')
              .class('entry-dates flex flex-wrap items-center gap-1 text-sm')
              .children(
                'اولویت',
                PRIORITY_CHOICES.map(item =>
                  h.button
                    .attr('type', 'button')
                    .attr(
                      'aria-pressed',
                      draft.priority === item.value ? 'true' : 'false',
                    )
                    .on(
                      'click',
                      Message.UpdatedTask({
                        draft: { ...draft, priority: item.value },
                      }),
                    )
                    .children(item.label),
                ),
              ),
            props.initialText === undefined
              ? h.div
                  .class(
                    'flex flex-wrap items-center gap-x-5 text-sm text-primary',
                  )
                  .children(
                    h.a
                      .attr(
                        'href',
                        AppRoute.Calendar.href() +
                          '?date=' +
                          encodeURIComponent(props.selectedDay ?? props.today),
                      )
                      .class('inline-flex min-h-11 items-center')
                      .children('رویداد در تقویم'),
                    h.a
                      .attr('href', AppRoute.Capture.href())
                      .class('inline-flex min-h-11 items-center')
                      .children('ثبت چند مورد از متن'),
                  )
              : undefined,
          )
      : undefined,
  )
}

const setup = (h: H, model: CaptureModel) => {
  const list = model.kind === 'listItem'
  const { listItem, budgetTransaction } = model.drafts
  const name = list ? listItem.listTitle : budgetTransaction.categoryName
  const label = list ? 'نام فهرست' : 'نام دستهٔ هزینه'

  return h.div
    .class('grid min-w-0 gap-1 rounded-xl bg-base-200/60 p-2')
    .children(
      textField(h, {
        key: 'destination',
        value: name,
        label,
        disabled: model.savingDestination,
        onUpdate: value =>
          list
            ? Message.UpdatedList({ draft: { ...listItem, listTitle: value } })
            : Message.UpdatedExpense({
                draft: { ...budgetTransaction, categoryName: value },
              }),
      }),
      h.div
        .class('flex flex-wrap items-center justify-between gap-2 text-sm')
        .children(
          list
            ? actionButton(h, {
                variant: 'ghost',
                onClick: Message.UpdatedList({
                  draft: {
                    ...listItem,
                    visibility:
                      listItem.visibility === 'private' ? 'shared' : 'private',
                  },
                }),
              }).children(audience(listItem.visibility), ' · تغییر')
            : h.span.children('مشترک با خانه'),
          actionButton(h, {
            variant: 'outline',
            loading: model.savingDestination,
            disabled: !name.trim(),
            onClick: Message.RequestedDestination(),
          }).children(list ? 'ساخت فهرست' : 'ساخت دسته'),
        ),
    )
}

const listOptions = (h: H, model: CaptureModel, mirror: MirrorSnapshot) => {
  const draft = model.drafts.listItem
  const lists = mirror.lists.filter(row => !row.hasSyncError)
  const list = lists.find(row => row.id === draft.listId)

  return h.div.class('grid min-w-0 grid-cols-1 gap-1').children(
    lists.length > 0
      ? h.div
          .class(
            'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-sm @min-[19rem]/capture:grid-cols-[minmax(0,1fr)_auto_auto] @max-[19rem]/capture:[&>div]:col-span-2 [&_.listbox-trigger]:w-full',
          )
          .children(
            choice(
              h,
              model,
              'list',
              'انتخاب فهرست',
              list?.id ?? '',
              lists.map(row => ({ value: row.id, label: row.title })),
              listId => Message.UpdatedList({ draft: { ...draft, listId } }),
            ),
            h.span
              .class('min-w-24')
              .children(list ? audience(list.visibility) : undefined),
            actionButton(h, {
              size: 'sm',
              variant: 'ghost',
              class: 'min-h-11',
              onClick: Message.ToggledDetails(),
            }).children('فهرست تازه'),
          )
      : undefined,
    draft.listId && !list
      ? InlineAlert(h, 'فهرست قبلی در دسترس نیست. مقصد تازه‌ای انتخاب کنید.')
      : undefined,
    !lists.length || model.details ? setup(h, model) : undefined,
  )
}

const recentByRevision = new WeakMap<
  MirrorSnapshot['budgetTransactions'],
  Map<string, string>
>()

const recentCategories = (mirror: MirrorSnapshot) => {
  const cached = recentByRevision.get(mirror.budgetTransactions)

  const recent = cached ?? new Map<string, string>()

  if (!cached) {
    for (const tx of mirror.budgetTransactions) {
      if ((recent.get(tx.categoryId) ?? '') < tx.updatedAt)
        recent.set(tx.categoryId, tx.updatedAt)
    }

    recentByRevision.set(mirror.budgetTransactions, recent)
  }

  return expenseCategories(mirror).sort((a, b) =>
    (recent.get(b.id) ?? b.updatedAt).localeCompare(
      recent.get(a.id) ?? a.updatedAt,
    ),
  )
}

const expenseOptions = (
  h: H,
  model: CaptureModel,
  props: CaptureProps,
  mirror: MirrorSnapshot,
) => {
  const draft = model.drafts.budgetTransaction
  const categories = recentCategories(mirror)

  const update = (patch: Partial<typeof draft>) =>
    Message.UpdatedExpense({ draft: { ...draft, ...patch } })

  return h.div.class('grid min-w-0 gap-1 text-sm').children(
    h.div
      .class('grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 leading-5')
      .children(
        h.span.children(
          'تومان · ',
          dateLabel(draft.day ?? props.today, props),
          ' · مشترک با خانه',
        ),
        actionButton(h, {
          size: 'sm',
          variant: 'ghost',
          class: 'min-h-11',
          onClick: Message.ToggledDetails(),
        })
          .attr('aria-expanded', model.details ? 'true' : 'false')
          .children(
            'جزئیات',
            chevronDownIcon(h, model.details ? 'size-4 rotate-180' : 'size-4'),
          ),
      ),
    categories.length
      ? h.div
          .attr('role', 'group')
          .attr('aria-label', 'دستهٔ هزینه')
          .class('entry-dates flex flex-wrap items-center gap-1')
          .children(
            categories.slice(0, 3).map(category =>
              h.button
                .attr('type', 'button')
                .class('min-h-11 max-w-full wrap-anywhere')
                .attr(
                  'aria-pressed',
                  category.id === draft.categoryId ? 'true' : 'false',
                )
                .on('click', update({ categoryId: category.id }))
                .children(category.name),
            ),
            categories.length > 3
              ? choice(
                  h,
                  model,
                  'category',
                  'همهٔ دسته‌ها',
                  draft.categoryId,
                  categories.map(row => ({ value: row.id, label: row.name })),
                  categoryId => update({ categoryId }),
                )
              : undefined,
          )
      : undefined,
    !categories.length || model.details ? setup(h, model) : undefined,
    model.details
      ? h.div.class('grid min-w-0 grid-cols-1 gap-1').children(
          h.div.class('flex flex-wrap gap-1').children(
            actionButton(h, {
              variant: 'outline',
              onClick: Message.RequestedPicker({ picker: 'expenseDate' }),
            }).children('تاریخ هزینه'),
            choice(
              h,
              model,
              'card',
              'کارت',
              draft.cardId,
              [
                { value: '', label: 'بدون کارت' },
                ...mirror.budgetCards
                  .filter(card => !card.archivedAt && !card.hasSyncError)
                  .map(card => ({ value: card.id, label: card.name })),
              ],
              cardId => update({ cardId }),
            ),
          ),
          textField(h, {
            key: 'memo',
            label: 'توضیح هزینه',
            value: draft.memo,
            onUpdate: memo => update({ memo }),
          }),
        )
      : undefined,
  )
}

const receiptHref = (receipt: CaptureReceipt) => {
  if (receipt.kind === 'listItem')
    return AppRoute.List.href({ params: { listId: receipt.listId } })

  if (receipt.kind === 'note')
    return AppRoute.Note.href({ params: { noteId: receipt.id } })

  return receipt.kind === 'task'
    ? AppRoute.Tasks.href()
    : AppRoute.Budget.href()
}

const rejected = (mirror: MirrorSnapshot, receipt: CaptureReceipt) => {
  const { kind, id } = receipt

  if (kind === 'note')
    return mirror.notes.some(
      row => row.id === id && Option.isSome(row.syncErrorCode),
    )

  if (kind === 'task')
    return mirror.tasks.some(row => row.id === id && row.hasSyncError)

  if (kind === 'listItem')
    return mirror.listItems.some(row => row.id === id && row.hasSyncError)

  return mirror.budgetTransactions.some(
    row => row.id === id && row.hasSyncError,
  )
}

const status = (h: H, model: CaptureModel, snapshot: SyncSnapshot) => {
  const { receipt } = model
  const failed = model.failed[0]

  if (failed)
    return h.div.class('flex flex-wrap items-center gap-2 text-sm').children(
      'ثبت قبلی هنوز ذخیره نشده است.',
      actionButton(h, {
        variant: 'outline',
        disabled: !!model.drafts[failed.kind].text,
        onClick: Message.RetrievedDraft(),
      }).children('بازیابی پس از خالی شدن کادر'),
    )

  if (!receipt || receipt.kind !== model.kind) return undefined

  const queued = snapshot.pendingKeys.includes(
    entityKey(receipt.kind, receipt.id),
  )

  const refused = snapshot.failed > 0 && rejected(snapshot.mirror, receipt)

  return h.div
    .attr('role', refused ? 'alert' : 'status')
    .class(
      'flex min-h-12 flex-wrap items-center gap-x-2 rounded-xl bg-primary/5 px-2 text-[0.8125rem] leading-5 text-base-content/85',
    )
    .children(
      h.span
        .class('grid min-w-0 flex-1 py-1')
        .children(
          h.span
            .class('truncate font-medium')
            .attr('title', receipt.destination)
            .children(receipt.destination),
          refused
            ? 'ارسال نشد. در مقصد بررسی کنید.'
            : queued
              ? 'در صف ارسال'
              : 'ذخیره شد',
        ),
      h.a
        .attr('href', receiptHref(receipt))
        .class('inline-flex min-h-11 items-center text-primary')
        .children('باز کردن'),
      actionButton(h, {
        variant: 'ghost',
        size: 'sm',
        class: 'min-h-11',
        loading: model.undoing,
        disabled: model.pending !== null,
        onClick: Message.ClickedUndo(),
      }).children('لغو ثبت'),
    )
}

export const captureForm = (
  h: H,
  model: CaptureModel,
  props: CaptureProps,
  snapshot: SyncSnapshot,
) => {
  const { kind, drafts, sheet } = model
  const value = drafts[kind].text
  const prompt = prompts[kind]
  const mirror = snapshot.mirror
  const inline = props.initialText !== undefined
  const modesShown = inline ? modes.slice(0, 2) : modes

  const form = h.div
    .class(
      'panel composer @container/capture relative grid min-w-0 grid-cols-1 gap-2 p-2.5 transition-[box-shadow,border-color] sm:gap-3 sm:p-4',
    )
    .children(
      h.div
        .attr('role', 'group')
        .attr('aria-label', 'نوع ثبت')
        .class(
          inline
            ? 'capture-modes grid grid-cols-2'
            : 'capture-modes grid grid-cols-4 @max-[16rem]/capture:grid-cols-2',
        )
        .children(
          modesShown.map(mode =>
            h.button
              .key(mode)
              .attr('type', 'button')
              .attr('aria-pressed', mode === kind ? 'true' : 'false')
              .class(
                'flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-xl text-sm font-medium transition-colors @min-[26rem]/capture:gap-2 @min-[26rem]/capture:text-[0.95rem]',
              )
              .on('click', Message.PickedKind({ kind: mode }))
              .children(
                modeIcons[mode](
                  h,
                  'size-[1.15rem] shrink-0 @max-[20.5rem]/capture:hidden',
                ),
                labels[mode],
              ),
          ),
        ),
      Form(h, {
        key: 'capture',
        onEmit: () => Message.Submitted(),
        view: form =>
          form
            .root(
              h.form.class(
                'entry-line flex min-w-0 items-center gap-2 rounded-xl border border-base-300 p-1.5 transition-colors focus-within:border-primary @max-[14rem]/capture:flex-wrap',
              ),
            )
            .children(
              kind === 'note'
                ? h.textarea
                    .ref(NoteRef)
                    .attr('rows', '3')
                    .attr('aria-label', prompt)
                    .attr('placeholder', 'بنویس…')
                    .attr('dir', value ? 'auto' : 'rtl')
                    .attr('autofocus', sheet ? '' : undefined)
                    .class(
                      'field-input min-w-0 flex-1 resize-none text-base @max-[14rem]/capture:flex-auto @max-[14rem]/capture:basis-full',
                    )
                    .value(value)
                    .on('input', ({ value }) => Message.UpdatedValue({ value }))
                    .on(
                      'keydown',
                      HtmlKeyboard.shortcuts([
                        {
                          key: 'Enter',
                          mod: true,
                          whileTyping: true,
                          message: Message.Submitted(),
                        },
                      ]),
                      { preventDefault: true },
                    )
                : Input(h, {
                    props: { value },
                    onUpdate: ({ value }) => Message.UpdatedValue({ value }),
                  })
                    .ref(EntryRef)
                    .attr('id', 'today-quick-title')
                    .attr('aria-label', prompt)
                    .attr('placeholder', prompt)
                    .attr('autocomplete', 'off')
                    .attr('autofocus', sheet ? '' : undefined)
                    .attr('dir', value ? 'auto' : 'rtl')
                    .attr(
                      'inputmode',
                      kind === 'budgetTransaction' ? 'numeric' : 'text',
                    )
                    .attr('enterkeyhint', 'done')
                    .class(
                      'field-input min-h-11 min-w-0 flex-1 text-base @max-[14rem]/capture:flex-auto @max-[14rem]/capture:basis-full',
                    ),
              actionButton(h, {
                type: 'submit',
                class:
                  'ms-auto min-h-11 min-w-14 self-start rounded-[0.65rem] px-2 @min-[30rem]/capture:min-w-28 @min-[30rem]/capture:px-4',
                disabled:
                  !value.trim() ||
                  !!model.pending ||
                  model.savingDestination ||
                  model.undoing,
                loading: !!model.pending,
                ariaLabel: kind === 'note' ? 'ذخیره یادداشت' : 'افزودن',
              }).children(
                kind === 'note' ? 'ذخیره' : plusIcon(h, 'size-5'),
                kind !== 'note'
                  ? h.span
                      .class('hidden @min-[30rem]/capture:inline')
                      .children('افزودن')
                  : undefined,
              ),
            ),
      }),
      Match.value(kind).pipe(
        Match.when('task', () => taskOptions(h, model, props, mirror)),
        Match.when('listItem', () => listOptions(h, model, mirror)),
        Match.when('budgetTransaction', () =>
          expenseOptions(h, model, props, mirror),
        ),
        Match.when('note', () =>
          h.span
            .class(
              'flex min-h-11 items-center gap-2 px-1 text-sm text-base-content/75',
            )
            .children(
              lockIcon(h, 'size-4'),
              'خصوصی',
              h.kbd
                .attr('dir', 'ltr')
                .class('ms-auto hidden text-xs pointer-fine:sm:block')
                .children('Ctrl / ⌘ + Enter'),
            ),
        ),
        Match.exhaustive,
      ),
    )

  // Let the receipt use the space between entry and agenda. The first save
  // and undo should be no different from the tenth, even in a bottom sheet.
  return h.div
    .class('grid min-w-0 grid-cols-1 gap-1')
    .children(
      form,
      h.div
        .class('grid min-h-12 content-center gap-1')
        .children(
          status(h, model, snapshot),
          InlineAlert(h, model.error ?? undefined),
        ),
    )
}

export const capturePicker = (
  h: H,
  model: CaptureModel,
  props: CaptureProps,
) => {
  const { picker, drafts } = model

  if (!picker) return undefined

  return JalaliPicker(h, {
    key: 'capture-' + picker,
    props: {
      open: true,
      mode: picker === 'time' ? 'time' : 'date',
      today: props.today,
      title: {
        time: 'ساعت کار',
        expenseDate: 'تاریخ هزینه',
        due: 'تاریخ موعد',
      }[picker],
      value: {
        time: drafts.task.time,
        expenseDate: drafts.budgetTransaction.day ?? props.today,
        due: drafts.task.day ?? props.selectedDay ?? props.today,
      }[picker],
    },
    onEmit: {
      PickedValue: ({ value }) => Message.PickedDate({ value }),
      ClearedValue: () => Message.PickedDate({ value: '' }),
      RequestedClose: () => Message.RequestedPicker({ picker: null }),
    },
  })
}
