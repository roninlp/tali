import { Effect, Option } from 'effect'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { assert, describe, it } from '@effect/vitest'

import {
  ListItemRow,
  manualOrder,
  nextItemOrder,
  reorderedIds,
} from '../../lists-model'
import type { MirrorSnapshot } from '../../mirror'
import { mirrorList, mirrorSnapshot } from '../../mirror-fixtures'
import type { SyncSnapshot } from '../data/sync'
import {
  CreateItem,
  CreateList,
  DeleteItem,
  DeleteList,
  ListDetailMessage,
  ListPageNoDeps,
  ListsMessage,
  ListsEvents,
  ListsPageNoDeps,
  ReorderItems,
  SaveList,
  SetItemChecked,
  UpdateItem,
} from './lists'

/**
 * Story tests for the Lists screens.
 *
 * A Story never runs a Command: each test asserts the issued definition with
 * `expectExact`, reads its arguments off `pending[0]`, then resolves it with
 * the message the Layer would produce.
 */

const USER_ID = '0192f0a0-0000-7000-8000-000000000001'
const LIST_ID = '0192f0a0-0000-7000-8000-000000000040'
const SECOND_LIST_ID = '0192f0a0-0000-7000-8000-000000000041'
const ITEM_A = '0192f0a0-0000-7000-8000-000000000050'
const ITEM_B = '0192f0a0-0000-7000-8000-000000000051'
const ITEM_C = '0192f0a0-0000-7000-8000-000000000052'

const listRow = (overrides: Parameters<typeof mirrorList>[0] = {}) =>
  mirrorList({ id: LIST_ID, ownerId: USER_ID, ...overrides })

const itemRow = (id: string, name: string, order: number): ListItemRow =>
  ListItemRow.make({
    id,
    listId: LIST_ID,
    name,
    done: false,
    order,
    checkedAt: null,
    color: null,
    tagIds: [],
    visibility: 'shared',
    lastWriterId: USER_ID,
    createdAt: '2026-10-20T09:00:00.000Z',
    updatedAt: '2026-10-20T09:00:00.000Z',
    version: 1,
    hasSyncError: false,
  })

const snapshotOf = (mirror: MirrorSnapshot): SyncSnapshot => ({
  status: 'ready',
  maybeUserId: Option.some(USER_ID),
  hasHousehold: true,
  isOnline: true,
  isVisible: true,
  isSyncing: false,
  isHalted: false,
  hasSyncedOnce: true,
  pending: 0,
  failed: 0,
  pendingKeys: [],
  ackedAt: 0,
  mirror,
  maybeError: Option.none(),
})

describe('ListsPage', () => {
  it.effect('creates a list from the dialog values', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(ListsPageNoDeps, {})
      story.loaded('mirror', snapshotOf(mirrorSnapshot({ lists: [listRow()] })))

      story.send(ListsMessage.RequestedOpenCreate({ title: 'نمونه' }))
      assert.strictEqual(story.model.indexTitle, 'نمونه')
      assert.strictEqual(story.model.isCreateOpen, true)

      story
        .send(ListsMessage.UpdatedIndexTitle({ value: '  خرید ماهانه  ' }))
        .send(ListsMessage.SelectedIndexColor({ color: '#b45309' }))
        .send(ListsMessage.SelectedIndexIcon({ icon: '🧹' }))
        .send(ListsMessage.ToggledIndexVisibility({ isPrivate: true }))
        .send(ListsMessage.SubmittedCreateList())
        .expectExact(CreateList)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        title: 'خرید ماهانه',
        color: '#b45309',
        icon: '🧹',
        sort: 'manual',
        checkedPlacement: 'bottom',
        visibility: 'private',
      })

      story.resolve(
        CreateList,
        ListsMessage.CompletedCreateList({
          listId: SECOND_LIST_ID,
          title: 'خرید ماهانه',
        }),
      )

      story.emitted(ListsEvents.CreatedList({ listId: SECOND_LIST_ID }))
      assert.strictEqual(story.model.isCreateOpen, false)
      assert.strictEqual(story.model.indexTitle, '')
      assert.strictEqual(story.model.isCreating, false)
    }),
  )

  it.effect('deletes a list with the item ids the mirror holds', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(ListsPageNoDeps, {})
      story.loaded(
        'mirror',
        snapshotOf(
          mirrorSnapshot({
            lists: [listRow()],
            listItems: [itemRow(ITEM_A, 'نان', 1), itemRow(ITEM_B, 'شیر', 2)],
          }),
        ),
      )

      story
        .send(
          ListsMessage.ClickedDeleteList({
            listId: LIST_ID,
            title: 'خرید هفتگی',
            itemIds: [ITEM_A, ITEM_B],
          }),
        )
        .send(ListsMessage.ConfirmedDeleteList())
        .expectExact(DeleteList)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        listId: LIST_ID,
        itemIds: [ITEM_A, ITEM_B],
      })

      story.resolve(
        DeleteList,
        ListsMessage.CompletedDeleteList({ listId: LIST_ID }),
      )

      story.emitted(ListsEvents.DeletedList({ listId: LIST_ID }))
      assert.strictEqual(story.model.isDeletingList, false)
    }),
  )
})

describe('ListPage', () => {
  it.effect('appends an item at the next manual position', () =>
    Effect.gen(function* () {
      const items = [itemRow(ITEM_A, 'نان', 1), itemRow(ITEM_B, 'شیر', 2)]

      const story = yield* Story.make(ListPageNoDeps, { listId: LIST_ID })
      story.loaded(
        'mirror',
        snapshotOf(mirrorSnapshot({ lists: [listRow()], listItems: items })),
      )

      story
        .send(ListDetailMessage.UpdatedItemDraft({ value: '  ماست  ' }))
        .send(
          ListDetailMessage.SubmittedAddItem({
            order: nextItemOrder(items),
          }),
        )
        .expectExact(CreateItem)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        listId: LIST_ID,
        name: 'ماست',
        order: 3,
      })

      story
        .resolve(
          CreateItem,
          ListDetailMessage.CompletedCreateItem({ name: 'ماست' }),
        )
        .resolve(HtmlCommand.Focus, { found: true })
      assert.strictEqual(story.model.itemDraft, '')
      assert.strictEqual(story.model.isAddingItem, false)
    }),
  )

  it.effect('checks an item through SetItemChecked', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(ListPageNoDeps, { listId: LIST_ID })
      story.loaded(
        'mirror',
        snapshotOf(
          mirrorSnapshot({
            lists: [listRow()],
            listItems: [itemRow(ITEM_A, 'نان', 1)],
          }),
        ),
      )

      story
        .send(
          ListDetailMessage.ClickedToggleItem({
            itemId: ITEM_A,
            name: 'نان',
            checked: true,
            wasDone: false,
            maybeCheckedAt: Option.none(),
          }),
        )
        .expectExact(SetItemChecked)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        itemId: ITEM_A,
        name: 'نان',
        checked: true,
        wasDone: false,
        maybeCheckedAt: Option.none(),
      })

      story.resolve(
        SetItemChecked,
        ListDetailMessage.CompletedSetItemChecked({
          itemId: ITEM_A,
          name: 'نان',
          checked: true,
        }),
      )

      assert.strictEqual(story.model.announcement, 'تیک خورد: نان')
    }),
  )

  it.effect(
    'reorders the moved item with the manual order the view computes',
    () =>
      Effect.gen(function* () {
        const items = [
          itemRow(ITEM_A, 'نان', 1),
          itemRow(ITEM_B, 'شیر', 2),
          itemRow(ITEM_C, 'پنیر', 3),
        ]

        const orderedIds = reorderedIds(manualOrder(items), ITEM_A, ITEM_B)

        assert.deepStrictEqual(orderedIds, [ITEM_B, ITEM_A, ITEM_C])

        // The visible list groups checked rows last, so a drag reports the
        // target row; the write still lands in manual order.
        assert.deepStrictEqual(
          reorderedIds(manualOrder(items), ITEM_A, ITEM_C),
          [ITEM_B, ITEM_C, ITEM_A],
        )

        const story = yield* Story.make(ListPageNoDeps, { listId: LIST_ID })
        story.loaded(
          'mirror',
          snapshotOf(mirrorSnapshot({ lists: [listRow()], listItems: items })),
        )

        story
          .send(ListDetailMessage.ReorderedItems({ orderedIds }))
          .expectExact(ReorderItems)

        assert.deepStrictEqual(story.pending[0]?.command.args, {
          listId: LIST_ID,
          orderedIds: [ITEM_B, ITEM_A, ITEM_C],
        })

        story.resolve(ReorderItems, ListDetailMessage.CompletedReorderItems())
        assert.strictEqual(story.model.announcement, 'ترتیب موارد به‌روز شد')
      }),
  )

  it.effect('saves the edited list settings', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(ListPageNoDeps, { listId: LIST_ID })
      story.loaded('mirror', snapshotOf(mirrorSnapshot({ lists: [listRow()] })))

      story
        .send(
          ListDetailMessage.RequestedOpenEdit({
            title: 'خرید هفتگی',
            color: '#0f9d8f',
            icon: '🛒',
            sort: 'manual',
            checkedPlacement: 'bottom',
            visibility: 'shared',
          }),
        )
        .send(ListDetailMessage.UpdatedEditTitle({ value: 'خرید ماهانه' }))
        .send(ListDetailMessage.SelectedEditSort({ sort: 'alpha' }))
        .send(ListDetailMessage.SubmittedSaveList())
        .expectExact(SaveList)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        listId: LIST_ID,
        title: 'خرید ماهانه',
        color: '#0f9d8f',
        icon: '🛒',
        sort: 'alpha',
        checkedPlacement: 'bottom',
        visibility: 'shared',
      })

      story.resolve(
        SaveList,
        ListDetailMessage.CompletedSaveList({ title: 'خرید ماهانه' }),
      )

      assert.strictEqual(story.model.isEditOpen, false)
      assert.strictEqual(story.model.isSaving, false)
    }),
  )

  it.effect('renames and deletes an item', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(ListPageNoDeps, { listId: LIST_ID })
      story.loaded(
        'mirror',
        snapshotOf(
          mirrorSnapshot({
            lists: [listRow()],
            listItems: [itemRow(ITEM_A, 'نان', 1)],
          }),
        ),
      )

      story
        .send(
          ListDetailMessage.RequestedEditItem({
            itemId: ITEM_A,
            name: 'نان',
          }),
        )
        .send(ListDetailMessage.UpdatedItemName({ value: 'نان تازه' }))
        .send(ListDetailMessage.SubmittedUpdateItem())
        .expectExact(UpdateItem)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        itemId: ITEM_A,
        name: 'نان تازه',
      })

      story
        .resolve(
          UpdateItem,
          ListDetailMessage.CompletedUpdateItem({
            itemId: ITEM_A,
            name: 'نان تازه',
          }),
        )
        .send(
          ListDetailMessage.ClickedDeleteItem({
            itemId: ITEM_A,
            name: 'نان تازه',
          }),
        )
        .expectExact(DeleteItem)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        itemId: ITEM_A,
        name: 'نان تازه',
      })

      story.resolve(
        DeleteItem,
        ListDetailMessage.CompletedDeleteItem({ name: 'نان تازه' }),
      )

      assert.strictEqual(story.model.maybeEditingItem, Option.none())
      assert.strictEqual(story.model.announcement, 'مورد حذف شد: نان تازه')
    }),
  )
})

describe('Lists Scene', () => {
  it.effect('renders the list cards from the mirror', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ListsPageNoDeps, {})
      scene
        .loaded(
          'mirror',
          snapshotOf(
            mirrorSnapshot({
              lists: [listRow()],
              listItems: [itemRow(ITEM_A, 'نان', 1)],
            }),
          ),
        )
        .expect(Locator.text('همه‌ی فهرست‌ها'))
        .toExist()
        .expect(Locator.text('خرید هفتگی'))
        .toExist()
    }),
  )

  it.effect(
    'renders separate progress and destinations for multiple lists',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(ListsPageNoDeps, {})
        scene
          .loaded(
            'mirror',
            snapshotOf(
              mirrorSnapshot({
                lists: [
                  listRow(),
                  listRow({
                    id: SECOND_LIST_ID,
                    title: 'وسایل سفر',
                    visibility: 'private',
                  }),
                ],
                listItems: [
                  itemRow(ITEM_A, 'نان', 1),
                  {
                    ...itemRow(ITEM_B, 'کتاب', 1),
                    listId: SECOND_LIST_ID,
                    done: true,
                  },
                ],
              }),
            ),
          )
          .expect(HtmlLocator.role('link', { name: 'خرید هفتگی' }))
          .toExist()
          .expect(HtmlLocator.role('link', { name: 'وسایل سفر' }))
          .toExist()
          .expect(Locator.text('خصوصی'))
          .toExist()
          .expect(Locator.text('۰ از ۱ انجام‌شده'))
          .toExist()
          .expect(Locator.text('۱ از ۱ انجام‌شده'))
          .toExist()
      }),
  )

  it.effect('renders the detail rows and the add form', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ListPageNoDeps, { listId: LIST_ID })
      scene
        .loaded(
          'mirror',
          snapshotOf(
            mirrorSnapshot({
              lists: [listRow()],
              listItems: [itemRow(ITEM_A, 'نان', 1)],
            }),
          ),
        )
        .expect(HtmlLocator.role('heading', { name: 'خرید هفتگی' }))
        .toExist()
        .expect(HtmlLocator.role('checkbox', { name: 'تیک نان' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'جابه‌جایی نان' }))
        .toExist()
    }),
  )

  it.effect('opens the create dialog with the colour and icon pickers', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ListsPageNoDeps, {})
      scene
        .loaded('mirror', snapshotOf(mirrorSnapshot({ lists: [listRow()] })))
        .click(HtmlLocator.role('button', { name: 'فهرست تازه' }))
        .expect(HtmlLocator.role('radio', { name: 'رنگ #b45309' }))
        .toExist()
        .expect(HtmlLocator.role('radio', { name: 'نماد 🧹' }))
        .toExist()
    }),
  )
})
