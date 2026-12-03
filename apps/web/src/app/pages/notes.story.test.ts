import { Effect, Option } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { assert, describe, it } from '@effect/vitest'

import { emptyMirrorSnapshot } from '../../mirror'
import type { NoteRow, TagRow } from '../../mirror'
import type { SyncSnapshot } from '../data/sync'
import { initialSnapshot } from '../data/sync'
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
  SaveDraft,
  SaveNote,
  TrashEditedNote,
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

const loadedDetail = (
  overrides: {
    readonly title?: string
    readonly text?: string
    readonly isDraftApplied?: boolean
    readonly shouldClearDraft?: boolean
  } = {},
) => ({
  title: overrides.title ?? 'خرید دارو',
  text: overrides.text ?? 'قرص می‌روم و دارو می‌خورم',
  tagIds: [TAG_ID],
  isPinned: false,
  isArchived: false,
  isTrashed: false,
  visibility: 'private' as const,
  isOwner: true,
  version: 1,
  maybeSyncError: Option.none(),
  isDraftApplied: overrides.isDraftApplied ?? false,
  shouldClearDraft: overrides.shouldClearDraft ?? false,
})

describe('NotesPage', () => {
  it.effect('creates a note from the dialog and tells the parent', () =>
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

      return story
    })

  it.effect('autosaves the title and body after the debounce', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()

      assert.strictEqual(story.model.loadState, 'ready')
      assert.strictEqual(story.model.title, 'خرید دارو')

      story.send(NotePageMessage.UpdatedNoteText({ text: 'متن تازه' }))
      assert.strictEqual(story.model.draftRevision, 1)
      assert.strictEqual(story.model.saveRevision, 1)
      assert.isTrue(
        story.subscriptions.some(key => key.startsWith('notes-save')),
      )
      assert.isTrue(
        story.subscriptions.some(key => key.startsWith('notes-draft')),
      )

      story
        .send(NotePageMessage.TickedNoteSave({ revision: 1 }))
        .expectExact(SaveNote)

      assert.deepStrictEqual(story.pending[0]?.command.args, {
        noteId: NOTE_ID,
        title: 'خرید دارو',
        text: 'متن تازه',
        generation: 1,
      })

      story
        .resolve(
          SaveNote,
          NotePageMessage.CompletedSaveNote({
            noteId: NOTE_ID,
            title: 'خرید دارو',
            text: 'متن تازه',
            generation: 1,
          }),
        )
        .send(NotePageMessage.TickedNoteDraft({ revision: 1 }))
        .expectExact(SaveDraft)
        .resolve(
          SaveDraft,
          NotePageMessage.CompletedSaveNoteDraft({
            noteId: NOTE_ID,
            revision: 1,
          }),
        )

      assert.strictEqual(story.model.savedText, 'متن تازه')
      assert.strictEqual(story.model.saveState, 'saved')
    }),
  )

  it.effect(
    'reapplies a crash draft and schedules the save that commits it',
    () =>
      Effect.gen(function* () {
        const story = yield* Story.make(NotePageNoDeps, { noteId: NOTE_ID })

        story
          .loaded('mirror', snapshotOf())
          .expectExact(LoadNote)
          .resolve(
            LoadNote,
            NotePageMessage.CompletedLoadNote({
              noteId: NOTE_ID,
              maybeNote: Option.some(
                loadedDetail({
                  text: 'متن پیش‌نویس',
                  isDraftApplied: true,
                }),
              ),
            }),
          )

        assert.strictEqual(story.model.text, 'متن پیش‌نویس')
        assert.strictEqual(story.model.title, 'خرید دارو')
        assert.strictEqual(story.model.draftRevision, 1)
        assert.strictEqual(story.model.saveRevision, 1)
        assert.isTrue(
          story.subscriptions.some(key => key.startsWith('notes-save')),
        )

        story
          .send(NotePageMessage.TickedNoteDraft({ revision: 1 }))
          .expectExact(SaveDraft)
          .resolve(
            SaveDraft,
            NotePageMessage.CompletedSaveNoteDraft({
              noteId: NOTE_ID,
              revision: 1,
            }),
          )
      }),
  )

  it.effect('ignores a debounce tick from an older revision', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()

      story
        .send(NotePageMessage.UpdatedNoteText({ text: 'یک' }))
        .send(NotePageMessage.UpdatedNoteText({ text: 'دو' }))

      assert.strictEqual(story.model.saveRevision, 2)

      story.send(NotePageMessage.TickedNoteSave({ revision: 1 }))
      assert.strictEqual(story.pending.length, 0)
    }),
  )

  it.effect('issues the trash write only after the confirm dialog', () =>
    Effect.gen(function* () {
      const story = yield* openEditor()

      story.send(NotePageMessage.RequestedTrashNote())
      assert.isTrue(story.model.isTrashConfirmOpen)

      story
        .send(NotePageMessage.ConfirmedTrashNote())
        .expectExact(TrashEditedNote)
        .resolve(
          TrashEditedNote,
          NotePageMessage.CompletedTrashNote({ noteId: NOTE_ID }),
        )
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
  it.effect('renders the mirror rows as note links', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(NotesPageNoDeps, {})
      scene
        .loaded('mirror', snapshotOf())
        .expect(HtmlLocator.role('link', { name: 'خرید دارو' }))
        .toExist()
        .expect(HtmlLocator.role('link', { name: 'ایده‌های هفته' }))
        .toExist()
    }),
  )
})
