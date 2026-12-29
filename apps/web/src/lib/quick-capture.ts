import { Schema } from 'effect'

import {
  budgetMonthKeyOfDate,
  localDateIn,
  localDateTimeInstant,
} from '@tali/domain'
import type { LocalStore } from '@tali/sync-client'

import {
  ListVisibility,
  listItemsFor,
  nextItemOrder,
  toListRow,
} from '../lists-model'
import { type MirrorSnapshot } from '../mirror'
import { TaskPriority } from '../page/tasks-model'
import {
  createBudgetTransactionInMirror,
  deleteBudgetTransactionInMirror,
} from './budget-writes'
import { createListItemInMirror, deleteListItemInMirror } from './list-writes'
import { createNoteInMirror, trashNoteInMirror } from './note-writes'
import { createTaskInMirror } from './task-writes'
import { parseTomanInput } from './toman'

export const CaptureKind = Schema.Literals([
  'task',
  'listItem',
  'budgetTransaction',
  'note',
])

export type CaptureKind = typeof CaptureKind.Type

export const CaptureDrafts = Schema.Struct({
  task: Schema.Struct({
    text: Schema.String,
    day: Schema.NullOr(Schema.String),
    time: Schema.String,
    visibility: ListVisibility,
    priority: TaskPriority,
    projectId: Schema.String,
  }),
  listItem: Schema.Struct({
    text: Schema.String,
    listId: Schema.String,
    listTitle: Schema.String,
    visibility: ListVisibility,
  }),
  budgetTransaction: Schema.Struct({
    text: Schema.String,
    categoryId: Schema.String,
    categoryName: Schema.String,
    cardId: Schema.String,
    memo: Schema.String,
    day: Schema.NullOr(Schema.String),
  }),
  note: Schema.Struct({ text: Schema.String }),
})

export type CaptureDrafts = typeof CaptureDrafts.Type

export const initialDrafts = (text = ''): CaptureDrafts => ({
  task: {
    text,
    day: null,
    time: '',
    visibility: text ? 'private' : 'shared',
    priority: 'medium',
    projectId: '',
  },
  listItem: { text, listId: '', listTitle: '', visibility: 'shared' },
  budgetTransaction: {
    text: '',
    categoryId: '',
    categoryName: '',
    cardId: '',
    memo: '',
    day: null,
  },
  note: { text: '' },
})

export const Capture = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('task'),
    ...CaptureDrafts.fields.task.fields,
    date: Schema.String,
    timeZone: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal('listItem'),
    ...CaptureDrafts.fields.listItem.fields,
    order: Schema.Int,
    listName: Schema.String,
    visibility: ListVisibility,
  }),
  Schema.Struct({
    kind: Schema.Literal('budgetTransaction'),
    ...CaptureDrafts.fields.budgetTransaction.fields,
    category: Schema.String,
    date: Schema.String,
    timeZone: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal('note'),
    ...CaptureDrafts.fields.note.fields,
  }),
])

export type Capture = typeof Capture.Type

export const CaptureReceipt = Schema.Struct({
  kind: CaptureKind,
  id: Schema.String,
  destination: Schema.String,
  listId: Schema.String,
  queued: Schema.Boolean,
  createdAt: Schema.String,
})

export type CaptureReceipt = typeof CaptureReceipt.Type

export const expenseCategories = (mirror: MirrorSnapshot) =>
  mirror.budgetCategories.filter(
    category =>
      category.kind === 'expense' &&
      category.archivedAt === null &&
      !category.hasSyncError,
  )

export const prepareCapture = (
  kind: CaptureKind,
  drafts: CaptureDrafts,
  mirror: MirrorSnapshot,
  today: string,
  selectedDay: string,
  timeZone: string,
): Capture | string => {
  if (!drafts[kind].text.trim()) return 'متن یا مبلغ را وارد کنید.'

  if (kind === 'task') {
    const draft = drafts.task

    return { ...draft, kind, date: draft.day ?? selectedDay, timeZone }
  }

  if (kind === 'listItem') {
    const draft = drafts.listItem

    const list = mirror.lists.find(
      row => row.id === draft.listId && !row.hasSyncError,
    )

    if (!list) return 'فهرست در دسترس نیست. یک فهرست انتخاب کنید.'

    return {
      ...draft,
      kind,
      visibility: list.visibility,
      listName: list.title,
      order: nextItemOrder(listItemsFor(mirror.listItems, list.id)),
    }
  }

  if (kind === 'budgetTransaction') {
    const draft = drafts.budgetTransaction

    const category = expenseCategories(mirror).find(
      row => row.id === draft.categoryId,
    )

    const date = draft.day ?? today

    if (!category) return 'دستهٔ هزینه را انتخاب کنید.'

    if (date > today) return 'تاریخ هزینه نمی‌تواند در آینده باشد.'

    if (
      mirror.budgetMonths.some(
        row =>
          row.monthKey === budgetMonthKeyOfDate(date) &&
          row.status === 'closed',
      )
    )
      return 'این ماه بسته است. تاریخ هزینه را بررسی کنید.'

    return { ...draft, kind, category: category.name, date, timeZone }
  }

  return { ...drafts.note, kind }
}

/** Recheck the destination in the live store in case another tab removed,
 * archived or changed it after the composer rendered. */
export const saveCapture = async (
  store: LocalStore,
  draft: Capture,
  id: string,
  now: string,
): Promise<CaptureReceipt> => {
  const receipt = {
    kind: draft.kind,
    id,
    listId: '',
    queued: true,
    createdAt: now,
  }

  if (!draft.text.trim()) throw new Error('متن یا مبلغ را وارد کنید.')

  if (draft.kind === 'listItem') {
    const parent = await store.get('list', draft.listId)

    if (
      !parent ||
      parent.deletedAt !== null ||
      parent.syncError ||
      toListRow(parent).visibility !== draft.visibility ||
      (draft.visibility === 'private' && parent.data.ownerId !== store.userId)
    )
      throw new Error(
        'فهرست یا دسترسی آن تغییر کرده. فهرست را دوباره انتخاب کنید.',
      )

    await createListItemInMirror(
      store,
      draft.listId,
      { name: draft.text, order: draft.order },
      id,
      now,
    )

    return { ...receipt, destination: draft.listName, listId: draft.listId }
  }

  if (draft.kind === 'budgetTransaction') {
    const amount = parseTomanInput(draft.text)

    if (!amount)
      throw new Error('مبلغ را به تومان و با عدد صحیح مثبت وارد کنید.')

    if (draft.date > localDateIn(now, draft.timeZone))
      throw new Error('تاریخ هزینه نمی‌تواند در آینده باشد.')

    const category = await store.get('budgetCategory', draft.categoryId)

    if (
      !category ||
      category.deletedAt !== null ||
      category.syncError ||
      category.data.kind !== 'expense' ||
      category.data.archivedAt != null
    )
      throw new Error('دستهٔ هزینه دیگر در دسترس نیست.')

    if (draft.cardId) {
      const card = await store.get('budgetCard', draft.cardId)

      if (
        !card ||
        card.deletedAt !== null ||
        card.syncError ||
        card.data.archivedAt != null
      )
        throw new Error('کارت دیگر در دسترس نیست.')
    }

    await createBudgetTransactionInMirror(
      store,
      {
        amount,
        date: draft.date,
        categoryId: draft.categoryId,
        cardId: draft.cardId || null,
        note: draft.memo.trim() || null,
      },
      id,
      now,
    )

    return { ...receipt, destination: 'بودجه · ' + draft.category }
  }

  if (draft.kind === 'task') {
    const dueAt =
      draft.date && draft.time
        ? new Date(
            localDateTimeInstant(draft.date, draft.time, draft.timeZone),
          ).toISOString()
        : null

    await createTaskInMirror(
      store,
      {
        title: draft.text,
        dueAt,
        dueDate: draft.date || null,
        timeZone: draft.timeZone,
        tagIds: [],
        projectId: draft.projectId || null,
        priority: draft.priority,
        visibility: draft.visibility,
      },
      id,
      now,
    )

    return {
      ...receipt,
      destination:
        draft.visibility === 'shared' ? 'کارهای مشترک' : 'کارهای خصوصی',
    }
  }

  await createNoteInMirror(store, id, now, { title: '', text: draft.text })

  return { ...receipt, destination: 'یادداشت‌های خصوصی' }
}

export const undoCapture = async (
  store: LocalStore,
  receipt: CaptureReceipt,
  now: string,
) => {
  const { kind, id } = receipt
  const row = await store.get(kind, id)

  if (
    !row ||
    row.deletedAt !== null ||
    row.data.ownerId !== store.userId ||
    row.version > 1 ||
    (row.updatedAt !== receipt.createdAt &&
      row.updatedAt !== row.data.createdAt)
  ) {
    throw new Error(
      'این مورد تغییر کرده یا در دسترس نیست. آن را در مقصد بررسی کنید.',
    )
  }

  if (kind === 'note') return trashNoteInMirror(store, id, now)

  if (kind === 'listItem') return deleteListItemInMirror(store, id, now)

  if (kind === 'budgetTransaction')
    return deleteBudgetTransactionInMirror(store, id, now)

  await store.writeLocal({
    entityType: kind,
    entityId: id,
    op: 'delete',
    patch: {},
    now,
  })
}
