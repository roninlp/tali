import { Array, Clock, Effect, Option, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Subscription, UiSchema } from 'effect/ui'
import { Html, HtmlCommand, HtmlSubscription } from 'effect/ui/html'
import { Field, Form, Toggle } from 'effect/ui/kit'

import { uuidV7 } from '@tali/domain'
import type { LocalStore } from '@tali/sync-client'

import {
  editableNoteBody,
  noteTextFromData,
  noteTitleFromData,
  tagIdsOf,
} from '../../lib/note-body'
import {
  NoteEdit,
  reconcileNoteEdit,
  recoverNoteEdit,
} from '../../lib/note-draft'
import { noteJournal } from '../../lib/note-journal'
import { formatSelection, toggleChecklist } from '../../lib/note-markdown'
import {
  clearNoteDraft,
  createNoteInMirror,
  readNoteDraft,
  saveNoteContentInMirror,
  saveNoteDraft,
} from '../../lib/note-writes'
import { syncFailureMessage } from '../../lib/sync-copy'
import { createTagInMirror } from '../../lib/task-writes'
import { shareActionOf } from '../../lib/visibility-writes'
import { MirrorQuery, Sync, SyncWriteError } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { ConfirmDialog } from '../ui/confirm'
import { InlineAlert } from '../ui/feedback'
import { textField } from '../ui/field'
import { chevronRightIcon, pinIcon } from '../ui/icons'
import { QuickCapture } from '../ui/quick-capture'
import {
  STORE_NOT_READY,
  RESTORE_OFFLINE_MESSAGE,
  storeWriteError,
  withNoteStore,
  SetNotePinned,
  SetNoteArchived,
  SetNoteTags,
  SetNoteVisibility,
  TrashNote,
  RestoreNote,
  RetryNoteSync,
} from './note-commands'
import {
  liveRegion,
  pendingSet,
  tagPicker,
  tagChips,
  noteMenu,
  ContextProps,
} from './note-controls'
import { noteReader } from './note-reader'

const NoteDetail = Schema.Struct({
  title: Schema.String,
  text: Schema.String,
  tagIds: Schema.Array(Schema.String),
  isPinned: Schema.Boolean,
  isArchived: Schema.Boolean,
  isTrashed: Schema.Boolean,
  visibility: Schema.Literals(['private', 'shared']),
  isOwner: Schema.Boolean,
  version: Schema.Int,
  maybeSyncError: Schema.Option(Schema.String),
  edit: NoteEdit,
  legacyConflict: Schema.Boolean,
  rich: Schema.optional(Schema.Boolean),
})

type NoteDetail = typeof NoteDetail.Type

const optionalHousehold = (householdId: string | undefined) =>
  householdId ? { householdId } : {}

const Format = Schema.Literals([
  'bold',
  'italic',
  'link',
  'bullet',
  'ordered',
  'heading',
  'check',
])

const NoteFields = Schema.Struct({ title: Schema.String, text: Schema.String })
const BodyRef = Html.ref('NoteBody', 'textarea')
const focusBody = HtmlCommand.Focus.make({ ref: BodyRef }).pipe(Command.asNoop)

// NOTE EDITOR

export const NotePageMessage = UiSchema.TaggedEnum({
  MirrorSettled: {},
  CompletedLoadNote: {
    noteId: Schema.String,
    maybeNote: Schema.Option(NoteDetail),
  },
  FailedLoadNote: { message: Schema.String },
  UpdatedNoteTitle: { title: Schema.String },
  UpdatedNoteText: { text: Schema.String },
  CompletedSaveNote: { noteId: Schema.String, edit: NoteEdit },
  FailedSaveNote: { noteId: Schema.String, sequence: Schema.Int },
  ConflictedNote: {
    noteId: Schema.String,
    sequence: Schema.Int,
    remote: NoteFields,
  },
  ClickedRetrySave: {},
  ClickedResume: {},
  ClickedCopy: {},
  Copied: { success: Schema.Boolean },
  ClickedKeepCopy: {},
  CompletedKeepCopy: { noteId: Schema.String },
  FailedKeepCopy: {},
  ClickedMode: {},
  ClickedFormat: { format: Format },
  ClickedCheck: { index: Schema.Int },
  ClickedUndoCheck: {},
  ClickedConvert: {},
  SelectedForCapture: { text: Schema.String },
  ClosedCapture: {},
  ToggledMenu: { open: Schema.Boolean },
  ToggledTags: {},
  UpdatedTagName: { name: Schema.String },
  SubmittedTag: {},
  CompletedCreateTag: { tagId: Schema.String },
  FailedCreateTag: {},
  ToggledPinned: { noteId: Schema.String, isPinned: Schema.Boolean },
  CompletedSetPinned: { noteId: Schema.String, isPinned: Schema.Boolean },
  FailedSetPinned: { message: Schema.String },
  ToggledArchived: { noteId: Schema.String, isArchived: Schema.Boolean },
  CompletedSetArchived: { noteId: Schema.String, isArchived: Schema.Boolean },
  FailedSetArchived: { message: Schema.String },
  RequestedOpenTags: {},
  RequestedCloseTags: {},
  PickedTags: { tagIds: Schema.Array(Schema.String) },
  CompletedSetTags: {
    noteId: Schema.String,
    tagIds: Schema.Array(Schema.String),
  },
  FailedSetTags: { noteId: Schema.String, message: Schema.String },
  ToggledVisibility: { visibility: Schema.Literals(['private', 'shared']) },
  CompletedSetVisibility: {
    noteId: Schema.String,
    visibility: Schema.Literals(['private', 'shared']),
  },
  FailedSetVisibility: { message: Schema.String },
  RequestedTrashNote: {},
  RequestedCloseTrash: {},
  ConfirmedTrashNote: {},
  CompletedTrashNote: { noteId: Schema.String },
  FailedTrashNote: { noteId: Schema.String, message: Schema.String },
  ClickedRestoreNote: {},
  CompletedRestoreNote: { noteId: Schema.String },
  FailedRestoreNote: { message: Schema.String },
  ClickedRetrySync: {},
  CompletedRetrySync: { noteId: Schema.String },
  FailedRetrySync: { message: Schema.String },
  FlushedNoteOnHide: {},
})

export type NotePageMessage = typeof NotePageMessage.Type

export const NotePageEvents = UiSchema.TaggedEnum({
  Archived: { noteId: Schema.String },
  CreatedCopy: { noteId: Schema.String },
  Trashed: { noteId: Schema.String },
})

export type NotePageEvents = typeof NotePageEvents.Type

const loadNoteDetail = (
  store: LocalStore,
  noteId: string,
): Effect.Effect<NotePageMessage, SyncWriteError> =>
  Effect.tryPromise({
    try: async () => {
      const record = await store.get('note', noteId)

      if (record === undefined) {
        return NotePageMessage.CompletedLoadNote({
          noteId,
          maybeNote: Option.none(),
        })
      }

      const journal = noteJournal(store.userId, noteId)
      const cached = journal.read()
      const draft = cached ?? (await readNoteDraft(store, noteId))
      const serverText = noteTextFromData(record.data)
      const title = noteTitleFromData(record.data)

      const edit = recoverNoteEdit(
        draft,
        { title, text: serverText },
        record.version,
      )

      if (
        cached &&
        !reconcileNoteEdit(edit, { title, text: serverText }).dirty
      ) {
        journal.discard(cached)
      }

      return NotePageMessage.CompletedLoadNote({
        noteId,
        maybeNote: Option.some(
          NoteDetail.make({
            title,
            text: serverText,
            tagIds: tagIdsOf(record.data.tagIds),
            isPinned: record.data.isPinned === true,
            isArchived: record.data.isArchived === true,
            isTrashed: record.deletedAt !== null,
            visibility:
              record.data.visibility === 'shared' ? 'shared' : 'private',
            isOwner:
              record.data.ownerId === undefined ||
              record.data.ownerId === store.userId,
            version: record.version,
            maybeSyncError: Option.fromNullishOr(record.syncError?.code),
            edit,
            rich: !editableNoteBody(record.data.body),
            legacyConflict:
              draft !== undefined &&
              draft.baseText === undefined &&
              draft.version < record.version &&
              edit.text !== serverText,
          }),
        ),
      })
    },
    catch: storeWriteError,
  })

/** Read the mirror row and the crash draft, then reconcile them. */
export class LoadNote extends Command.Service<LoadNote>()('notes/LoadNote', {
  args: { noteId: Schema.String },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ noteId }: { readonly noteId: string }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot
          const maybeUserId = snapshot.maybeUserId

          if (Option.isNone(maybeUserId)) {
            return NotePageMessage.FailedLoadNote({
              message: STORE_NOT_READY,
            })
          }

          return yield* withNoteStore(maybeUserId.value, store =>
            loadNoteDetail(store, noteId),
          ).pipe(
            Effect.catch(error =>
              Effect.succeed(
                NotePageMessage.FailedLoadNote({
                  message: error.message,
                }),
              ),
            ),
          )
        })
    }),
  )
}

/**
 * Journal immediately, debounce only the mirror transaction. The per-user
 * buffer survives the route. On route disposal the interrupt ends the sleep
 * and the latest edit still commits before the command exits. No network
 * request is in the critical section.
 */
export class SaveNote extends Command.Service<SaveNote>()('notes/SaveNote', {
  args: {
    noteId: Schema.String,
    edit: NoteEdit,
    immediate: Schema.Boolean,
    blocked: Schema.Boolean,
  },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return args => persistNoteEdit(sync, args)
    }),
  )
}

export const persistNoteEdit = (
  sync: Pick<Sync['Service'], 'snapshot' | 'write'>,
  {
    noteId,
    edit,
    immediate,
    blocked,
  }: {
    readonly noteId: string
    readonly edit: NoteEdit
    readonly immediate: boolean
    readonly blocked: boolean
  },
) =>
  Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const { maybeUserId } = yield* sync.snapshot

      const failed = NotePageMessage.FailedSaveNote({
        noteId,
        sequence: edit.sequence,
      })

      if (Option.isNone(maybeUserId)) return failed

      const journal = noteJournal(maybeUserId.value, noteId)
      const now = yield* Clock.currentTimeMillis

      const durable = journal.write({
        ...edit,
        savedAt: new Date(now).toISOString(),
      })

      if (durable && !immediate && !blocked) {
        yield* Effect.exit(restore(Effect.sleep('450 millis')))
      }

      return yield* journal.serialize(
        Effect.gen(function* () {
          const latest = journal.latest()
          const done = NotePageMessage.CompletedSaveNote({ noteId, edit })

          if (latest?.sequence !== edit.sequence) return done

          return yield* sync
            .write(async (store, instant) => {
              if (store.userId !== maybeUserId.value)
                throw new Error(STORE_NOT_READY)

              if (!durable || blocked)
                await saveNoteDraft(store, noteId, latest)

              if (blocked) return done

              const result = await saveNoteContentInMirror(
                store,
                noteId,
                latest,
                instant,
                latest,
              )

              if (result === 'conflict') {
                const record = await store.get('note', noteId)

                if (!record) return failed

                return NotePageMessage.ConflictedNote({
                  noteId,
                  sequence: edit.sequence,
                  remote: {
                    title: noteTitleFromData(record.data),
                    text: noteTextFromData(record.data),
                  },
                })
              }

              journal.finish(latest)

              return NotePageMessage.CompletedSaveNote({
                noteId,
                edit: latest,
              })
            })
            .pipe(Effect.orElseSucceed(() => failed))
        }),
      )
    }),
  )

class KeepCopy extends Command.Service<KeepCopy>()('notes/KeepCopy', {
  args: { noteId: Schema.String, edit: NoteEdit },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ noteId, edit }) =>
        sync
          .write(async (store, now) => {
            const journal = noteJournal(store.userId, noteId)
            const entry = journal.read()

            const copyId = await createNoteInMirror(
              store,
              uuidV7(Date.parse(now)),
              now,
              edit,
            )

            if (entry?.sequence === edit.sequence) {
              journal.discard(entry)
            }

            try {
              const draft = await readNoteDraft(store, noteId)

              if (
                draft &&
                draft.text === edit.text &&
                (draft.sequence === undefined ||
                  draft.sequence === edit.sequence)
              ) {
                await clearNoteDraft(store, noteId)
              }
            } catch {
              // The private copy has already committed.
            }

            return copyId
          })
          .pipe(
            Effect.match({
              onSuccess: noteId =>
                NotePageMessage.CompletedKeepCopy({ noteId }),
              onFailure: () => NotePageMessage.FailedKeepCopy(),
            }),
          )
    }),
  )
}

class CreateTag extends Command.Service<CreateTag>()('notes/CreateTag', {
  args: { name: Schema.String },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ name }) =>
        sync
          .write((store, now) =>
            createTagInMirror(store, {
              name,
              id: uuidV7(Date.parse(now)),
              now,
            }),
          )
          .pipe(
            Effect.match({
              onSuccess: tagId => NotePageMessage.CompletedCreateTag({ tagId }),
              onFailure: () => NotePageMessage.FailedCreateTag(),
            }),
          )
    }),
  )
}

const CopyNote = Command.make(
  'notes/Copy',
  {
    args: { text: Schema.String },
  },
  ({ text }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
      Effect.isSuccess,
    ),
)

const selection = () => {
  const node = document.getElementById('note-body')

  return node instanceof HTMLTextAreaElement ? node : undefined
}

const ReadSelection = Command.make('notes/ReadSelection', { args: {} }, () =>
  Effect.sync(() => {
    const body = selection()

    return (
      body?.value.slice(body.selectionStart, body.selectionEnd).trim() ?? ''
    )
  }),
)

const FormatBody = Command.make(
  'notes/Format',
  { args: { format: Format } },
  ({ format }) =>
    Effect.sync(() => {
      const body = selection()

      if (body === undefined) return

      const range = formatSelection(
        body.value,
        body.selectionStart,
        body.selectionEnd,
        format,
      )

      body.focus({ preventScroll: true })
      body.setSelectionRange(range.start, range.end)

      // Browser insertText integrates with the textarea's native undo stack.
      if (!document.execCommand?.('insertText', false, range.value)) {
        body.setRangeText(range.value, range.start, range.end)
        body.dispatchEvent(new Event('input', { bubbles: true }))
      }

      body.setSelectionRange(range.from, range.to)
    }),
)

const pageHideEvents = (): Stream.Stream<NotePageMessage> => {
  if (typeof window === 'undefined') {
    return Stream.empty
  }

  return Stream.fromEventListener<Event>(window, 'pagehide').pipe(
    Stream.as(NotePageMessage.FlushedNoteOnHide()),
  )
}

const NotePageDef = Html.component({
  name: 'NotePage',
  props: Schema.Struct({
    noteId: Schema.String,
    ...ContextProps,
    startEditing: Schema.optional(Schema.Boolean),
  }),
  restore: false,
  model: Schema.Struct({
    noteId: Schema.String,
    loadState: Schema.Literals(['loading', 'ready', 'missing']),
    isLoadPending: Schema.Boolean,
    maybeLoadHint: Schema.Option(Schema.String),
    saveState: Schema.Literals(['idle', 'saving', 'saved', 'error']),
    title: Schema.String,
    text: Schema.String,
    savedTitle: Schema.String,
    savedText: Schema.String,
    baseVersion: Schema.Int,
    sequence: Schema.Int,
    conflict: Schema.Option(NoteFields),
    editing: Schema.Boolean,
    menuOpen: Schema.Boolean,
    tagsOpen: Schema.Boolean,
    tagName: Schema.String,
    captureText: Schema.String,
    checkUndo: Schema.Option(Schema.String),
    creatingCopy: Schema.Boolean,
    rich: Schema.Boolean,
    tagIds: Schema.Array(Schema.String),
    isPinned: Schema.Boolean,
    isArchived: Schema.Boolean,
    isTrashed: Schema.Boolean,
    visibility: Schema.Literals(['private', 'shared']),
    isOwner: Schema.Boolean,
    maybeActionError: Schema.Option(Schema.String),
    maybeSyncError: Schema.Option(Schema.String),
    isRetrying: Schema.Boolean,
    isRestoring: Schema.Boolean,
    isTrashing: Schema.Boolean,
    isTagPickerOpen: Schema.Boolean,
    isTrashConfirmOpen: Schema.Boolean,
    announcement: Schema.String,
  }),
  message: NotePageMessage,
  events: NotePageEvents,
  queries: {
    mirror: {
      query: MirrorQuery,
      args: () => ({}),
      onChange: result =>
        AsyncResult.isSuccess(result)
          ? NotePageMessage.MirrorSettled()
          : undefined,
    },
  },
})

interface EditModel {
  readonly noteId: string
  readonly title: string
  readonly text: string
  readonly savedTitle: string
  readonly savedText: string
  readonly sequence: number
  readonly baseVersion: number
  readonly conflict: Option.Option<typeof NoteFields.Type>
}

const currentEdit = (model: EditModel): NoteEdit => ({
  title: model.title,
  text: model.text,
  baseTitle: model.savedTitle,
  baseText: model.savedText,
  version: model.baseVersion,
  sequence: model.sequence,
})

const save = (model: EditModel, immediate = false) =>
  SaveNote.make({
    noteId: model.noteId,
    edit: currentEdit(model),
    blocked: Option.isSome(model.conflict),
    immediate,
  })

export const noteStatus = (
  state: 'idle' | 'saving' | 'saved' | 'error',
  pending: boolean,
  rejected: boolean,
  conflicted: boolean,
) => {
  if (state === 'error') return 'ذخیره روی دستگاه انجام نشد'

  if (conflicted) return 'نیاز به بررسی'

  if (state === 'saving') return 'در حال ذخیره…'

  if (rejected) return 'ذخیره روی دستگاه · رد شده در سرور'

  return pending ? 'ذخیره روی دستگاه · در انتظار همگام‌سازی' : 'همگام‌شده'
}

const assignTags = (noteId: string, tagIds: ReadonlyArray<string>) =>
  SetNoteTags.make({ noteId, tagIds }).pipe(
    Command.match({
      onSuccess: () => NotePageMessage.CompletedSetTags({ noteId, tagIds }),
      onFailure: error =>
        NotePageMessage.FailedSetTags({ noteId, message: error.message }),
    }),
  )

export const NotePageNoDeps = NotePageDef.make({
  init: $ => ({
    noteId: $.props.noteId,
    loadState: 'loading',
    isLoadPending: false,
    maybeLoadHint: Option.none(),
    saveState: 'idle',
    title: '',
    text: '',
    savedTitle: '',
    savedText: '',
    baseVersion: 0,
    sequence: 0,
    conflict: Option.none(),
    editing: $.props.startEditing === true,
    menuOpen: false,
    tagsOpen: false,
    tagName: '',
    captureText: '',
    checkUndo: Option.none(),
    creatingCopy: false,
    rich: false,
    tagIds: [],
    isPinned: false,
    isArchived: false,
    isTrashed: false,
    visibility: 'private',
    isOwner: false,
    maybeActionError: Option.none(),
    maybeSyncError: Option.none(),
    isRetrying: false,
    isRestoring: false,
    isTrashing: false,
    isTagPickerOpen: false,
    isTrashConfirmOpen: false,
    announcement: '',
  }),

  update: {
    MirrorSettled: $ => {
      const result = $.queries.mirror

      if (!AsyncResult.isSuccess(result)) {
        return $.model
      }

      const snapshot = result.value

      if (snapshot.status !== 'ready') {
        return $.model
      }

      if ($.model.loadState === 'loading' && !$.model.isLoadPending) {
        return $.evolve({ isLoadPending: true }).run(
          LoadNote.make({ noteId: $.props.noteId }),
        )
      }

      if ($.model.loadState !== 'ready') {
        return $.model
      }

      const maybeRow = Array.findFirst(
        Array.appendAll(snapshot.mirror.notes, snapshot.mirror.trashedNotes),
        row => row.id === $.props.noteId,
      )

      return Option.match(maybeRow, {
        onNone: () =>
          $.evolve({
            loadState: 'missing',
            maybeLoadHint: Option.some(
              'یادداشت حذف شده یا دسترسی شما تغییر کرده است.',
            ),
          }),
        onSome: row => {
          const model = $.model

          const flags = {
            isTrashed: row.deletedAt !== null,
            visibility: row.visibility ?? model.visibility,
            maybeSyncError: row.syncErrorCode,
            isPinned: row.isPinned,
            isArchived: row.isArchived,
            tagIds: row.tagIds,
          }

          if (row.version < model.baseVersion) return model

          const current = { title: row.rawTitle ?? row.title, text: row.text }
          const merged = reconcileNoteEdit(currentEdit(model), current)

          // A mirror refresh can precede the save receipt. A same-version
          // optimistic write is reconciled by that receipt.
          if (model.saveState === 'saving' && row.version === model.baseVersion)
            return $.evolve(flags)

          return $.evolve({
            ...flags,
            baseVersion: row.version,
            title: merged.title,
            text: merged.text,
            savedTitle: merged.baseTitle,
            savedText: merged.baseText,
            conflict:
              merged.conflict || (Option.isSome(model.conflict) && merged.dirty)
                ? Option.some(current)
                : Option.none(),
            checkUndo:
              model.text === merged.text ? model.checkUndo : Option.none(),
          })
        },
      })
    },

    CompletedLoadNote: ($, { noteId, maybeNote }) => {
      if (noteId !== $.props.noteId || $.model.loadState !== 'loading') {
        return $.model
      }

      const maybeOnline = AsyncResult.isSuccess($.queries.mirror)
        ? $.queries.mirror.value.isOnline
        : true

      return Option.match(maybeNote, {
        onNone: () =>
          $.evolve({
            loadState: 'missing',
            isLoadPending: false,
            maybeLoadHint: Option.some(
              maybeOnline
                ? 'این یادداشت پیدا نشد؛ شاید حذف شده باشد.'
                : 'این یادداشت روی این دستگاه نیست و اتصال هم برقرار نیست.',
            ),
          }),
        onSome: note => {
          const merged = reconcileNoteEdit(note.edit, note)

          const conflict =
            merged.conflict ||
            note.legacyConflict ||
            (note.rich === true && merged.text !== note.text)

          const edit = {
            ...note.edit,
            title: merged.title,
            text: merged.text,
            baseTitle: merged.baseTitle,
            baseText: merged.baseText,
          }

          const next = $.evolve({
            loadState: 'ready',
            isLoadPending: false,
            maybeLoadHint: Option.none(),
            maybeActionError: Option.none(),
            maybeSyncError: note.maybeSyncError,
            title: merged.title,
            text: merged.text,
            savedTitle: merged.baseTitle,
            savedText: merged.baseText,
            sequence: edit.sequence,
            conflict: conflict
              ? Option.some({ title: note.title, text: note.text })
              : Option.none(),
            rich: note.rich === true,
            editing:
              $.model.editing ||
              (note.title === '' && note.text === '') ||
              merged.dirty,
            baseVersion: note.version,
            tagIds: note.tagIds,
            isPinned: note.isPinned,
            isArchived: note.isArchived,
            isTrashed: note.isTrashed,
            visibility: note.visibility,
            isOwner: note.isOwner,
            saveState:
              merged.dirty && !conflict && !note.isTrashed ? 'saving' : 'idle',
          })

          return merged.dirty && !conflict && !note.isTrashed
            ? next.run(
                SaveNote.make({
                  noteId,
                  edit,
                  immediate: true,
                  blocked: false,
                }),
              )
            : next
        },
      })
    },

    FailedLoadNote: ($, { message }) => {
      if ($.model.loadState !== 'loading') {
        return $.model
      }

      return $.evolve({
        loadState: 'missing',
        isLoadPending: false,
        maybeLoadHint: Option.some(
          message === '' ? 'خواندن یادداشت ممکن نشد.' : message,
        ),
      })
    },

    UpdatedNoteTitle: ($, { title }) => {
      const model = $.model

      if (
        model.loadState !== 'ready' ||
        model.isTrashed ||
        model.isTrashing ||
        model.creatingCopy
      )
        return model

      const change = { title, sequence: model.sequence + 1 }

      return $.evolve({ ...change, saveState: 'saving' }).run(
        save({ ...model, ...change }),
      )
    },

    UpdatedNoteText: ($, { text }) => {
      const model = $.model

      if (
        model.loadState !== 'ready' ||
        model.isTrashed ||
        model.isTrashing ||
        model.creatingCopy
      )
        return model

      const change = { text, sequence: model.sequence + 1 }

      return $.evolve({
        ...change,
        saveState: 'saving',
        checkUndo: Option.none(),
      }).run(save({ ...model, ...change }))
    },

    CompletedSaveNote: ($, { noteId, edit }) => {
      const model = $.model

      if (noteId !== model.noteId || model.sequence !== edit.sequence)
        return model

      if (Option.isSome(model.conflict)) return $.evolve({ saveState: 'idle' })

      return $.evolve({
        savedTitle:
          edit.title === edit.baseTitle ? model.savedTitle : edit.title,
        savedText: edit.text === edit.baseText ? model.savedText : edit.text,
        saveState: 'saved',
      })
    },

    FailedSaveNote: ($, { noteId, sequence }) =>
      noteId === $.model.noteId && sequence === $.model.sequence
        ? $.evolve({ saveState: 'error' })
        : $.model,
    ConflictedNote: ($, { noteId, sequence, remote }) =>
      noteId === $.model.noteId && sequence === $.model.sequence
        ? $.evolve({ conflict: Option.some(remote), saveState: 'idle' })
        : $.model,
    ClickedRetrySave: $ =>
      $.evolve({ saveState: 'saving' }).run(save($.model, true)),
    ClickedCopy: $ =>
      $.run(
        CopyNote.make({
          text: [$.model.title, $.model.text].filter(Boolean).join('\n'),
        }).pipe(Command.map(success => NotePageMessage.Copied({ success }))),
      ),
    Copied: ($, { success }) =>
      success
        ? $.evolve({
            announcement: 'نوشته کپی شد',
            maybeActionError: Option.none(),
          })
        : $.evolve({
            maybeActionError: Option.some(
              'دسترسی به کلیپ‌بورد ممکن نیست. متن را انتخاب و کپی کنید.',
            ),
          }),
    ClickedKeepCopy: $ =>
      $.model.creatingCopy
        ? $.model
        : $.evolve({ creatingCopy: true }).run(
            KeepCopy.make({
              noteId: $.model.noteId,
              edit: currentEdit($.model),
            }),
          ),
    CompletedKeepCopy: ($, { noteId }) =>
      $.evolve({ creatingCopy: false }).emit(
        NotePageEvents.CreatedCopy({ noteId }),
      ),
    FailedKeepCopy: $ =>
      $.evolve({
        creatingCopy: false,
        maybeActionError: Option.some('رونوشت ذخیره نشد. دوباره تلاش کنید.'),
      }),
    ClickedResume: $ => $.evolve({ editing: true }).run(focusBody),
    ClickedMode: $ =>
      $.model.editing
        ? $.evolve({ editing: false })
        : $.evolve({ editing: true }).run(focusBody),
    ClickedFormat: ($, { format }) =>
      $.run(FormatBody.make({ format }).pipe(Command.asNoop)),
    ClickedCheck: ($, { index }) => {
      const model = $.model

      if (model.isTrashed || model.creatingCopy) return model

      const change = {
        text: toggleChecklist(model.text, index),
        sequence: model.sequence + 1,
      }

      return $.evolve({
        ...change,
        checkUndo: Option.some(model.text),
        saveState: 'saving',
      }).run(save({ ...model, ...change }))
    },
    ClickedUndoCheck: $ => {
      const model = $.model

      if (Option.isNone(model.checkUndo) || model.isTrashed) return model

      const change = {
        text: model.checkUndo.value,
        sequence: model.sequence + 1,
      }

      return $.evolve({
        ...change,
        checkUndo: Option.none(),
        saveState: 'saving',
      }).run(save({ ...model, ...change }))
    },
    ClickedConvert: $ =>
      $.run(
        ReadSelection.make({}).pipe(
          Command.map(text => NotePageMessage.SelectedForCapture({ text })),
        ),
      ),
    SelectedForCapture: ($, { text }) =>
      $.evolve({
        captureText: text,
        maybeActionError:
          text === ''
            ? Option.some('ابتدا بخشی از متن را برای تبدیل انتخاب کنید.')
            : Option.none(),
      }),
    ClosedCapture: $ => $.evolve({ captureText: '' }),
    ToggledMenu: ($, { open }) => $.evolve({ menuOpen: open }),
    ToggledTags: $ => $.evolve({ tagsOpen: !$.model.tagsOpen }),
    UpdatedTagName: ($, { name }) => $.evolve({ tagName: name }),
    SubmittedTag: $ => {
      const name = $.model.tagName.trim()

      if (!name || $.model.isTrashed) return $.model

      const existing = AsyncResult.isSuccess($.queries.mirror)
        ? $.queries.mirror.value.mirror.tags.find(tag => tag.name === name)
        : undefined

      return existing
        ? $.evolve({ tagName: '' }).run(
            assignTags($.model.noteId, [
              ...new Set([...$.model.tagIds, existing.id]),
            ]),
          )
        : $.run(CreateTag.make({ name }))
    },
    CompletedCreateTag: ($, { tagId }) =>
      $.evolve({ tagName: '' }).run(
        assignTags($.model.noteId, [...new Set([...$.model.tagIds, tagId])]),
      ),
    FailedCreateTag: $ =>
      $.evolve({ maybeActionError: Option.some('ساخت برچسب انجام نشد.') }),
    ToggledPinned: ($, { noteId, isPinned }) =>
      $.run(
        SetNotePinned.make({ noteId, isPinned }).pipe(
          Command.match({
            onSuccess: () =>
              NotePageMessage.CompletedSetPinned({ noteId, isPinned }),
            onFailure: error =>
              NotePageMessage.FailedSetPinned({
                message: error.message,
              }),
          }),
        ),
      ),

    CompletedSetPinned: ($, { isPinned }) =>
      $.evolve({ isPinned, maybeActionError: Option.none() }),

    FailedSetPinned: ($, { message }) =>
      $.evolve({ maybeActionError: Option.some(message) }),

    ToggledArchived: ($, { noteId, isArchived }) => {
      if ($.model.loadState !== 'ready' || $.model.isTrashed) {
        return $.model
      }

      return $.run(
        SetNoteArchived.make({ noteId, isArchived }).pipe(
          Command.match({
            onSuccess: () =>
              NotePageMessage.CompletedSetArchived({ noteId, isArchived }),
            onFailure: error =>
              NotePageMessage.FailedSetArchived({ message: error.message }),
          }),
        ),
      )
    },
    CompletedSetArchived: ($, { noteId, isArchived }) =>
      isArchived
        ? $.evolve({ isArchived, maybeActionError: Option.none() }).emit(
            NotePageEvents.Archived({ noteId }),
          )
        : $.evolve({ isArchived, maybeActionError: Option.none() }),

    FailedSetArchived: ($, { message }) =>
      $.evolve({ maybeActionError: Option.some(message) }),

    RequestedOpenTags: $ => $.evolve({ isTagPickerOpen: true }),
    RequestedCloseTags: $ => $.evolve({ isTagPickerOpen: false }),

    PickedTags: ($, { tagIds }) => {
      if ($.model.loadState !== 'ready' || $.model.isTrashed) {
        return $.model
      }

      return $.run(assignTags($.props.noteId, tagIds))
    },

    CompletedSetTags: ($, { tagIds }) =>
      $.evolve({ tagIds, maybeActionError: Option.none() }),

    FailedSetTags: ($, { message }) =>
      $.evolve({ maybeActionError: Option.some(message) }),

    ToggledVisibility: ($, { visibility }) => {
      if (
        $.model.loadState !== 'ready' ||
        $.model.isTrashed ||
        !$.model.isOwner
      ) {
        return $.model
      }

      return $.evolve({ maybeActionError: Option.none() }).run(
        SetNoteVisibility.make({
          noteId: $.props.noteId,
          visibility,
        }).pipe(
          Command.match({
            onSuccess: () =>
              NotePageMessage.CompletedSetVisibility({
                noteId: $.props.noteId,
                visibility,
              }),
            onFailure: error =>
              NotePageMessage.FailedSetVisibility({
                message: error.message,
              }),
          }),
        ),
      )
    },

    CompletedSetVisibility: ($, { visibility }) =>
      $.evolve({ visibility, maybeActionError: Option.none() }),

    FailedSetVisibility: ($, { message }) =>
      $.evolve({ maybeActionError: Option.some(message) }),

    RequestedTrashNote: $ => $.evolve({ isTrashConfirmOpen: true }),

    RequestedCloseTrash: $ => $.evolve({ isTrashConfirmOpen: false }),

    ConfirmedTrashNote: $ => {
      if (
        $.model.loadState !== 'ready' ||
        $.model.isTrashed ||
        $.model.isTrashing ||
        $.model.saveState === 'saving' ||
        $.model.saveState === 'error' ||
        Option.isSome($.model.conflict)
      ) {
        return $.model
      }

      return $.evolve({
        isTrashConfirmOpen: false,
        isTrashing: true,

        maybeActionError: Option.none(),
      }).run(
        TrashNote.make({ noteId: $.props.noteId }).pipe(
          Command.match({
            onSuccess: ({ noteId }) =>
              NotePageMessage.CompletedTrashNote({ noteId }),
            onFailure: error =>
              NotePageMessage.FailedTrashNote({
                noteId: $.props.noteId,
                message: error.message,
              }),
          }),
        ),
      )
    },

    CompletedTrashNote: ($, { noteId }) =>
      $.evolve({
        isTrashing: false,
        isTrashed: true,
        announcement: 'یادداشت به سطل زباله رفت',
      }).emit(NotePageEvents.Trashed({ noteId })),

    FailedTrashNote: ($, { message }) =>
      $.evolve({
        isTrashing: false,
        isTrashConfirmOpen: false,

        maybeActionError: Option.some(message),
      }),

    ClickedRestoreNote: $ => {
      const maybeOnline = AsyncResult.isSuccess($.queries.mirror)
        ? $.queries.mirror.value.isOnline
        : true

      if (!maybeOnline) {
        return $.evolve({
          maybeActionError: Option.some(RESTORE_OFFLINE_MESSAGE),
        })
      }

      return $.evolve({
        isRestoring: true,
        maybeActionError: Option.none(),
      }).run(
        RestoreNote.make({ noteId: $.props.noteId }).pipe(
          Command.match({
            onSuccess: () =>
              NotePageMessage.CompletedRestoreNote({
                noteId: $.props.noteId,
              }),
            onFailure: error =>
              NotePageMessage.FailedRestoreNote({
                message: error.message,
              }),
          }),
        ),
      )
    },

    CompletedRestoreNote: $ =>
      $.evolve({
        isRestoring: false,
        isTrashed: false,
        maybeActionError: Option.none(),
        announcement: 'یادداشت بازگردانی شد',
      }),

    FailedRestoreNote: ($, { message }) =>
      $.evolve({
        isRestoring: false,
        maybeActionError: Option.some(message),
      }),

    ClickedRetrySync: $ =>
      $.evolve({
        isRetrying: true,
        maybeActionError: Option.none(),
      }).run(
        RetryNoteSync.make({ noteId: $.props.noteId }).pipe(
          Command.match({
            onSuccess: () =>
              NotePageMessage.CompletedRetrySync({
                noteId: $.props.noteId,
              }),
            onFailure: error =>
              NotePageMessage.FailedRetrySync({
                message: error.message,
              }),
          }),
        ),
      ),

    CompletedRetrySync: $ =>
      $.evolve({ isRetrying: false, maybeSyncError: Option.none() }),

    FailedRetrySync: ($, { message }) =>
      $.evolve({
        isRetrying: false,
        maybeActionError: Option.some(message),
      }),

    FlushedNoteOnHide: $ =>
      $.model.loadState === 'ready' &&
      !$.model.isTrashed &&
      $.model.saveState === 'saving'
        ? $.run(save($.model, true))
        : $.model,
  },

  subscriptions: ({ model }) => [
    model.loadState === 'ready' && !model.isTrashed
      ? Subscription.make('notes-pagehide', pageHideEvents())
      : undefined,
    model.loadState === 'ready' && !model.isTrashed
      ? HtmlSubscription.onVisibility(visible =>
          visible ? undefined : NotePageMessage.FlushedNoteOnHide(),
        )
      : undefined,
  ],

  head: () => [Head.title('یادداشت | تالی')],

  view: (h, model) => {
    const snapshot = AsyncResult.isSuccess(h.queries.mirror)
      ? h.queries.mirror.value
      : undefined

    const tags = snapshot?.mirror.tags ?? []
    const pending = pendingSet(snapshot?.pendingKeys ?? []).has(model.noteId)
    const maybeSyncError = Option.getOrUndefined(model.maybeSyncError)
    const conflict = Option.getOrUndefined(model.conflict)
    const share = shareActionOf(model.visibility)
    const ready = model.loadState === 'ready'
    const disabled = model.isTrashed || model.isTrashing || model.creatingCopy
    const editable = ready && !disabled
    const editing = model.editing && !model.isTrashed && !model.rich

    const status = noteStatus(
      model.saveState,
      pending,
      maybeSyncError !== undefined,
      conflict !== undefined,
    )

    const tools: ReadonlyArray<{
      format: typeof Format.Type
      label: string
      symbol: string
    }> = [
      { format: 'heading', label: 'تیتر', symbol: 'H' },
      { format: 'bold', label: 'پررنگ', symbol: 'B' },
      { format: 'italic', label: 'مورب', symbol: 'I' },
      { format: 'link', label: 'پیوند', symbol: '↗' },
      { format: 'bullet', label: 'فهرست', symbol: '• ≡' },
      { format: 'ordered', label: 'فهرست شماره‌دار', symbol: '۱ ≡' },
      { format: 'check', label: 'چک‌لیست', symbol: '☑' },
    ]

    return h.section
      .class('grid min-w-0 content-start gap-3')
      .attr('aria-label', 'یادداشت')
      .children(
        h.header.class('flex min-w-0 flex-wrap items-center gap-1').children(
          h.a
            .attr('href', AppRoute.Notes.href())
            .class('btn btn-ghost min-h-11 gap-1 px-2')
            .children(chevronRightIcon(h, 'size-4'), 'یادداشت‌ها'),
          editable && !model.rich
            ? actionButton(h, {
                variant: 'soft',
                class: 'ms-auto min-h-11 px-3',
                onClick: NotePageMessage.ClickedMode(),
              }).children(editing ? 'خواندن' : 'ویرایش')
            : undefined,
          editable
            ? Toggle(h, {
                props: { pressed: model.isPinned },
                onToggle: ({ pressed }) =>
                  NotePageMessage.ToggledPinned({
                    noteId: model.noteId,
                    isPinned: pressed,
                  }),
              })
                .class(
                  'btn btn-ghost size-11 p-0 aria-pressed:bg-primary/10 aria-pressed:text-primary',
                )
                .attr('aria-label', 'پین یادداشت')
                .children(pinIcon(h, 'size-5'))
            : undefined,
          editable
            ? noteMenu(h, {
                key: 'note-menu',
                label: 'دستورهای یادداشت',
                open: model.menuOpen,
                show: NotePageMessage.ToggledMenu({ open: true }),
                hide: NotePageMessage.ToggledMenu({ open: false }),
                actions: [
                  {
                    value: 'tags',
                    label: 'برچسب‌ها',
                    message: NotePageMessage.ToggledTags(),
                  },
                  {
                    value: 'copy',
                    label: 'کپی نوشته',
                    message: NotePageMessage.ClickedCopy(),
                  },
                  ...(model.isOwner
                    ? [
                        {
                          value: 'visibility',
                          label: share.label,
                          message: NotePageMessage.ToggledVisibility({
                            visibility: share.next,
                          }),
                        },
                      ]
                    : []),
                  {
                    value: 'archive',
                    label: model.isArchived ? 'بازگردانی از آرشیو' : 'آرشیو',
                    message: NotePageMessage.ToggledArchived({
                      noteId: model.noteId,
                      isArchived: !model.isArchived,
                    }),
                  },
                  ...(conflict ||
                  model.saveState === 'error' ||
                  model.saveState === 'saving'
                    ? []
                    : [
                        {
                          value: 'trash',
                          label: 'حذف و انتقال به سطل زباله',
                          message: NotePageMessage.RequestedTrashNote(),
                        },
                      ]),
                ],
              })
            : undefined,
          ready
            ? h.div
                .class(
                  'flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-2 text-xs leading-6 text-base-content/75',
                )
                .children(
                  h.span
                    .class('font-medium text-base-content')
                    .children(
                      model.visibility === 'shared' ? 'مشترک با خانه' : 'خصوصی',
                    ),
                  model.isArchived ? h.span.children('آرشیو') : undefined,
                  h.span
                    .attr('role', 'status')
                    .class(
                      model.saveState === 'error' || maybeSyncError
                        ? 'text-error'
                        : '',
                    )
                    .children(status),
                  tagChips(h, tags, model.tagIds),
                )
            : undefined,
        ),
        !ready
          ? h.p
              .attr('role', 'status')
              .children(
                Option.getOrElse(
                  model.maybeLoadHint,
                  () => 'در حال باز کردن یادداشت…',
                ),
              )
          : undefined,
        ready
          ? h.div.class('grid min-w-0 gap-3').children(
              model.isTrashed
                ? h.section
                    .class('notice notice-warning m-0 items-start')
                    .children(
                      h.div.class('grid gap-2').children(
                        h.p
                          .class('m-0 font-medium')
                          .children('این یادداشت در سطل زباله است.'),
                        h.div
                          .class('flex flex-wrap items-center gap-2')
                          .children(
                            actionButton(h, {
                              onClick: NotePageMessage.ClickedRestoreNote(),
                              loading: model.isRestoring,
                            }).children(
                              model.isRestoring
                                ? 'در حال بازگردانی…'
                                : 'بازگردانی',
                            ),
                            h.a
                              .attr('href', AppRoute.NotesTrash.href())
                              .class('btn btn-ghost')
                              .children('سطل زباله'),
                          ),
                      ),
                    )
                : undefined,
              maybeSyncError === undefined
                ? undefined
                : h.section
                    .attr('role', 'alert')
                    .class('notice notice-error m-0 items-start')
                    .children(
                      h.div.class('grid gap-2').children(
                        h.p
                          .class('m-0 leading-8')
                          .children(syncFailureMessage(maybeSyncError)),
                        h.p
                          .class('m-0 text-[0.82rem] opacity-80')
                          .children(
                            'این یادداشت فعلاً فقط روی این دستگاه ذخیره شده است.',
                          ),
                        h.div.children(
                          actionButton(h, {
                            onClick: NotePageMessage.ClickedRetrySync(),
                            loading: model.isRetrying,
                          }).children(
                            model.isRetrying ? 'در حال تلاش…' : 'تلاش دوباره',
                          ),
                        ),
                      ),
                    ),
              InlineAlert(h, Option.getOrUndefined(model.maybeActionError)),
              model.saveState === 'error'
                ? h.div
                    .attr('role', 'alert')
                    .class('notice notice-error grid gap-2')
                    .children(
                      h.p
                        .class('m-0')
                        .children(
                          'ذخیره روی دستگاه انجام نشد. پیش از خروج، نوشته را کپی کنید یا دوباره تلاش کنید.',
                        ),
                      h.div.class('flex flex-wrap gap-2').children(
                        actionButton(h, {
                          onClick: NotePageMessage.ClickedRetrySave(),
                        }).children('تلاش دوباره'),
                        actionButton(h, {
                          variant: 'outline',
                          onClick: NotePageMessage.ClickedCopy(),
                        }).children('کپی نوشته'),
                        actionButton(h, {
                          variant: 'ghost',
                          onClick: NotePageMessage.ClickedResume(),
                        }).children('ادامهٔ ویرایش'),
                      ),
                    )
                : undefined,
              conflict
                ? h.section
                    .class('grid gap-2 rounded-xl border border-warning p-3')
                    .children(
                      h.strong.children('دو ویرایش هم‌زمان'),
                      h.p
                        .class('m-0 text-sm leading-7')
                        .children(
                          'نوشتهٔ شما پایین صفحه است. برای نگه داشتن هر دو نسخه، نوشتهٔ خودتان را در یک یادداشت خصوصی ذخیره کنید.',
                        ),
                      h.details
                        .class('rounded-lg bg-base-200 p-2')
                        .children(
                          h.summary
                            .class('cursor-pointer py-2')
                            .children('مقایسه با نسخهٔ دیگر'),
                          h.strong.attr('dir', 'auto').children(conflict.title),
                          h.p
                            .attr('dir', 'auto')
                            .class(
                              'max-h-56 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]',
                            )
                            .children(conflict.text),
                        ),
                      h.div.class('flex flex-wrap gap-2').children(
                        actionButton(h, {
                          onClick: NotePageMessage.ClickedKeepCopy(),
                          loading: model.creatingCopy,
                        }).children('ذخیرهٔ رونوشت خصوصی'),
                        actionButton(h, {
                          variant: 'ghost',
                          onClick: NotePageMessage.ClickedCopy(),
                        }).children('کپی نوشته'),
                      ),
                    )
                : undefined,
              model.rich && !conflict && !model.isTrashed
                ? h.div.class('grid gap-2').children(
                    h.p
                      .class('m-0 text-sm leading-7')
                      .children(
                        'برای حفظ قالب اصلی این یادداشت، متن را در رونوشت خصوصی ویرایش کنید.',
                      ),
                    actionButton(h, {
                      variant: 'outline',
                      class: 'w-fit',
                      loading: model.creatingCopy,
                      onClick: NotePageMessage.ClickedKeepCopy(),
                    }).children('ساخت رونوشت خصوصی'),
                  )
                : undefined,
              model.tagsOpen && editable
                ? h.div.class('panel grid min-w-0 gap-2 p-3').children(
                    tagPicker(h, tags, {
                      key: 'note-editor-tags',
                      open: model.isTagPickerOpen,
                      value: model.tagIds,
                      label: 'برچسب‌ها',
                      placeholder: 'انتخاب برچسب',
                      onOpen: NotePageMessage.RequestedOpenTags(),
                      onClose: NotePageMessage.RequestedCloseTags(),
                      onPick: tagIds => NotePageMessage.PickedTags({ tagIds }),
                    }),
                    Form(h, {
                      onEmit: {
                        Submitted: () => NotePageMessage.SubmittedTag(),
                      },
                      view: form =>
                        form
                          .root(
                            h.form.class(
                              'flex min-w-0 flex-wrap items-end gap-2',
                            ),
                          )
                          .children(
                            textField(h, {
                              key: 'new-tag',
                              id: 'new-tag',
                              class: 'min-w-0 flex-1',
                              label: 'برچسب تازه',
                              value: model.tagName,
                              onUpdate: name =>
                                NotePageMessage.UpdatedTagName({ name }),
                            }),
                            actionButton(h, {
                              type: 'submit',
                              loading: h.isRunning(CreateTag),
                              disabled: !model.tagName.trim(),
                            }).children('افزودن'),
                            actionButton(h, {
                              variant: 'ghost',
                              onClick: NotePageMessage.ToggledTags(),
                            }).children('بستن'),
                          ),
                    }),
                    h.p
                      .class('m-0 text-xs leading-6 text-base-content/75')
                      .children(
                        'نام برچسب برای اعضای خانه دیده می‌شود، حتی روی یادداشت خصوصی.',
                      ),
                  )
                : undefined,
              h.div
                .class('note-paper panel grid min-w-0 gap-2 p-3 sm:p-6')
                .children(
                  h.div
                    .key('editor')
                    .class(editing ? 'grid min-w-0 gap-1' : 'hidden')
                    .children(
                      textField(h, {
                        key: 'note-title',
                        id: 'note-title',
                        label: 'عنوان',
                        dir: 'auto',
                        value: model.title,
                        placeholder: 'عنوان اختیاری',
                        disabled,
                        class: 'min-w-0 [&>label]:sr-only',
                        onUpdate: title =>
                          NotePageMessage.UpdatedNoteTitle({ title }),
                      }),
                      h.div
                        .attr('role', 'group')
                        .attr('aria-label', 'قالب‌بندی نوشته')
                        .class(
                          'flex min-w-0 flex-wrap items-center border-y border-base-200',
                        )
                        .children(
                          tools.map(tool =>
                            actionButton(h, {
                              variant: 'ghost',
                              class: 'size-11 p-0',
                              ariaLabel:
                                tool.format === 'ordered'
                                  ? tool.label + ' ' + tool.symbol
                                  : tool.label,
                              title: tool.label,
                              onClick: NotePageMessage.ClickedFormat({
                                format: tool.format,
                              }),
                            }).children(
                              h.span
                                .attr('aria-hidden', 'true')
                                .class(
                                  tool.format === 'bold'
                                    ? 'font-extrabold'
                                    : '',
                                )
                                .class(tool.format === 'italic' ? 'italic' : '')
                                .children(tool.symbol),
                            ),
                          ),
                          h.props.preferences
                            ? actionButton(h, {
                                variant: 'ghost',
                                class: 'min-h-11 px-2',
                                onClick: NotePageMessage.ClickedConvert(),
                              }).children('تبدیل انتخاب…')
                            : undefined,
                        ),
                      model.captureText && h.props.preferences && h.props.today
                        ? h.div.class('grid min-w-0 gap-2 py-2').children(
                            h.div
                              .class('flex items-center justify-between')
                              .children(
                                h.strong.children('افزودن متن انتخاب‌شده'),
                                actionButton(h, {
                                  variant: 'ghost',
                                  onClick: NotePageMessage.ClosedCapture(),
                                }).children('بستن'),
                              ),
                            QuickCapture(h, {
                              key: 'selection',
                              props: {
                                initialText: model.captureText,
                                today: h.props.today,
                                preferences: h.props.preferences,
                                ...optionalHousehold(h.props.householdId),
                              },
                            }),
                          )
                        : undefined,
                      Field(h, {
                        key: 'note-body-field',
                        props: { id: 'note-body', disabled },
                        view: field =>
                          field.root(h.div.class('grid min-w-0')).children(
                            field
                              .label(h.label.class('sr-only'))
                              .children('متن یادداشت'),
                            field
                              .control(h.textarea)
                              .ref(BodyRef)
                              .value(model.text)
                              .attr('dir', 'auto')
                              .attr('placeholder', 'از همین‌جا شروع کنید…')
                              .attr('rows', '5')
                              .class(
                                'field-input min-w-0 [field-sizing:content] [unicode-bidi:plaintext]',
                              )
                              .on(
                                'input',
                                ({ value }: { readonly value: string }) =>
                                  NotePageMessage.UpdatedNoteText({
                                    text: value,
                                  }),
                              ),
                          ),
                      }),
                    ),
                  editing
                    ? undefined
                    : h.div
                        .key('reader')
                        .class('grid min-w-0 gap-3')
                        .children(
                          model.title
                            ? h.h2
                                .class(
                                  'm-0 text-2xl leading-10 font-bold [overflow-wrap:anywhere]',
                                )
                                .attr('dir', 'auto')
                                .children(model.title)
                            : undefined,
                          noteReader(
                            h,
                            model.text,
                            disabled || model.rich,
                            index => NotePageMessage.ClickedCheck({ index }),
                          ),
                          Option.isSome(model.checkUndo)
                            ? actionButton(h, {
                                variant: 'ghost',
                                class: 'w-fit',
                                onClick: NotePageMessage.ClickedUndoCheck(),
                              }).children('واگرد تیک')
                            : undefined,
                        ),
                ),
              ConfirmDialog(h, {
                key: 'note-trash-confirm',
                props: {
                  open: model.isTrashConfirmOpen,
                  title: 'انتقال به سطل زباله',
                  body: 'این یادداشت به سطل زباله می‌رود و تا ۳۰ روز قابل بازگردانی است.',
                  confirmLabel: 'انتقال به سطل',
                  cancelLabel: 'انصراف',
                  danger: true,
                },
                onEmit: {
                  Confirmed: () => NotePageMessage.ConfirmedTrashNote(),
                  Cancelled: () => NotePageMessage.RequestedCloseTrash(),
                },
              }),
              liveRegion(h, model.announcement),
            )
          : undefined,
      )
  },
})

export const NotePage = NotePageNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    LoadNote.layer,
    SaveNote.layer,
    KeepCopy.layer,
    CreateTag.layer,
    SetNotePinned.layer,
    SetNoteArchived.layer,
    SetNoteTags.layer,
    SetNoteVisibility.layer,
    TrashNote.layer,
    RestoreNote.layer,
    RetryNoteSync.layer,
  ]),
)
