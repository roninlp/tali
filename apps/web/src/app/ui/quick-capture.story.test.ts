import { Effect, Option } from 'effect'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import { mirrorSnapshot, mirrorList } from '../../mirror-fixtures'
import { defaultPreferences } from '../../preferences-model'
import { USER_ID, HOUSEHOLD_ID } from '../../test-fixtures'
import { initialSnapshot, type SyncSnapshot } from '../data/sync'
import { Message, ObserveEntry, StoreCapture, listKey } from './capture-state'
import { QuickCaptureNoDeps } from './quick-capture'

const props = {
  preferences: defaultPreferences(USER_ID, { timeZone: 'Asia/Tehran' }),
  today: '2026-10-30',
  householdId: HOUSEHOLD_ID,
}

const snapshot: SyncSnapshot = {
  ...initialSnapshot(),
  status: 'ready',
  hasHousehold: true,
  maybeUserId: Option.some(USER_ID),
  mirror: mirrorSnapshot({
    lists: [mirrorList({ id: 'list' })],
  }),
}

const page = Effect.gen(function* () {
  const story = yield* Story.make(QuickCaptureNoDeps, props)
  story.loaded('mirror', snapshot)

  return story
})

it.effect('shows all four destinations before the first keystroke', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(QuickCaptureNoDeps, props)
    scene.expect(HtmlLocator.placeholder('چه کاری؟')).toExist()
    scene.expectMount(ObserveEntry({}))
    scene.loaded('mirror', snapshot)

    for (const name of ['کار', 'خرید', 'هزینه', 'یادداشت']) {
      scene.expect(HtmlLocator.role('button', { name })).toExist()
    }
  }),
)

it.effect(
  'retains the active mode and its newer text through one delayed write and a double submit',
  () =>
    Effect.gen(function* () {
      const story = yield* page
      story
        .send(Message.UpdatedValue({ value: 'تماس' }))
        .send(Message.PickedKind({ kind: 'note' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .send(Message.UpdatedValue({ value: 'یک\nدو' }))
        .send(Message.Submitted())
        .expectExact(
          StoreCapture.make({
            draft: { kind: 'note', text: 'یک\nدو' },
            key: listKey(props),
          }),
          HtmlCommand.Focus,
        )
        .resolve(HtmlCommand.Focus, { found: true })
        .keepPending(StoreCapture)
        .send(Message.Submitted())
        .send(Message.UpdatedValue({ value: 'سه' }))
      assert.strictEqual(story.pending.length, 1)
      story.resolve(
        StoreCapture,
        Message.Completed({
          receipt: {
            kind: 'note',
            id: 'note-1',
            destination: 'یادداشت',
            listId: '',
            createdAt: '',
            queued: true,
          },
        }),
      )
      assert.strictEqual(story.model.drafts.task.text, 'تماس')
      assert.strictEqual(story.model.drafts.note.text, 'سه')
      assert.strictEqual(story.model.kind, 'note')
    }),
)

it.effect(
  'offers the failed draft when the next input has already started',
  () =>
    Effect.gen(function* () {
      const story = yield* page

      story
        .send(Message.UpdatedValue({ value: 'اول' }))
        .send(Message.Submitted())
        .resolve(HtmlCommand.Focus, { found: true })
        .keepPending(StoreCapture)
        .send(Message.UpdatedValue({ value: 'دوم' }))
        .resolve(StoreCapture, Message.Failed({ message: 'حافظه پر است' }))
      assert.strictEqual(story.model.drafts.task.text, 'دوم')
      assert.strictEqual(story.model.failed[0]?.before.task.text, 'اول')
      story
        .send(Message.UpdatedValue({ value: '' }))
        .send(Message.RetrievedDraft())
        .resolve(HtmlCommand.Focus, { found: true })
      assert.strictEqual(story.model.drafts.task.text, 'اول')
    }),
)

it.effect(
  'recovers missing list input and scopes the last destination to user and household',
  () =>
    Effect.gen(function* () {
      const story = yield* page
      story
        .send(Message.PickedKind({ kind: 'listItem' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .send(Message.RestoredList({ listId: 'list' }))
        .send(Message.UpdatedValue({ value: 'شیر' }))
        .loaded('mirror', { ...snapshot, mirror: mirrorSnapshot({}) })
        .send(Message.Submitted())
      assert.isNotNull(story.model.error)
      assert.strictEqual(story.model.drafts.listItem.text, 'شیر')
      assert.strictEqual(story.pending.length, 0)
      assert.notStrictEqual(
        listKey(props),
        listKey({ ...props, householdId: 'another' }),
      )
      assert.notStrictEqual(
        listKey(props),
        listKey({ ...props, preferences: defaultPreferences('another') }),
      )
    }),
)

it.effect(
  'opens the same offscreen draft in a sheet and keeps it on dismissal',
  () =>
    Effect.gen(function* () {
      const story = yield* page
      story
        .send(Message.UpdatedValue({ value: 'متن' }))
        .send(Message.ChangedVisibility({ offscreen: true, height: 120 }))
        .send(Message.RequestedEntry())
      assert.isTrue(story.model.sheet)
      story.send(Message.DismissedEntry())
      assert.isFalse(story.model.sheet)
      assert.strictEqual(story.model.drafts.task.text, 'متن')
    }),
)

it.effect(
  'restores a failed private note verbatim when there is no newer input',
  () =>
    Effect.gen(function* () {
      const story = yield* page
      const text = 'فردا\n\n  ABC'
      story
        .send(Message.PickedKind({ kind: 'note' }))
        .resolve(HtmlCommand.Focus, { found: true })
        .send(Message.UpdatedValue({ value: text }))
        .send(Message.Submitted())
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(StoreCapture, Message.Failed({ message: 'حافظه پر است' }))
      assert.deepStrictEqual(story.model.drafts.note, { text })
      assert.strictEqual(story.model.failed.length, 0)
      assert.isNull(story.model.pending)
    }),
)
