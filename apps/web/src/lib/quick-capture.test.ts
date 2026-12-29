import 'fake-indexeddb/auto'
import { describe, expect, test } from 'vite-plus/test'

import { uuidV7, budgetMonthKeyOfDate } from '@tali/domain'
import { openLocalStore } from '@tali/sync-client'

import { createBudgetCategoryInMirror } from './budget-writes'
import {
  createListInMirror,
  updateListInMirror,
  deleteListInMirror,
} from './list-writes'
import { initialDrafts, saveCapture, undoCapture } from './quick-capture'

const now = '2026-10-30T12:10:00.000Z'
const date = now.slice(0, 10)
const timeZone = 'Asia/Tehran'
const drafts = initialDrafts()

const list = {
  ...drafts.listItem,
  kind: 'listItem',
  listId: 'list',
  text: 'شیر',
  order: 1,
  listName: 'خرید',
} as const

const expense = {
  ...drafts.budgetTransaction,
  kind: 'budgetTransaction',
  categoryId: 'category',
  category: 'خانه',
  text: '۱۲۵٬۰۰۰',
  date,
  timeZone,
} as const

describe('local capture receipts', () => {
  test('writes initial note content once, preserves paragraphs and supports undo', async () => {
    const store = await openLocalStore(uuidV7())
    const text = '\nیک\n\nمتن mixed\n'

    const receipt = await saveCapture(
      store,
      { kind: 'note', text },
      'note',
      now,
    )

    expect(await store.pending()).toHaveLength(1)
    expect((await store.get('note', 'note'))?.data).toMatchObject({
      plainText: text,
      title: '',
      visibility: 'private',
    })
    await undoCapture(store, receipt, now)
    expect((await store.get('note', 'note'))?.deletedAt).toBe(now)
    store.close()
  })
  test('converts an explicit wall time to a timed private task and clears the all-day date', async () => {
    const store = await openLocalStore(uuidV7())
    await saveCapture(
      store,
      {
        ...drafts.task,
        kind: 'task',
        text: 'کار',
        date,
        timeZone,
        time: '15:40',
        visibility: 'private',
      },
      'task',
      now,
    )
    expect((await store.get('task', 'task'))?.data).toMatchObject({
      dueDate: null,
      dueAt: now,
      visibility: 'private',
    })
    store.close()
  })
  test('checks for permission or destination changes against the live parent', async () => {
    const store = await openLocalStore(uuidV7())
    await createListInMirror(store, { title: 'خرید' }, list.listId, now)
    await saveCapture(store, list, 'item', now)
    expect((await store.get('listItem', 'item'))?.data).toMatchObject({
      listId: 'list',
      name: 'شیر',
      order: 1,
    })
    await updateListInMirror(store, 'list', { visibility: 'private' }, now)
    await expect(saveCapture(store, list, 'new', now)).rejects.toThrow('دسترسی')
    await deleteListInMirror(store, 'list', [], now)
    await expect(saveCapture(store, list, 'new', now)).rejects.toThrow('دسترسی')
    expect(await store.get('listItem', 'new')).toBeUndefined()
    store.close()
  })
  test('requires an expense category, valid amount, nonfuture date and open Jalali month', async () => {
    const store = await openLocalStore(uuidV7())
    await expect(saveCapture(store, expense, 'expense', now)).rejects.toThrow(
      'دسته',
    )
    await createBudgetCategoryInMirror(
      store,
      { name: 'خانه', kind: 'expense' },
      'category',
      now,
    )
    await expect(
      saveCapture(store, { ...expense, text: '۰' }, 'expense', now),
    ).rejects.toThrow('مثبت')
    await expect(
      saveCapture(store, { ...expense, date: '2026-10-31' }, 'expense', now),
    ).rejects.toThrow('آینده')
    await saveCapture(store, expense, 'expense', now)
    expect(
      (await store.get('budgetTransaction', 'expense'))?.data,
    ).toMatchObject({ amount: 125000, date, categoryId: 'category' })
    await store.mergeServer([
      {
        entityType: 'budgetMonth',
        entityId: 'month',
        version: 1,
        updatedAt: now,
        deletedAt: null,
        data: { status: 'closed', monthKey: budgetMonthKeyOfDate(date) },
      },
    ])
    await expect(saveCapture(store, expense, 'closed', now)).rejects.toThrow(
      'بسته',
    )
    expect(await store.list('budgetTransaction')).toHaveLength(1)
    store.close()
  })
})
