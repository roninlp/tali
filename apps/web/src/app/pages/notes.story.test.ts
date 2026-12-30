import { Effect, Option } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { assert, describe, it } from '@effect/vitest'

import { emptyMirrorSnapshot } from '../../mirror'
import type { NoteRow, TagRow } from '../../mirror'
import type { SyncSnapshot } from '../data/sync'
import { initialSnapshot } from '../data/sync'
import { FormatBody } from './note-commands'
import {
  CreateNote,
  LoadNote,
  NotePageEvents,
  NotePageMessage,
  NotePageNoDeps,
  NotesEvents,
  NotesMessage,
  NotesPageNoDeps,
  NotesTrashEvents,
  NotesTrashMessage,
  NotesTrashPageNoDeps,
  RestoreNote,
  noteStatus,
  SaveNote,
  TrashNote,
} from './notes'

/**
 * Story and Scene tests for the Notes screens.
 *
 * Stories assert what `update` does to the Model and which Commands it issues;
 * a Story never runs a Command, so each one is resolved with the message its
 * body would have produced. The one Scene checks that the index renders the
 * mirror's rows through the real view.
 */

const NOTE_ID = '0192f0a0-0000-7000-8000-000000000060'
const SECOND_NOTE_ID = '0192f0a0-0000-7000-8000-000000000061'
const TRASHED_NOTE_ID = '0192f0a0-0000-7000-8000-000000000063'
const TAG_ID = '0192f0a0-0000-7000-8000-000000000070'

const tagRow: TagRow = {
  id: TAG_ID,
  name: 'دارو',
  color: null,
}

const noteRow = (overrides: Partial<NoteRow> = {}): NoteRow => ({
  id: NOTE_ID,
  title: 'خرید دارو',
  text: 'قرص می‌روم و دارو می‌خورم',
  excerpt: 'قرص می‌روم و دارو می‌خورم',
  isPinned: false,
  isArchived: false,
  tagIds: [TAG_ID],
  updatedAt: '2026-10-20T09:30:00.000Z',
  deletedAt: null,
  version: 1,
  syncErrorCode: Option.none(),
  ...overrides,
})

const snapshotOf = (
  overrides: {
    readonly notes?: ReadonlyArray<NoteRow>
    readonly trashedNotes?: ReadonlyArray<NoteRow>
    readonly tags?: ReadonlyArray<TagRow>
  } = {},
): SyncSnapshot => ({
  ...initialSnapshot(),
  status: 'ready',
  maybeUserId: Option.some('u1'),
  hasHousehold: true,
  hasSyncedOnce: true,
  mirror: {
    ...emptyMirrorSnapshot(),
    notes: overrides.notes ?? [
      noteRow(),
      noteRow({
        id: SECOND_NOTE_ID,
        title: 'ایده‌های هفته',
        isPinned: true,
        updatedAt: '2026-10-21T09:30:00.000Z',
      }),
    ],
    trashedNotes: overrides.trashedNotes ?? [
      noteRow({
        id: TRASHED_NOTE_ID,
        title: 'یادداشت حذف‌شده',
        deletedAt: '2026-10-22T09:30:00.000Z',
      }),
    ],
    tags: overrides.tags ?? [tagRow],
  },
})

const edit = (
  overrides: Partial<{
    title: string
    text: string
    baseTitle: string
    baseText: string
    sequence: number
    version: number
  }> = {},
) => ({
  title: 'خرید دارو',
  text: 'قرص می‌روم و دارو می‌خورم',
  baseTitle: 'خرید دارو',
  baseText: 'قرص می‌روم و دارو می‌خورم',
  sequence: 0,
  version: 1,
  ...overrides,
})

const loadedDetail = (draft = edit()) => ({
  title: edit().title,
  text: edit().text,
  tagIds: [TAG_ID],
  isPinned: false,
  isArchived: false,
  isTrashed: false,
  visibility: 'private' as const,
  isOwner: true,
  version: 1,
  maybeSyncError: Option.none(),
  edit: draft,
  legacyConflict: false,
})

describe('NotesPage', () => {
  it.effect(
    'formats a new draft without creating or changing an existing note',
    () =>
      Effect.gen(function* () {
        const story = yield* Story.make(NotesPageNoDeps, { noteId: NOTE_ID })
        story
          .loaded('mirror', snapshotOf())
          .send(NotesMessage.RequestedCreateNote())
          .send(NotesMessage.UpdatedCreateText({ text: 'خرید' }))
          .send(NotesMessage.ClickedCreateFormat({ format: 'check' }))
          .expectExact(
            FormatBody.make({ id: 'create-note-body', format: 'check' }),
          )
          .resolve(FormatBody, undefined)

        assert.isTrue(story.model.isCreateOpen)
        assert.isFalse(story.model.isCreating)
        assert.strictEqual(story.model.selected, NOTE_ID)
      }),
  )

  it.effect('creates a note from the writing pane and tells the parent', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(NotesPageNoDeps, {})
      story.loaded('mirror', snapshotOf())

      story
        .send(NotesMessage.RequestedCreateNote())
        .send(NotesMessage.UpdatedCreateTitle({ title: 'خرید نان' }))
        .send(NotesMessage.UpdatedCreateText({ text: 'نان سنگک' }))
        .send(NotesMessage.SubmittedCreateNote())
        .expectExact(CreateNote)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        title: 'خرید نان',
        text: 'نان سنگک',
      })
      assert.isTrue(story.model.isCreating)

      story
        .resolve(CreateNote, { noteId: 'note-new' })
        .emitted(NotesEvents.CreatedNote({ noteId: 'note-new' }))

      assert.isFalse(story.model.isCreating)
      assert.isFalse(story.model.isCreateOpen)
      assert.strictEqual(story.model.announcement, 'یادداشت تازه ساخته شد')
    }),
  )

  it.effect(
    'filters by the tags the picker reports and toggles the archive',
    () =>
      Effect.gen(function* () {
        const story = yield* Story.make(NotesPageNoDeps, {})
        story.loaded('mirror', snapshotOf())

        story.send(NotesMessage.PickedTagFilter({ tagIds: [TAG_ID] }))
        assert.deepStrictEqual(story.model.selectedTagIds, [TAG_ID])

        story.send(NotesMessage.PickedTagFilter({ tagIds: [] }))
        assert.deepStrictEqual(story.model.selectedTagIds, [])

        story.send(NotesMessage.ToggledArchive({ open: true }))
        assert.isTrue(story.model.showArchived)
      }),
  )

  it.effect('confirms a row delete before issuing the trash write', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(NotesPageNoDeps, {})
      story.loaded('mirror', snapshotOf())

      story.send(NotesMessage.RequestedTrashNote({ noteId: NOTE_ID }))
      assert.deepStrictEqual(story.model.maybeTrashTarget, Option.some(NOTE_ID))

      story
        .send(NotesMessage.ConfirmedTrashNote())
        .expectExact(TrashNote)
        .resolve(TrashNote, { noteId: NOTE_ID })

      assert.deepStrictEqual(story.model.maybeTrashTarget, Option.none())
      assert.strictEqual(story.model.announcement, 'یادداشت به سطل زباله رفت')
    }),
  )

  it.effect(
    'refuses to close the create dialog while the write is in flight',
    () =>
      Effect.gen(function* () {
        const story = yield* Story.make(NotesPageNoDeps, {})
        story.loaded('mirror', snapshotOf())

        story
          .send(NotesMessage.RequestedCreateNote())
          .send(NotesMessage.UpdatedCreateText({ text: 'نان' }))
          .send(NotesMessage.SubmittedCreateNote())
          .expectExact(CreateNote)
          .keepPending(CreateNote)

        story.send(NotesMessage.RequestedCloseCreate())
        assert.isTrue(story.model.isCreateOpen)

        story.resolve(CreateNote, { noteId: 'note-new' })
        story.emitted(NotesEvents.CreatedNote({ noteId: 'note-new' }))
      }),
  )
})

describe('NotePage', () => {
  const openEditor = () =>
    Effect.gen(function* () {
      const story = yield* Story.make(NotePageNoDeps, { noteId: NOTE_ID })

      story
        .loaded('mirror', snapshotOf())
        .expectExact(LoadNote)
        .resolve(
          LoadNote,
          NotePageMessage.CompletedLoadNote({
            noteId: NOTE_ID,
            maybeNote: Option.some(loadedDetail()),
          }),
        )
        .emitted(NotePageEvents.Loaded({ noteId: NOTE_ID }))

      return story
    })

  it.effect(
    'journals both fields with a sequence and ignores superseded receipts',
    () =>
      Effect.gen(function* () {
        const story = yield* openEditor()
        const first = edit({ title: 'تازه', sequence: 1 })
        const second = edit({ ...first, text: 'متن', sequence: 2 })

        story
          .send(NotePageMessage.UpdatedNoteTitle({ title: first.title }))
          .expectExact(SaveNote)
        assert.deepStrictEqual(story.pending[0]?.command.args, {
          noteId: NOTE_ID,
          edit: first,
          immediate: false,
          blocked: false,
        })
        story
          .keepPending(SaveNote)
          .send(NotePageMessage.UpdatedNoteText({ text: second.text }))
          .expectExact(SaveNote, SaveNote)
        assert.deepStrictEqual(story.pending[1]?.command.args, {
          noteId: NOTE_ID,
          edit: second,
          immediate: false,
          blocked: false,
        })
        story.resolve(
          SaveNote,
          NotePageMessage.CompletedSaveNote({ noteId: NOTE_ID, edit: first }),
        )
        assert.strictEqual(story.model.saveState, 'saving')
        story.resolve(
          SaveNote,
          NotePageMessage.CompletedSaveNote({ noteId: NOTE_ID, edit: second }),
        )
        assert.strictEqual(story.model.savedTitle, second.title)
        assert.strictEqual(story.model.savedText, second.text)
        assert.strictEqual(story.model.saveState, 'saved')
      }),
  )

  it.effect('adopts a remote rename even when the body is unchanged', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()
      story.loaded(
        'mirror',
        snapshotOf({ notes: [noteRow({ title: 'تغییر نام', version: 2 })] }),
      )
      assert.strictEqual(story.model.title, 'تغییر نام')
      story
        .send(NotePageMessage.UpdatedNoteText({ text: 'من' }))
        .expectExact(SaveNote)

      const next = edit({
        title: 'تغییر نام',
        baseTitle: 'تغییر نام',
        text: 'من',
        sequence: 1,
        version: 2,
      })

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        noteId: NOTE_ID,
        edit: next,
        immediate: false,
        blocked: false,
      })
      story.resolve(
        SaveNote,
        NotePageMessage.CompletedSaveNote({ noteId: NOTE_ID, edit: next }),
      )
    }),
  )

  it.effect(
    'keeps unsaved typing alongside the competing version for comparison',
    () =>
      Effect.gen(function* () {
        const story = yield* openEditor()
        story
          .send(NotePageMessage.UpdatedNoteText({ text: 'من' }))
          .expectExact(SaveNote)
          .keepPending(SaveNote)
        story.loaded(
          'mirror',
          snapshotOf({
            notes: [noteRow({ title: 'همسر', text: 'دیگری', version: 2 })],
          }),
        )
        assert.strictEqual(story.model.title, 'همسر')
        assert.strictEqual(story.model.text, 'من')
        assert.deepStrictEqual(
          story.model.conflict,
          Option.some({ title: 'همسر', text: 'دیگری' }),
        )
        story.resolve(
          SaveNote,
          NotePageMessage.ConflictedNote({
            noteId: NOTE_ID,
            sequence: 1,
            remote: { title: 'همسر', text: 'دیگری' },
          }),
        )
      }),
  )

  it.effect('reopens a title and body draft and retries local failures', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(NotePageNoDeps, { noteId: NOTE_ID })
      const draft = edit({ title: 'عنوان', text: 'متن تازه', sequence: 12 })
      story
        .loaded('mirror', snapshotOf())
        .expectExact(LoadNote)
        .resolve(
          LoadNote,
          NotePageMessage.CompletedLoadNote({
            noteId: NOTE_ID,
            maybeNote: Option.some(loadedDetail(draft)),
          }),
        )
        .emitted(NotePageEvents.Loaded({ noteId: NOTE_ID }))
        .expectExact(SaveNote)
      assert.strictEqual(story.model.text, draft.text)
      assert.strictEqual(story.model.title, draft.title)
      story.resolve(
        SaveNote,
        NotePageMessage.FailedSaveNote({ noteId: NOTE_ID, sequence: 12 }),
      )
      assert.strictEqual(story.model.saveState, 'error')
      story.send(NotePageMessage.ClickedRetrySave()).expectExact(SaveNote)
      assert.deepStrictEqual(story.pending[0]?.command.args, {
        noteId: NOTE_ID,
        edit: draft,
        immediate: true,
        blocked: false,
      })
      story.resolve(
        SaveNote,
        NotePageMessage.CompletedSaveNote({ noteId: NOTE_ID, edit: draft }),
      )
    }),
  )

  it.effect('flushes the pending save at once when the tab hides', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()
      const draft = edit({ text: 'متن تازه', sequence: 1 })
      story
        .send(NotePageMessage.UpdatedNoteText({ text: draft.text }))
        .expectExact(SaveNote)
        .keepPending(SaveNote)
      story
        .send(NotePageMessage.FlushedNoteOnHide())
        .expectExact(SaveNote, SaveNote)
      assert.deepStrictEqual(story.pending[1]?.command.args, {
        noteId: NOTE_ID,
        edit: draft,
        immediate: true,
        blocked: false,
      })
      story
        .resolve(
          SaveNote,
          NotePageMessage.CompletedSaveNote({ noteId: NOTE_ID, edit: draft }),
        )
        .resolve(
          SaveNote,
          NotePageMessage.CompletedSaveNote({ noteId: NOTE_ID, edit: draft }),
        )
    }),
  )

  it('distinguishes local and server failures, pending, saving and synced', () => {
    assert.strictEqual(
      new Set([
        noteStatus('saved', false, false, false),
        noteStatus('saved', true, false, false),
        noteStatus('saving', false, false, false),
        noteStatus('error', false, false, false),
        noteStatus('saved', false, true, false),
      ]).size,
      5,
    )
  })

  it.effect('subscribes to host visibility and pagehide while editing', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()

      assert.include(story.subscriptions, 'effect/ui/html/visibility')
      assert.include(story.subscriptions, 'notes-pagehide')
    }),
  )

  it.effect('issues the trash write only after the confirm dialog', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()

      story.send(NotePageMessage.RequestedTrashNote())
      assert.isTrue(story.model.isTrashConfirmOpen)

      story
        .send(NotePageMessage.ConfirmedTrashNote())
        .expectExact(TrashNote)
        .resolve(TrashNote, { noteId: NOTE_ID })
        .emitted(NotePageEvents.Trashed({ noteId: NOTE_ID }))

      assert.isTrue(story.model.isTrashed)
    }),
  )

  it.effect('restores a trashed note through the RPC command', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()
      story.given(model => ({ ...model, isTrashed: true }))

      story
        .send(NotePageMessage.ClickedRestoreNote())
        .expectExact(RestoreNote)
        .resolve(RestoreNote, { noteId: NOTE_ID })

      assert.isFalse(story.model.isTrashed)
      assert.strictEqual(story.model.announcement, 'یادداشت بازگردانی شد')
    }),
  )
})

describe('NotesTrashPage', () => {
  it.effect('restores a trashed row through the RPC command', () =>
    Effect.gen(function* () {
      const story = yield* Story.make(NotesTrashPageNoDeps, {})
      story.loaded('mirror', snapshotOf())

      story
        .send(
          NotesTrashMessage.RequestedRestoreNote({ noteId: TRASHED_NOTE_ID }),
        )
        .expectExact(RestoreNote)

      assert.deepStrictEqual(
        story.model.maybeRestoringId,
        Option.some(TRASHED_NOTE_ID),
      )

      story
        .resolve(RestoreNote, { noteId: TRASHED_NOTE_ID })
        .emitted(NotesTrashEvents.Restored({ noteId: TRASHED_NOTE_ID }))

      assert.deepStrictEqual(story.model.maybeRestoringId, Option.none())
    }),
  )
})

describe('NotesPage Scene', () => {
  it.effect('mounts a batch of the library and expands on demand', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(NotesPageNoDeps, {})

      const notes = Array.from({ length: 51 }, (_, index) =>
        noteRow({ id: String(index), title: 'نمونه ' + index }),
      )

      const links = HtmlLocator.role('link', { name: /^نمونه/ })

      const more = HtmlLocator.role('button', {
        name: 'نمایش یادداشت‌های بیشتر',
      })

      scene
        .loaded('mirror', snapshotOf({ notes }))
        .expect(links)
        .toHaveCount(40)
      scene.click(more).expect(links).toHaveCount(51).expect(more).toBeAbsent()
    }),
  )

  it.effect('renders the mirror rows as note links', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(NotesPageNoDeps, {})
      scene
        .loaded('mirror', snapshotOf())
        .expect(HtmlLocator.role('link', { name: /^خرید دارو/ }))
        .toExist()
        .expect(HtmlLocator.role('link', { name: /^ایده‌های هفته/ }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'پین خرید دارو' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'دستورهای خرید دارو' }))
        .toExist()
    }),
  )
})
