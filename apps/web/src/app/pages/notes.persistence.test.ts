import 'fake-indexeddb/auto'
import { Effect, Fiber, Option } from 'effect'
import { TestClock } from 'effect/testing'

import { assert, it } from '@effect/vitest'
import { uuidV7 } from '@tali/domain'
import { type LocalStore, openLocalStore } from '@tali/sync-client'

import { noteJournal } from '../../lib/note-journal'
import { createNoteInMirror } from '../../lib/note-writes'
import { type Sync, SyncWriteError, initialSnapshot } from '../data/sync'
import { persistNoteEdit } from './notes'

const now = '2026-10-20T09:00:00.000Z'

const syncFor = (
  store: LocalStore,
): Pick<Sync['Service'], 'snapshot' | 'write'> => ({
  snapshot: Effect.succeed({
    ...initialSnapshot(),
    maybeUserId: Option.some(store.userId),
  }),
  write: run =>
    Effect.tryPromise({
      try: () => run(store, now),
      catch: () => new SyncWriteError({ message: 'quota' }),
    }),
})

const edit = {
  title: 'عنوان',
  text: 'متن تازه',
  version: 0,
  baseText: 'متن',
  baseTitle: '',
  sequence: 1,
}

for (const delay of [0, 40, 260, 800]) {
  it.effect(
    `commits both fields after route disposal at ${delay} ms and reopens offline`,
    () =>
      Effect.gen(function* () {
        const noteId = uuidV7()
        const userId = uuidV7()
        const store = yield* Effect.promise(() => openLocalStore(userId))
        yield* Effect.promise(() =>
          createNoteInMirror(store, noteId, now, {
            title: '',
            text: edit.baseText,
          }),
        )

        const fiber = yield* persistNoteEdit(syncFor(store), {
          noteId,
          edit,
          immediate: false,
          blocked: false,
        }).pipe(Effect.forkChild)

        yield* TestClock.adjust(delay)

        if (delay < 450) {
          assert.strictEqual(
            noteJournal(userId, noteId).read()?.title,
            edit.title,
          )
          assert.strictEqual(
            noteJournal(userId, noteId).read()?.text,
            edit.text,
          )
          assert.isUndefined(noteJournal('another-user', noteId).read())
        }

        yield* Fiber.interrupt(fiber)
        store.close()
        const reopened = yield* Effect.promise(() => openLocalStore(userId))
        const record = yield* Effect.promise(() => reopened.get('note', noteId))
        assert.strictEqual(record?.data.title, edit.title)
        assert.strictEqual(record?.data.plainText, edit.text)
        assert.isUndefined(noteJournal(userId, noteId).read())
        reopened.close()
      }),
  )
}

it.effect(
  'retains a failed local edit across navigation and clears it only after successful retry',
  () =>
    Effect.gen(function* () {
      const noteId = uuidV7()
      const store = yield* Effect.promise(() => openLocalStore(uuidV7()))
      yield* Effect.promise(() =>
        createNoteInMirror(store, noteId, now, {
          title: '',
          text: edit.baseText,
        }),
      )
      const args = { noteId, edit, immediate: true, blocked: false }

      const failed = yield* persistNoteEdit(
        {
          ...syncFor(store),
          write: () => Effect.fail(new SyncWriteError({ message: 'quota' })),
        },
        args,
      )

      assert.strictEqual(failed._tag, 'FailedSaveNote')
      assert.strictEqual(
        noteJournal(store.userId, noteId).read()?.title,
        edit.title,
      )
      const success = yield* persistNoteEdit(syncFor(store), args)
      assert.strictEqual(success._tag, 'CompletedSaveNote')
      assert.isUndefined(noteJournal(store.userId, noteId).read())
      store.close()
    }),
)

it.effect(
  'rebases typing that arrived while an earlier local write was waiting',
  () =>
    Effect.gen(function* () {
      const noteId = uuidV7()
      const store = yield* Effect.promise(() => openLocalStore(uuidV7()))
      yield* Effect.promise(() =>
        createNoteInMirror(store, noteId, now, {
          title: '',
          text: edit.baseText,
        }),
      )
      const sync = syncFor(store)

      const delayed: typeof sync = {
        snapshot: sync.snapshot,
        write: run => Effect.sleep(100).pipe(Effect.andThen(sync.write(run))),
      }

      const first = yield* persistNoteEdit(delayed, {
        noteId,
        edit,
        immediate: true,
        blocked: false,
      }).pipe(Effect.forkChild)

      yield* TestClock.adjust(1)
      const next = { ...edit, text: 'متن تازه و بیشتر', sequence: 2 }

      const second = yield* persistNoteEdit(sync, {
        noteId,
        edit: next,
        immediate: true,
        blocked: false,
      }).pipe(Effect.forkChild)

      yield* TestClock.adjust(101)
      yield* Fiber.join(first)
      const result = yield* Fiber.join(second)
      assert.strictEqual(result._tag, 'CompletedSaveNote')
      const record = yield* Effect.promise(() => store.get('note', noteId))
      assert.strictEqual(record?.data.plainText, next.text)
      assert.isUndefined(noteJournal(store.userId, noteId).read())
      store.close()
    }),
)
