import { Effect, Option, Schema } from 'effect'
import { Command, Query } from 'effect/ui'

import { NoteId, uuidV7 } from '@tali/domain'
import { openLocalStore } from '@tali/sync-client'
import type { LocalStore } from '@tali/sync-client'

import { authErrorMessage } from '../../lib/auth-copy'
import { noteJournal } from '../../lib/note-journal'
import { formatSelection } from '../../lib/note-markdown'
import { searchNotes } from '../../lib/note-search-api'
import {
  createNoteInMirror,
  noteToServerRow,
  retryNoteInMirror,
  setNoteArchivedInMirror,
  setNotePinnedInMirror,
  setNoteTagsInMirror,
  trashNoteInMirror,
} from '../../lib/note-writes'
import { withRpcClient } from '../../lib/rpc'
import { setVisibilityInMirror } from '../../lib/visibility-writes'
import { MirrorQuery, Sync, SyncWriteError } from '../data/sync'

export const Format = Schema.Literals([
  'bold',
  'italic',
  'link',
  'bullet',
  'ordered',
  'heading',
  'check',
])

export const FormatBody = Command.make(
  'notes/Format',
  {
    args: {
      format: Format,
      id: Schema.Literals(['note-body', 'create-note-body']),
    },
  },
  ({ format, id }) =>
    Effect.sync(() => {
      const body = document.getElementById(id)

      if (!(body instanceof HTMLTextAreaElement) || body.disabled) return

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

const NoteWriteReceipt = Schema.Struct({ noteId: Schema.String })

type NoteWriteReceipt = typeof NoteWriteReceipt.Type

export const STORE_NOT_READY = 'حافظه‌ی محلی هنوز آماده نیست'

const STORE_READ_FAILED = 'خواندن حافظه‌ی محلی ممکن نشد'

export const RESTORE_OFFLINE_MESSAGE =
  'برای بازگرداندن یادداشت به اینترنت وصل شوید؛ متن روی دستگاه محفوظ است.'

const RESTORE_QUEUED_MESSAGE =
  'همگام‌سازی در جریان است؛ چند لحظه بعد دوباره تلاش کنید.'

const RESTORE_FAILED_MESSAGE =
  'بازگردانی انجام نشد. اتصال را بررسی کنید و دوباره تلاش کنید.'

const RETRY_MISSING_MESSAGE = 'این یادداشت دیگر روی این دستگاه نیست.'

const storeReadMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : STORE_READ_FAILED

export const storeWriteError = (cause: unknown): SyncWriteError =>
  new SyncWriteError({ message: storeReadMessage(cause) })

/**
 * Open the user's mirror for one read or one RPC merge.
 *
 * `data/sync.ts` exposes the store only through `Sync.write`, which also wakes
 * a sync pass. Opening a second connection to the same IndexedDB database
 * reads durable rows (and merges a restore answer) without asking the engine
 * to push, then closes it.
 */
export const withNoteStore = <A, E>(
  userId: string,
  run: (store: LocalStore) => Effect.Effect<A, E>,
): Effect.Effect<A, E | SyncWriteError> =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => openLocalStore(userId),
      catch: storeWriteError,
    }),
    run,
    store => Effect.sync(() => store.close()),
  )

// WRITE COMMANDS

export class CreateNote extends Command.Service<CreateNote>()(
  'notes/CreateNote',
  {
    args: { title: Schema.String, text: Schema.String },
    success: NoteWriteReceipt,
    error: SyncWriteError,
    invalidates: () => [MirrorQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        title,
        text,
      }: {
        readonly title: string
        readonly text: string
      }) =>
        Effect.gen(function* () {
          const noteId = yield* sync.write(async (store, now) => {
            const journal = noteJournal(store.userId, 'new')
            const entry = journal.read()

            const id = await createNoteInMirror(
              store,
              uuidV7(Date.parse(now)),
              now,
              { title: title.trim(), text },
            )

            if (entry?.title === title && entry.text === text)
              journal.discard(entry)

            return id
          })

          return { noteId }
        })
    }),
  )
}

export class SetNotePinned extends Command.Service<SetNotePinned>()(
  'notes/SetNotePinned',
  {
    args: { noteId: Schema.String, isPinned: Schema.Boolean },
    success: NoteWriteReceipt,
    error: SyncWriteError,
    invalidates: () => [MirrorQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        isPinned,
      }: {
        readonly noteId: string
        readonly isPinned: boolean
      }) =>
        sync
          .write((store, now) =>
            setNotePinnedInMirror(store, noteId, isPinned, now),
          )
          .pipe(Effect.as({ noteId }))
    }),
  )
}

export class SetNoteArchived extends Command.Service<SetNoteArchived>()(
  'notes/SetNoteArchived',
  {
    args: { noteId: Schema.String, isArchived: Schema.Boolean },
    success: NoteWriteReceipt,
    error: SyncWriteError,
    invalidates: () => [MirrorQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        isArchived,
      }: {
        readonly noteId: string
        readonly isArchived: boolean
      }) =>
        sync
          .write((store, now) =>
            setNoteArchivedInMirror(store, noteId, isArchived, now),
          )
          .pipe(Effect.as({ noteId }))
    }),
  )
}

export class SetNoteTags extends Command.Service<SetNoteTags>()(
  'notes/SetNoteTags',
  {
    args: { noteId: Schema.String, tagIds: Schema.Array(Schema.String) },
    success: NoteWriteReceipt,
    error: SyncWriteError,
    invalidates: () => [MirrorQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        tagIds,
      }: {
        readonly noteId: string
        readonly tagIds: ReadonlyArray<string>
      }) =>
        sync
          .write((store, now) =>
            setNoteTagsInMirror(store, noteId, tagIds, now),
          )
          .pipe(Effect.as({ noteId }))
    }),
  )
}

export class SetNoteVisibility extends Command.Service<SetNoteVisibility>()(
  'notes/SetNoteVisibility',
  {
    args: {
      noteId: Schema.String,
      visibility: Schema.Literals(['private', 'shared']),
    },
    success: NoteWriteReceipt,
    error: SyncWriteError,
    invalidates: () => [MirrorQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        visibility,
      }: {
        readonly noteId: string
        readonly visibility: 'private' | 'shared'
      }) =>
        sync
          .write((store, now) =>
            setVisibilityInMirror(store, 'note', noteId, visibility, now),
          )
          .pipe(Effect.as({ noteId }))
    }),
  )
}

export class TrashNote extends Command.Service<TrashNote>()('notes/TrashNote', {
  args: { noteId: Schema.String },
  success: NoteWriteReceipt,
  error: SyncWriteError,
  invalidates: () => [MirrorQuery],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ noteId }: { readonly noteId: string }) =>
        sync
          .write((store, now) => trashNoteInMirror(store, noteId, now))
          .pipe(Effect.as({ noteId }))
    }),
  )
}

/**
 * Restore a trashed note over RPC, then adopt the answer into the mirror.
 * A queued delete would be pushed after the restore and tombstone the row
 * again, so a pending note asks for another sync instead of racing it.
 */
export class RestoreNote extends Command.Service<RestoreNote>()(
  'notes/RestoreNote',
  {
    args: { noteId: Schema.String },
    success: NoteWriteReceipt,
    error: SyncWriteError,
    invalidates: () => [MirrorQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ noteId }: { readonly noteId: string }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot
          const maybeUserId = snapshot.maybeUserId

          if (!snapshot.isOnline) {
            return yield* new SyncWriteError({
              message: RESTORE_OFFLINE_MESSAGE,
            })
          }

          if (Option.isNone(maybeUserId)) {
            return yield* new SyncWriteError({ message: STORE_NOT_READY })
          }

          yield* withNoteStore(
            maybeUserId.value,
            (store): Effect.Effect<void, SyncWriteError> =>
              Effect.gen(function* () {
                const hasPending = yield* Effect.tryPromise({
                  try: () => store.hasPending('note', noteId),
                  catch: storeWriteError,
                })

                if (hasPending) {
                  return yield* new SyncWriteError({
                    message: RESTORE_QUEUED_MESSAGE,
                  })
                }

                const note = yield* withRpcClient(client =>
                  client.RestoreNote({
                    id: NoteId.make(noteId),
                    clientMutationId: uuidV7(),
                  }),
                ).pipe(
                  Effect.mapError(
                    () =>
                      new SyncWriteError({
                        message: RESTORE_FAILED_MESSAGE,
                      }),
                  ),
                )

                yield* Effect.tryPromise({
                  try: () => store.mergeServer([noteToServerRow(note)]),
                  catch: storeWriteError,
                })
              }),
          )

          yield* sync.refresh

          return { noteId }
        })
    }),
  )
}

/** Clear a durable sync-failure marker by re-queuing the note's local row. */
export class RetryNoteSync extends Command.Service<RetryNoteSync>()(
  'notes/RetryNoteSync',
  {
    args: { noteId: Schema.String },
    success: NoteWriteReceipt,
    error: SyncWriteError,
    invalidates: () => [MirrorQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ noteId }: { readonly noteId: string }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot
          const maybeUserId = snapshot.maybeUserId

          if (Option.isNone(maybeUserId)) {
            return yield* new SyncWriteError({ message: STORE_NOT_READY })
          }

          yield* withNoteStore(
            maybeUserId.value,
            (store): Effect.Effect<void, SyncWriteError> =>
              Effect.gen(function* () {
                const version = yield* Effect.tryPromise({
                  try: () => retryNoteInMirror(store, noteId),
                  catch: storeWriteError,
                })

                if (version === undefined) {
                  return yield* new SyncWriteError({
                    message: RETRY_MISSING_MESSAGE,
                  })
                }
              }),
          )

          yield* sync.refresh

          return { noteId }
        })
    }),
  )
}

// SEARCH QUERY

export class NoteSearchQuery extends Query.Service<NoteSearchQuery>()(
  'notes/Search',
  {
    args: { q: Schema.String, tagIds: Schema.Array(Schema.String) },
    success: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        segments: Schema.Array(
          Schema.Struct({ text: Schema.String, match: Schema.Boolean }),
        ),
        updatedAt: Schema.String,
      }),
    ),
    error: Schema.String,
    staleTime: 30_000,
  },
) {
  static readonly layer = this.toLayer(
    ({
      q,
      tagIds,
    }: {
      readonly q: string
      readonly tagIds: ReadonlyArray<string>
    }) =>
      searchNotes(q, tagIds).pipe(
        Effect.flatMap(result =>
          result.ok
            ? Effect.succeed(result.hits)
            : Effect.fail(authErrorMessage(result.error.code)),
        ),
      ),
  )
}
