import { Array, Duration, Effect, Option, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  Command,
  Component,
  Head,
  Query,
  Subscription,
  UiSchema,
} from 'effect/ui'
import { Html } from 'effect/ui/html'
import {
  AlertDialog,
  Button,
  Collapsible,
  Dialog,
  Form,
  Select,
  Switch,
} from 'effect/ui/kit'

import { NoteId, buildVariantInsensitivePattern, uuidV7 } from '@tali/domain'
import { openLocalStore } from '@tali/sync-client'
import type { LocalStore } from '@tali/sync-client'

import { authErrorMessage } from '../../lib/auth-copy'
import {
  noteTextFromData,
  noteTitleFromData,
  tagIdsOf,
} from '../../lib/note-body'
import { type NoteDraft, reconcileDraft } from '../../lib/note-draft'
import { searchNotesLocally } from '../../lib/note-search'
import { type NoteSearchSegment, markMatches } from '../../lib/note-search'
import { searchNotes } from '../../lib/note-search-api'
import {
  clearNoteDraft,
  createNoteInMirror,
  noteToServerRow,
  readNoteDraft,
  retryNoteInMirror,
  saveNoteContentInMirror,
  saveNoteDraft,
  setNoteArchivedInMirror,
  setNotePinnedInMirror,
  setNoteTagsInMirror,
  trashNoteInMirror,
} from '../../lib/note-writes'
import { withRpcClient } from '../../lib/rpc'
import { syncFailureMessage } from '../../lib/sync-copy'
import {
  setVisibilityInMirror,
  shareActionOf,
} from '../../lib/visibility-writes'
import type { NoteRow, TagRow } from '../../mirror'
import { pendingIdsOf } from '../../mirror'
import { noteSections, sortTrashedNoteRows } from '../../page/notes-model'
import { MirrorQuery, Sync, SyncWriteError } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { formError, textAreaField, textField } from '../ui/field'
import { checkIcon, chevronDownIcon, plusIcon, searchIcon } from '../ui/icons'
import { PageHeader } from '../ui/page'

/**
 * `/notes`, `/notes/:noteId` and `/notes/trash`, ported from the Foldkit
 * `src/page/notes*` Submodel and its views.
 *
 * Reads are the live mirror (`MirrorQuery`) plus one debounced search Query.
 * Writes are page-local Commands over `Sync.write` and `lib/note-writes.ts`,
 * so every create, edit, pin, archive, tag, trash and restore commits the
 * IndexedDB row and its outbox entry in one transaction, then wakes sync.
 * The editor's crash draft lives in the store's `drafts` object store: it is
 * written 120 ms after typing stops and the mirror save runs 700 ms after, and
 * the draft is read back on open so a reload never loses a keystroke.
 *
 * Restore is the one write that cannot be queued: the sync protocol's
 * tombstone-wins rule means an offline upsert cannot resurrect a row, so it
 * calls `RestoreNote` over RPC and merges the answer into the mirror.
 */

// SHARED SCHEMAS AND COPY

const NoteWriteReceipt = Schema.Struct({ noteId: Schema.String })

type NoteWriteReceipt = typeof NoteWriteReceipt.Type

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
  isDraftApplied: Schema.Boolean,
  shouldClearDraft: Schema.Boolean,
})

type NoteDetail = typeof NoteDetail.Type

const STORE_NOT_READY = 'حافظه‌ی محلی هنوز آماده نیست'

const STORE_READ_FAILED = 'خواندن حافظه‌ی محلی ممکن نشد'

const RESTORE_OFFLINE_MESSAGE =
  'برای بازگرداندن یادداشت به اینترنت وصل شوید؛ متن روی دستگاه محفوظ است.'

const RESTORE_QUEUED_MESSAGE =
  'همگام‌سازی در جریان است؛ چند لحظه بعد دوباره تلاش کنید.'

const RESTORE_FAILED_MESSAGE =
  'بازگردانی انجام نشد. اتصال را بررسی کنید و دوباره تلاش کنید.'

const RETRY_MISSING_MESSAGE = 'این یادداشت دیگر روی این دستگاه نیست.'

const storeReadMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : STORE_READ_FAILED

const storeWriteError = (cause: unknown): SyncWriteError =>
  new SyncWriteError({ message: storeReadMessage(cause) })

/**
 * Open the user's mirror for one read or one RPC merge.
 *
 * `data/sync.ts` exposes the store only through `Sync.write`, which also wakes
 * a sync pass. Opening a second connection to the same IndexedDB database
 * reads durable rows (and merges a restore answer) without asking the engine
 * to push, then closes it.
 */
const withNoteStore = <A, E>(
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
          const trimmedTitle = title.trim()

          const noteId = yield* sync.write(async (store, now) => {
            const id = uuidV7(Date.parse(now))

            await createNoteInMirror(store, id, now)

            if (trimmedTitle !== '' || text !== '') {
              await saveNoteContentInMirror(
                store,
                id,
                { title: trimmedTitle, text },
                now,
              )
            }

            return id
          })

          return { noteId }
        })
    }),
  )
}

export class SaveNoteContent extends Command.Service<SaveNoteContent>()(
  'notes/SaveNoteContent',
  {
    args: { noteId: Schema.String, title: Schema.String, text: Schema.String },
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
        title,
        text,
      }: {
        readonly noteId: string
        readonly title: string
        readonly text: string
      }) =>
        sync
          .write((store, now) =>
            saveNoteContentInMirror(store, noteId, { title, text }, now),
          )
          .pipe(Effect.as({ noteId }))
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
    args: { q: Schema.String },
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
  static readonly layer = this.toLayer(({ q }: { readonly q: string }) =>
    searchNotes(q).pipe(
      Effect.flatMap(result =>
        result.ok
          ? Effect.succeed(result.hits)
          : Effect.fail(authErrorMessage(result.error.code)),
      ),
    ),
  )
}

// VIEW HELPERS

const searchGate = (query: string): string | undefined => {
  const trimmed = query.trim()

  return buildVariantInsensitivePattern(trimmed) === undefined
    ? undefined
    : trimmed
}

const tagNameOf = (tags: ReadonlyArray<TagRow>, tagId: string): string =>
  Option.match(
    Array.findFirst(tags, tag => tag.id === tagId),
    {
      onNone: () => '',
      onSome: tag => tag.name,
    },
  )

const tagItems = (tags: ReadonlyArray<TagRow>) =>
  Array.map(tags, tag => ({ value: tag.id, label: tag.name }))

const asSelectionList = Schema.decodeUnknownOption(Schema.Array(Schema.String))

const asSelectionOne = Schema.decodeUnknownOption(Schema.String)

const selectionOf = (
  value: string | ReadonlyArray<string> | null,
): ReadonlyArray<string> =>
  Option.match(asSelectionOne(value), {
    onSome: one => [one],
    onNone: () => Option.getOrElse(asSelectionList(value), () => []),
  })

const pendingSet = (keys: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(pendingIdsOf('note', keys))

const markedSegments = <M>(
  h: Html.H<M>,
  segments: ReadonlyArray<NoteSearchSegment>,
) =>
  h.span.children(
    Array.map(segments, segment =>
      segment.match
        ? h.mark
            .class('rounded-sm bg-warning/30 px-0.5 text-base-content')
            .children(segment.text)
        : h.span.children(segment.text),
    ),
  )

const tagPicker = <M>(
  h: Html.H<M>,
  tags: ReadonlyArray<TagRow>,
  config: {
    readonly key: string
    readonly open: boolean
    readonly value: ReadonlyArray<string>
    readonly label: string
    readonly placeholder: string
    readonly disabled?: boolean
    readonly onOpen: M
    readonly onClose: M
    readonly onPick: (tagIds: ReadonlyArray<string>) => M
  },
) =>
  Select(h, {
    key: config.key,
    props: {
      open: config.open,
      value: config.value,
      items: tagItems(tags),
      multiple: true,
      placeholder: config.placeholder,
      disabled: config.disabled,
    },
    onEmit: {
      RequestedOpen: () => config.onOpen,
      RequestedClose: () => config.onClose,
      Picked: ({ value }) => config.onPick(selectionOf(value)),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class('grid gap-1.5').children(
        select
          .label(h.div.class('text-sm font-medium text-base-content/70'))
          .children(config.label),
        h.div.children(
          select
            .trigger(
              h.button
                .attr('type', 'button')
                .class('btn btn-sm btn-outline justify-between gap-2'),
            )
            .children(
              select.value(h.span),
              select.icon(h.span).children(chevronDownIcon(h, 'size-4')),
            ),
          select.positioner(h.div).children(
            select
              .popup(h.div)
              .class('float-card w-56 p-1')
              .children(
                Array.map(tagItems(tags), item =>
                  select
                    .item({ element: h.div, value: item.value })
                    .class('menu-option')
                    .children(
                      select.itemText(h.div).children(item.label),
                      select
                        .itemIndicator({ element: h.span, value: item.value })
                        ?.children(checkIcon(h, 'size-4')),
                    ),
                ),
                tags.length === 0
                  ? h.p
                      .class('m-0 px-2 py-3 text-xs text-base-content/60')
                      .children('برچسبی ساخته نشده است.')
                  : undefined,
              ),
          ),
        ),
      ),
  })

const tagChips = <M>(
  h: Html.H<M>,
  tags: ReadonlyArray<TagRow>,
  tagIds: ReadonlyArray<string>,
) =>
  tagIds.length === 0
    ? undefined
    : h.span
        .class('flex flex-wrap items-center gap-1')
        .children(
          Array.map(tagIds, tagId =>
            h.span
              .key(tagId)
              .class('badge badge-ghost badge-sm')
              .children(tagNameOf(tags, tagId)),
          ),
        )

// NOTES INDEX

export const NotesMessage = UiSchema.TaggedEnum({
  UpdatedSearchQuery: { value: Schema.String },
  ClickedClearSearch: {},
  RequestedOpenTagFilter: {},
  RequestedCloseTagFilter: {},
  PickedTagFilter: { tagIds: Schema.Array(Schema.String) },
  ToggledArchive: { open: Schema.Boolean },
  RequestedCreateNote: {},
  RequestedCloseCreate: {},
  UpdatedCreateTitle: { title: Schema.String },
  UpdatedCreateText: { text: Schema.String },
  SubmittedCreateNote: {},
  CompletedCreateNote: { noteId: Schema.String },
  FailedCreateNote: { message: Schema.String },
  ClickedTogglePinned: { noteId: Schema.String, isPinned: Schema.Boolean },
  CompletedSetPinned: { noteId: Schema.String, isPinned: Schema.Boolean },
  FailedSetPinned: { message: Schema.String },
  ClickedToggleArchived: { noteId: Schema.String, isArchived: Schema.Boolean },
  CompletedSetArchived: { noteId: Schema.String, isArchived: Schema.Boolean },
  FailedSetArchived: { message: Schema.String },
  RequestedTrashNote: { noteId: Schema.String },
  RequestedCloseTrash: {},
  ConfirmedTrashNote: {},
  CompletedTrashNote: { noteId: Schema.String },
  FailedTrashNote: { message: Schema.String },
})

export type NotesMessage = typeof NotesMessage.Type

export const NotesEvents = UiSchema.TaggedEnum({
  CreatedNote: { noteId: Schema.String },
})

export type NotesEvents = typeof NotesEvents.Type

const NotesIndexDef = Html.component({
  name: 'NotesPage',
  model: Schema.Struct({
    query: Schema.String,
    selectedTagIds: Schema.Array(Schema.String),
    isTagFilterOpen: Schema.Boolean,
    showArchived: Schema.Boolean,
    isCreateOpen: Schema.Boolean,
    createTitle: Schema.String,
    createText: Schema.String,
    isCreating: Schema.Boolean,
    maybeError: Schema.Option(Schema.String),
    maybeTrashTarget: Schema.Option(Schema.String),
    announcement: Schema.String,
  }),
  message: NotesMessage,
  events: NotesEvents,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
    results: {
      query: NoteSearchQuery,
      debounce: '180 millis',
      args: ({ model }) => {
        const q = searchGate(model.query)

        return q === undefined ? undefined : { q }
      },
    },
  },
})

const noteRow = <M>(
  h: Html.H<M>,
  note: NoteRow,
  tags: ReadonlyArray<TagRow>,
  isPending: boolean,
  handlers: {
    readonly onTogglePinned: (isPinned: boolean) => M
    readonly onToggleArchived: (isArchived: boolean) => M
    readonly onRequestTrash: () => M
  },
) =>
  h.li
    .key(note.id)
    .class(
      'grid min-w-0 gap-1.5 rounded-xl px-2 py-3 transition-colors hover:bg-base-content/[0.03]',
    )
    .children(
      h.div.class('flex flex-wrap items-baseline gap-2').children(
        h.a
          .attr('href', AppRoute.Note.href({ params: { noteId: note.id } }))
          .class(
            'text-start text-[0.95rem] leading-7 font-semibold break-words text-base-content underline-offset-4 transition-colors hover:text-primary hover:underline',
          )
          .children(note.title),
        tagChips(h, tags, note.tagIds),
        note.isPinned
          ? h.span.class('badge badge-primary badge-sm').children('پین')
          : undefined,
        isPending
          ? h.span
              .class('badge badge-ghost badge-sm')
              .children('در انتظار همگام‌سازی')
          : undefined,
        Option.isSome(note.syncErrorCode)
          ? h.span
              .class('badge badge-error badge-sm')
              .children('خطای همگام‌سازی')
          : undefined,
      ),
      note.excerpt === ''
        ? undefined
        : h.p
            .class('m-0 text-sm leading-7 break-words text-base-content/70')
            .children(note.excerpt),
      h.div.class('flex flex-wrap items-center gap-1').children(
        actionButton(h, {
          onClick: handlers.onTogglePinned(!note.isPinned),
          variant: note.isPinned ? 'primary' : 'ghost',
          size: 'xs',
        })
          .attr('aria-pressed', note.isPinned ? 'true' : 'false')
          .attr('aria-label', note.isPinned ? 'برداشتن پین' : 'پین کردن')
          .children(note.isPinned ? 'پین‌شده' : 'پین'),
        actionButton(h, {
          onClick: handlers.onToggleArchived(!note.isArchived),
          variant: 'ghost',
          size: 'xs',
        })
          .attr(
            'aria-label',
            note.isArchived ? 'بازگردانی از آرشیو' : 'آرشیو کردن',
          )
          .children(note.isArchived ? 'بازگردانی' : 'آرشیو'),
        actionButton(h, {
          onClick: handlers.onRequestTrash(),
          variant: 'ghost',
          size: 'xs',
          class: 'text-error',
          ariaLabel: 'انتقال به سطل زباله',
        }).children('حذف'),
      ),
    )

const noteSection = <M>(
  h: Html.H<M>,
  config: {
    readonly label: string
    readonly title: string
    readonly emptyCopy: string
    readonly notes: ReadonlyArray<NoteRow>
    readonly tags: ReadonlyArray<TagRow>
    readonly pending: ReadonlySet<string>
    readonly onTogglePinned: (noteId: string, isPinned: boolean) => M
    readonly onToggleArchived: (noteId: string, isArchived: boolean) => M
    readonly onRequestTrash: (noteId: string) => M
  },
) =>
  h.section
    .attr('aria-label', config.label)
    .class('panel grid gap-3 p-4 sm:p-5')
    .children(
      h.h2.class('m-0 text-[0.95rem] font-semibold').children(config.title),
      config.notes.length === 0
        ? h.p
            .class('m-0 text-sm leading-7 text-base-content/70')
            .children(config.emptyCopy)
        : h.ul.class('m-0 list-none divide-y divide-base-300 p-0').children(
            Array.map(config.notes, note =>
              noteRow(h, note, config.tags, config.pending.has(note.id), {
                onTogglePinned: isPinned =>
                  config.onTogglePinned(note.id, isPinned),
                onToggleArchived: isArchived =>
                  config.onToggleArchived(note.id, isArchived),
                onRequestTrash: () => config.onRequestTrash(note.id),
              }),
            ),
          ),
    )

const searchResults = <M>(
  h: Html.H<M>,
  config: {
    readonly query: string
    readonly hits: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly segments: ReadonlyArray<NoteSearchSegment>
    }>
    readonly waiting: boolean
    readonly notice?: string
  },
) => {
  const pattern = buildVariantInsensitivePattern(config.query)

  return h.section
    .attr('aria-label', 'نتیجه‌های جست‌وجو')
    .class('panel grid gap-3 p-4 sm:p-5')
    .children(
      h.h2.class('m-0 text-[0.95rem] font-semibold').children('نتیجه‌ها'),
      config.notice === undefined
        ? undefined
        : h.p
            .attr('role', 'status')
            .class('soft-note m-0')
            .children(config.notice),
      h.ul
        .attr('aria-busy', config.waiting ? 'true' : 'false')
        .class('m-0 list-none divide-y divide-base-300 p-0')
        .children(
          config.hits.length === 0
            ? h.li
                .class('py-3 text-sm leading-7 text-base-content/70')
                .children('چیزی پیدا نشد.')
            : Array.map(config.hits, hit =>
                h.li
                  .key(hit.id)
                  .class('grid min-w-0 gap-1.5 py-3')
                  .children(
                    h.a
                      .attr(
                        'href',
                        AppRoute.Note.href({
                          params: { noteId: hit.id },
                        }),
                      )
                      .class(
                        'text-start text-[0.95rem] leading-7 font-semibold break-words text-base-content underline-offset-4 transition-colors hover:text-primary hover:underline',
                      )
                      .children(
                        pattern === undefined
                          ? hit.title
                          : markedSegments(h, markMatches(hit.title, pattern)),
                      ),
                    hit.segments.length === 0
                      ? undefined
                      : h.p
                          .class(
                            'm-0 text-sm leading-7 break-words text-base-content/70',
                          )
                          .children(markedSegments(h, hit.segments)),
                  ),
              ),
        ),
    )
}

const confirmTrash = <M>(
  h: Html.H<M>,
  config: {
    readonly open: boolean
    readonly onClose: () => M
    readonly onConfirm: () => M
  },
) =>
  AlertDialog(h, {
    key: 'notes-trash-confirm',
    props: { open: config.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => config.onClose(),
      Settled: () => undefined,
    },
    view: alertDialog =>
      alertDialog.portal(h.div)?.children(
        alertDialog.backdrop(h.div.class('bg-base-content/30')),
        alertDialog
          .viewport(
            h.div.class('fixed inset-0 z-[70] grid place-items-center p-4'),
          )
          .children(
            alertDialog
              .popup(h.div.class('float-card grid w-full max-w-sm gap-3'))
              .children(
                alertDialog
                  .title(h.h2.class('m-0 text-base font-semibold'))
                  .children('انتقال به سطل زباله'),
                alertDialog
                  .description(
                    h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                  )
                  .children(
                    'این یادداشت به سطل زباله می‌رود و تا ۳۰ روز قابل بازگردانی است.',
                  ),
                h.div.class('flex flex-wrap justify-end gap-2').children(
                  Button(h, {
                    element: alertDialog.close(h.button),
                  })
                    .class('btn btn-ghost')
                    .children('انصراف'),
                  actionButton(h, {
                    onClick: config.onConfirm(),
                    variant: 'error',
                  }).children('انتقال به سطل'),
                ),
              ),
          ),
      ) ?? h.div,
  })

const createNoteDialog = <M>(
  h: Html.H<M>,
  config: {
    readonly open: boolean
    readonly title: string
    readonly text: string
    readonly isCreating: boolean
    readonly maybeError: Option.Option<string>
    readonly onClose: () => M
    readonly onTitle: (title: string) => M
    readonly onText: (text: string) => M
    readonly onSubmit: () => M
  },
) =>
  Dialog(h, {
    key: 'notes-create',
    props: { open: config.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => config.onClose(),
      Settled: () => undefined,
    },
    view: dialog =>
      dialog.portal(h.div)?.children(
        dialog.backdrop(h.div.class('bg-base-content/30')),
        dialog
          .viewport(
            h.div.class('fixed inset-0 z-[70] grid place-items-center p-4'),
          )
          .children(
            dialog
              .popup(h.div.class('float-card grid w-full max-w-lg gap-3'))
              .children(
                dialog
                  .title(h.h2.class('m-0 text-base font-semibold'))
                  .children('یادداشت تازه'),
                dialog
                  .description(
                    h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                  )
                  .children(
                    'عنوان و متن را بنویسید؛ همان لحظه روی دستگاه ذخیره می‌شود.',
                  ),
                Form(h, {
                  onEmit: { Submitted: () => config.onSubmit() },
                  view: form =>
                    form.root(h.form.class('grid gap-3')).children(
                      textField(h, {
                        key: 'create-note-title',
                        id: 'create-note-title',
                        label: 'عنوان یادداشت',
                        value: config.title,
                        placeholder: 'عنوان…',
                        autoComplete: 'off',
                        disabled: config.isCreating,
                        onUpdate: config.onTitle,
                      }),
                      textAreaField(h, {
                        key: 'create-note-body',
                        id: 'create-note-body',
                        label: 'متن یادداشت',
                        value: config.text,
                        rows: 6,
                        placeholder: 'چیزی بنویسید…',
                        disabled: config.isCreating,
                        onUpdate: config.onText,
                      }),
                      formError(h, Option.getOrUndefined(config.maybeError)),
                      h.div.class('flex flex-wrap justify-end gap-2').children(
                        Button(h, {
                          element: dialog.close(h.button),
                        })
                          .class('btn btn-ghost')
                          .children('انصراف'),
                        actionButton(h, {
                          type: 'submit',
                          loading: config.isCreating,
                          disabled:
                            config.title.trim() === '' &&
                            config.text.trim() === '',
                        }).children('ساختن یادداشت'),
                      ),
                    ),
                }),
              ),
          ),
      ) ?? h.div,
  })

export const NotesPageNoDeps = NotesIndexDef.make({
  init: () => ({
    query: '',
    selectedTagIds: [],
    isTagFilterOpen: false,
    showArchived: false,
    isCreateOpen: false,
    createTitle: '',
    createText: '',
    isCreating: false,
    maybeError: Option.none(),
    maybeTrashTarget: Option.none(),
    announcement: '',
  }),

  update: {
    UpdatedSearchQuery: ($, { value }) => $.evolve({ query: value }),

    ClickedClearSearch: $ => $.evolve({ query: '' }),

    RequestedOpenTagFilter: $ => $.evolve({ isTagFilterOpen: true }),
    RequestedCloseTagFilter: $ => $.evolve({ isTagFilterOpen: false }),

    PickedTagFilter: ($, { tagIds }) => $.evolve({ selectedTagIds: tagIds }),

    ToggledArchive: ($, { open }) => $.evolve({ showArchived: open }),

    RequestedCreateNote: $ =>
      $.evolve({
        isCreateOpen: true,
        createTitle: '',
        createText: '',
        maybeError: Option.none(),
      }),

    RequestedCloseCreate: $ =>
      $.model.isCreating ? $.model : $.evolve({ isCreateOpen: false }),

    UpdatedCreateTitle: ($, { title }) => $.evolve({ createTitle: title }),
    UpdatedCreateText: ($, { text }) => $.evolve({ createText: text }),

    SubmittedCreateNote: $ => {
      if ($.model.isCreating) {
        return $.model
      }

      if (
        $.model.createTitle.trim() === '' &&
        $.model.createText.trim() === ''
      ) {
        return $.evolve({
          maybeError: Option.some('عنوان یا متن یادداشت را بنویسید.'),
        })
      }

      return $.evolve({
        isCreating: true,
        maybeError: Option.none(),
      }).run(
        CreateNote.make({
          title: $.model.createTitle,
          text: $.model.createText,
        }).pipe(
          Command.match({
            onSuccess: ({ noteId }) =>
              NotesMessage.CompletedCreateNote({ noteId }),
            onFailure: error =>
              NotesMessage.FailedCreateNote({ message: error.message }),
          }),
        ),
      )
    },

    CompletedCreateNote: ($, { noteId }) =>
      $.evolve({
        isCreating: false,
        isCreateOpen: false,
        createTitle: '',
        createText: '',
        announcement: 'یادداشت تازه ساخته شد',
      }).emit(NotesEvents.CreatedNote({ noteId })),

    FailedCreateNote: ($, { message }) =>
      $.evolve({ isCreating: false, maybeError: Option.some(message) }),

    ClickedTogglePinned: ($, { noteId, isPinned }) =>
      $.run(
        SetNotePinned.make({ noteId, isPinned }).pipe(
          Command.match({
            onSuccess: () =>
              NotesMessage.CompletedSetPinned({ noteId, isPinned }),
            onFailure: error =>
              NotesMessage.FailedSetPinned({ message: error.message }),
          }),
        ),
      ),

    CompletedSetPinned: $ => $.evolve({ maybeError: Option.none() }),

    FailedSetPinned: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    ClickedToggleArchived: ($, { noteId, isArchived }) =>
      $.run(
        SetNoteArchived.make({ noteId, isArchived }).pipe(
          Command.match({
            onSuccess: () =>
              NotesMessage.CompletedSetArchived({ noteId, isArchived }),
            onFailure: error =>
              NotesMessage.FailedSetArchived({ message: error.message }),
          }),
        ),
      ),

    CompletedSetArchived: $ => $.evolve({ maybeError: Option.none() }),

    FailedSetArchived: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    RequestedTrashNote: ($, { noteId }) =>
      $.evolve({ maybeTrashTarget: Option.some(noteId) }),

    RequestedCloseTrash: $ => $.evolve({ maybeTrashTarget: Option.none() }),

    ConfirmedTrashNote: $ =>
      Option.match($.model.maybeTrashTarget, {
        onNone: () => $.model,
        onSome: noteId =>
          $.evolve({
            maybeTrashTarget: Option.none(),
            maybeError: Option.none(),
          }).run(
            TrashNote.make({ noteId }).pipe(
              Command.match({
                onSuccess: () => NotesMessage.CompletedTrashNote({ noteId }),
                onFailure: error =>
                  NotesMessage.FailedTrashNote({ message: error.message }),
              }),
            ),
          ),
      }),

    CompletedTrashNote: $ =>
      $.evolve({ announcement: 'یادداشت به سطل زباله رفت' }),

    FailedTrashNote: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),
  },

  head: () => [Head.title('یادداشت‌ها | تالی')],

  view: (h, model) => {
    const query = model.query.trim()
    const canSearch = searchGate(query) !== undefined

    return h.div.class('page-wrap grid gap-5').children(
      PageHeader(h, {
        title: 'یادداشت‌ها',
        subtitle:
          'جست‌وجو، پین، آرشیو و برچسب — همه روی همین دستگاه اول ذخیره می‌شوند.',
        actions: h.div.class('flex flex-wrap items-center gap-2').children(
          actionButton(h, {
            onClick: NotesMessage.RequestedCreateNote(),
            variant: 'primary',
            class: 'gap-1.5',
          }).children(plusIcon(h, 'size-4'), 'یادداشت تازه'),
          h.a
            .attr('href', AppRoute.NotesTrash.href())
            .class('btn btn-ghost gap-1.5')
            .children('سطل زباله'),
        ),
      }),
      AsyncResult.match(h.queries.mirror, {
        onInitial: () =>
          h.p
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .children(
              h.span.class('spinner spinner-sm'),
              'در حال خواندن یادداشت‌ها…',
            ),
        onFailure: () =>
          h.p
            .attr('role', 'alert')
            .class('notice notice-error text-sm leading-7')
            .children('خواندن یادداشت‌ها ممکن نشد.'),
        onSuccess: ({ value }) => {
          const sections = noteSections(
            value.mirror.notes,
            model.selectedTagIds,
          )

          const pending = pendingSet(value.pendingKeys)

          return h.div.class('grid gap-4').children(
            value.isOnline
              ? undefined
              : h.p
                  .attr('role', 'status')
                  .class('soft-note m-0')
                  .children(
                    'آفلاین هستید؛ همه‌ی تغییرها روی همین دستگاه ذخیره می‌شوند و بعد همگام می‌شوند.',
                  ),
            InlineAlert(h, Option.getOrUndefined(model.maybeError)),
            h.section
              .attr('aria-label', 'جست‌وجو')
              .class('panel grid gap-2 p-4 sm:p-5')
              .children(
                textField(h, {
                  key: 'note-search',
                  id: 'note-search',
                  label: 'جست‌وجو در یادداشت‌ها',
                  type: 'search',
                  value: model.query,
                  placeholder: 'مثلاً: دارو',
                  autoComplete: 'off',
                  onUpdate: value => NotesMessage.UpdatedSearchQuery({ value }),
                }),
                model.query.trim() === ''
                  ? undefined
                  : h.div.class('flex flex-wrap items-center gap-2').children(
                      searchIcon(h, 'size-4 shrink-0 text-base-content/70'),
                      actionButton(h, {
                        onClick: NotesMessage.ClickedClearSearch(),
                        variant: 'ghost',
                        size: 'sm',
                      }).children('پاک کردن'),
                    ),
              ),
            query === ''
              ? undefined
              : canSearch
                ? AsyncResult.match(h.queries.results, {
                    onInitial: ({ waiting }) =>
                      waiting
                        ? h.p
                            .class(
                              'm-0 flex items-center gap-2 text-sm text-base-content/70',
                            )
                            .children(
                              h.span.class('spinner spinner-xs'),
                              'در حال جست‌وجو…',
                            )
                        : h.p
                            .class('m-0 text-sm leading-7 text-base-content/70')
                            .children('در حال جست‌وجو…'),
                    onFailure: () =>
                      searchResults(h, {
                        query,
                        hits: searchNotesLocally(value.mirror.notes, query),
                        waiting: false,
                        notice:
                          'جست‌وجو روی همین دستگاه انجام شد؛ نتیجه‌های سرور بعد از همگام‌سازی کامل می‌شود.',
                      }),
                    onSuccess: ({ value: hits, waiting }) =>
                      searchResults(h, { query, hits, waiting }),
                  })
                : searchResults(h, { query, hits: [], waiting: false }),
            value.mirror.tags.length === 0
              ? undefined
              : tagPicker(h, value.mirror.tags, {
                  key: 'note-tag-filter',
                  open: model.isTagFilterOpen,
                  value: model.selectedTagIds,
                  label: 'فیلتر برچسب',
                  placeholder: 'همه‌ی برچسب‌ها',
                  onOpen: NotesMessage.RequestedOpenTagFilter(),
                  onClose: NotesMessage.RequestedCloseTagFilter(),
                  onPick: tagIds => NotesMessage.PickedTagFilter({ tagIds }),
                }),
            query === ''
              ? value.mirror.notes.length === 0
                ? h.section
                    .class('panel grid gap-1.5 p-4 sm:p-5')
                    .children(
                      h.p
                        .class('m-0 text-sm leading-8 font-semibold')
                        .children('هنوز یادداشتی ندارید.'),
                      h.p
                        .class('m-0 text-sm leading-7 text-base-content/70')
                        .children(
                          'از دکمه‌ی «یادداشت تازه» شروع کنید؛ همان لحظه باز می‌شود.',
                        ),
                    )
                : h.div.class('grid gap-4').children(
                    sections.pinned.length === 0
                      ? undefined
                      : noteSection(h, {
                          label: 'یادداشت‌های پین‌شده',
                          title: 'پین‌شده',
                          emptyCopy: 'یادداشت پین‌شده‌ای نیست.',
                          notes: sections.pinned,
                          tags: value.mirror.tags,
                          pending,
                          onTogglePinned: (noteId, isPinned) =>
                            NotesMessage.ClickedTogglePinned({
                              noteId,
                              isPinned,
                            }),
                          onToggleArchived: (noteId, isArchived) =>
                            NotesMessage.ClickedToggleArchived({
                              noteId,
                              isArchived,
                            }),
                          onRequestTrash: noteId =>
                            NotesMessage.RequestedTrashNote({ noteId }),
                        }),
                    noteSection(h, {
                      label: 'همه‌ی یادداشت‌ها',
                      title: 'یادداشت‌ها',
                      emptyCopy: 'یادداشت دیگری نیست.',
                      notes: sections.active,
                      tags: value.mirror.tags,
                      pending,
                      onTogglePinned: (noteId, isPinned) =>
                        NotesMessage.ClickedTogglePinned({
                          noteId,
                          isPinned,
                        }),
                      onToggleArchived: (noteId, isArchived) =>
                        NotesMessage.ClickedToggleArchived({
                          noteId,
                          isArchived,
                        }),
                      onRequestTrash: noteId =>
                        NotesMessage.RequestedTrashNote({ noteId }),
                    }),
                    Collapsible(h, {
                      key: 'notes-archive',
                      props: { open: model.showArchived },
                      onEmit: {
                        Toggled: ({ open }) =>
                          NotesMessage.ToggledArchive({ open }),
                        Settled: () => undefined,
                      },
                      view: collapsible =>
                        collapsible
                          .root(h.section.class('panel grid gap-3 p-4 sm:p-5'))
                          .children(
                            collapsible
                              .trigger(
                                h.button
                                  .attr('type', 'button')
                                  .class(
                                    'btn btn-ghost btn-sm w-fit gap-1.5 rounded-full font-normal',
                                  ),
                              )
                              .children(`آرشیو (${sections.archived.length})`),
                            collapsible.panel(h.div)?.children(
                              sections.archived.length === 0
                                ? h.p
                                    .class(
                                      'm-0 text-sm leading-7 text-base-content/70',
                                    )
                                    .children('آرشیو خالی است.')
                                : h.ul
                                    .class(
                                      'm-0 list-none divide-y divide-base-300 p-0',
                                    )
                                    .children(
                                      Array.map(sections.archived, note =>
                                        noteRow(
                                          h,
                                          note,
                                          value.mirror.tags,
                                          pending.has(note.id),
                                          {
                                            onTogglePinned: isPinned =>
                                              NotesMessage.ClickedTogglePinned({
                                                noteId: note.id,
                                                isPinned,
                                              }),
                                            onToggleArchived: isArchived =>
                                              NotesMessage.ClickedToggleArchived(
                                                {
                                                  noteId: note.id,
                                                  isArchived,
                                                },
                                              ),
                                            onRequestTrash: () =>
                                              NotesMessage.RequestedTrashNote({
                                                noteId: note.id,
                                              }),
                                          },
                                        ),
                                      ),
                                    ),
                            ),
                          ),
                    }),
                  )
              : undefined,
            confirmTrash(h, {
              open: Option.isSome(model.maybeTrashTarget),
              onClose: () => NotesMessage.RequestedCloseTrash(),
              onConfirm: () => NotesMessage.ConfirmedTrashNote(),
            }),
            createNoteDialog(h, {
              open: model.isCreateOpen,
              title: model.createTitle,
              text: model.createText,
              isCreating: model.isCreating,
              maybeError: model.maybeError,
              onClose: () => NotesMessage.RequestedCloseCreate(),
              onTitle: title => NotesMessage.UpdatedCreateTitle({ title }),
              onText: text => NotesMessage.UpdatedCreateText({ text }),
              onSubmit: () => NotesMessage.SubmittedCreateNote(),
            }),
            h.p
              .attr('role', 'status')
              .attr('aria-live', 'polite')
              .class('sr-only')
              .children(model.announcement),
          )
        },
      }),
    )
  },
})

export const NotesPage = NotesPageNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    NoteSearchQuery.layer,
    CreateNote.layer,
    SetNotePinned.layer,
    SetNoteArchived.layer,
    TrashNote.layer,
  ]),
)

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
  TickedNoteSave: { revision: Schema.Int },
  TickedNoteDraft: { revision: Schema.Int },
  CompletedSaveNote: {
    noteId: Schema.String,
    title: Schema.String,
    text: Schema.String,
    generation: Schema.Int,
  },
  FailedSaveNote: {
    noteId: Schema.String,
    generation: Schema.Int,
    message: Schema.String,
  },
  CompletedSaveNoteDraft: { noteId: Schema.String, revision: Schema.Int },
  FailedSaveNoteDraft: { message: Schema.String },
  CompletedClearNoteDraft: { noteId: Schema.String },
  FailedClearNoteDraft: { message: Schema.String },
  ToggledPinned: { noteId: Schema.String, isPinned: Schema.Boolean },
  CompletedSetPinned: { noteId: Schema.String, isPinned: Schema.Boolean },
  FailedSetPinned: { message: Schema.String },
  ToggledArchived: { noteId: Schema.String, isArchived: Schema.Boolean },
  CompletedSetArchived: { noteId: Schema.String, isArchived: Schema.Boolean },
  FailedSetArchived: { message: Schema.String },
  CompletedArchiveNote: {
    noteId: Schema.String,
    title: Schema.String,
    text: Schema.String,
  },
  FailedArchiveNote: { message: Schema.String },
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

      const draft = await readNoteDraft(store, noteId)
      const hasPending = await store.hasPending('note', noteId)
      const serverText = noteTextFromData(record.data)

      const decision = reconcileDraft({
        draft,
        serverVersion: record.version,
        serverText,
        hasPending,
      })

      return NotePageMessage.CompletedLoadNote({
        noteId,
        maybeNote: Option.some(
          NoteDetail.make({
            title: noteTitleFromData(record.data),
            text: decision.apply ? decision.text : serverText,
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
            isDraftApplied: decision.apply,
            shouldClearDraft:
              !decision.apply &&
              (decision.reason === 'server-newer' ||
                decision.reason === 'empty' ||
                decision.reason === 'unchanged'),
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

/** Commit the editor's title and body. */
export class SaveNote extends Command.Service<SaveNote>()('notes/SaveNote', {
  args: {
    noteId: Schema.String,
    title: Schema.String,
    text: Schema.String,
    generation: Schema.Int,
  },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        title,
        text,
        generation,
      }: {
        readonly noteId: string
        readonly title: string
        readonly text: string
        readonly generation: number
      }) =>
        sync
          .write((store, now) =>
            saveNoteContentInMirror(store, noteId, { title, text }, now),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                NotePageMessage.CompletedSaveNote({
                  noteId,
                  title,
                  text,
                  generation,
                }),
              onFailure: error =>
                NotePageMessage.FailedSaveNote({
                  noteId,
                  generation,
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

/** Persist the crash draft 120 ms after typing stops, or clear it. */
export class SaveDraft extends Command.Service<SaveDraft>()('notes/SaveDraft', {
  args: {
    noteId: Schema.String,
    text: Schema.String,
    savedText: Schema.String,
    version: Schema.Int,
    revision: Schema.Int,
  },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        text,
        savedText,
        version,
        revision,
      }: {
        readonly noteId: string
        readonly text: string
        readonly savedText: string
        readonly version: number
        readonly revision: number
      }) =>
        sync
          .write(async (store, now) => {
            if (text === savedText) {
              await clearNoteDraft(store, noteId)

              return
            }

            const draft: NoteDraft = {
              version,
              text,
              baseText: savedText,
              savedAt: now,
            }

            await saveNoteDraft(store, noteId, draft)
          })
          .pipe(
            Effect.match({
              onSuccess: () =>
                NotePageMessage.CompletedSaveNoteDraft({
                  noteId,
                  revision,
                }),
              onFailure: error =>
                NotePageMessage.FailedSaveNoteDraft({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

class ClearDraft extends Command.Service<ClearDraft>()('notes/ClearDraft', {
  args: { noteId: Schema.String },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ noteId }: { readonly noteId: string }) =>
        sync
          .write(store => clearNoteDraft(store, noteId))
          .pipe(
            Effect.match({
              onSuccess: () =>
                NotePageMessage.CompletedClearNoteDraft({ noteId }),
              onFailure: error =>
                NotePageMessage.FailedClearNoteDraft({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

/** Save the buffered text, then archive. Ordered in one Command. */
class ArchiveNote extends Command.Service<ArchiveNote>()('notes/ArchiveNote', {
  args: {
    noteId: Schema.String,
    title: Schema.String,
    text: Schema.String,
  },
  success: NotePageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        title,
        text,
      }: {
        readonly noteId: string
        readonly title: string
        readonly text: string
      }) =>
        sync
          .write(async (store, now) => {
            await saveNoteContentInMirror(store, noteId, { title, text }, now)
            await setNoteArchivedInMirror(store, noteId, true, now)
          })
          .pipe(
            Effect.match({
              onSuccess: () =>
                NotePageMessage.CompletedArchiveNote({
                  noteId,
                  title,
                  text,
                }),
              onFailure: () =>
                NotePageMessage.FailedArchiveNote({
                  message: 'ذخیره‌ی متن انجام نشد؛ دوباره تلاش کنید.',
                }),
            }),
          )
    }),
  )
}

/** Save the buffered text, then soft-delete. Ordered in one Command. */
export class TrashEditedNote extends Command.Service<TrashEditedNote>()(
  'notes/TrashEditedNote',
  {
    args: {
      noteId: Schema.String,
      title: Schema.String,
      text: Schema.String,
    },
    success: NotePageMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        noteId,
        title,
        text,
      }: {
        readonly noteId: string
        readonly title: string
        readonly text: string
      }) =>
        sync
          .write(async (store, now) => {
            await saveNoteContentInMirror(store, noteId, { title, text }, now)
            await trashNoteInMirror(store, noteId, now)
          })
          .pipe(
            Effect.match({
              onSuccess: () => NotePageMessage.CompletedTrashNote({ noteId }),
              onFailure: error =>
                NotePageMessage.FailedTrashNote({
                  noteId,
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

const NOTE_SAVE_DELAY = Duration.millis(700)

const NOTE_DRAFT_DELAY = Duration.millis(120)

const noteSaveTick = (revision: number) =>
  Stream.fromEffect(
    Effect.sleep(NOTE_SAVE_DELAY).pipe(
      Effect.as(NotePageMessage.TickedNoteSave({ revision })),
    ),
  )

const noteDraftTick = (revision: number) =>
  Stream.fromEffect(
    Effect.sleep(NOTE_DRAFT_DELAY).pipe(
      Effect.as(NotePageMessage.TickedNoteDraft({ revision })),
    ),
  )

const pageHideEvents = (): Stream.Stream<NotePageMessage> => {
  if (typeof window === 'undefined') {
    return Stream.empty
  }

  const hide = Stream.fromEventListener<Event>(window, 'pagehide')

  const visibility =
    typeof document === 'undefined'
      ? Stream.empty
      : Stream.fromEventListener<Event>(document, 'visibilitychange').pipe(
          Stream.filter(() => document.visibilityState === 'hidden'),
        )

  return Stream.merge(hide, visibility).pipe(
    Stream.as(NotePageMessage.FlushedNoteOnHide()),
  )
}

const NotePageDef = Html.component({
  name: 'NotePage',
  props: Schema.Struct({ noteId: Schema.String }),
  model: Schema.Struct({
    noteId: Schema.String,
    loadState: Schema.Literals(['loading', 'ready', 'missing']),
    isLoadPending: Schema.Boolean,
    maybeLoadHint: Schema.Option(Schema.String),
    saveState: Schema.Literals(['idle', 'saving', 'saved', 'error']),
    saveGeneration: Schema.Int,
    draftRevision: Schema.Int,
    saveRevision: Schema.Int,
    title: Schema.String,
    text: Schema.String,
    savedTitle: Schema.String,
    savedText: Schema.String,
    baseVersion: Schema.Int,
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

const statusText = (
  model: {
    readonly saveState: 'idle' | 'saving' | 'saved' | 'error'
    readonly maybeSyncError: Option.Option<string>
  },
  pending: number,
): string => {
  if (model.saveState === 'error') {
    return 'ذخیره نشد؛ دوباره تلاش می‌شود.'
  }

  if (model.saveState === 'saving') {
    return 'در حال ذخیره…'
  }

  if (Option.isSome(model.maybeSyncError)) {
    return 'ذخیره نشد؛ روی سرور اعمال نشد'
  }

  return pending > 0 ? 'ذخیره شد؛ در انتظار همگام‌سازی' : 'ذخیره شد'
}

export const NotePageNoDeps = NotePageDef.make({
  init: $ => ({
    noteId: $.props.noteId,
    loadState: 'loading',
    isLoadPending: false,
    maybeLoadHint: Option.none(),
    saveState: 'idle',
    saveGeneration: 0,
    draftRevision: 0,
    saveRevision: 0,
    title: '',
    text: '',
    savedTitle: '',
    savedText: '',
    baseVersion: 0,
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
        onNone: () => $.model,
        onSome: row => {
          const isTrashed = row.deletedAt !== null

          if (
            row.version !== $.model.baseVersion &&
            row.text === $.model.savedText
          ) {
            return $.evolve({
              isTrashed,
              maybeSyncError: row.syncErrorCode,
              baseVersion: row.version,
            })
          }

          return $.evolve({
            isTrashed,
            maybeSyncError: row.syncErrorCode,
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
          const next = $.evolve({
            loadState: 'ready',
            isLoadPending: false,
            maybeLoadHint: Option.none(),
            maybeActionError: Option.none(),
            maybeSyncError: note.maybeSyncError,
            title: note.title,
            text: note.text,
            savedTitle: note.title,
            savedText: note.text,
            baseVersion: note.version,
            tagIds: note.tagIds,
            isPinned: note.isPinned,
            isArchived: note.isArchived,
            isTrashed: note.isTrashed,
            visibility: note.visibility,
            isOwner: note.isOwner,
            saveState: 'idle',
            saveGeneration: 0,
            draftRevision: note.isDraftApplied ? $.model.draftRevision + 1 : 0,
            saveRevision: note.isDraftApplied ? $.model.saveRevision + 1 : 0,
          })

          return note.shouldClearDraft
            ? next.run(ClearDraft.make({ noteId }))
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
      if ($.model.loadState !== 'ready' || $.model.isTrashed) {
        return $.model
      }

      return $.evolve({
        title,
        saveRevision: $.model.saveRevision + 1,
        saveState: 'saving',
      })
    },

    UpdatedNoteText: ($, { text }) => {
      if ($.model.loadState !== 'ready' || $.model.isTrashed) {
        return $.model
      }

      return $.evolve({
        text,
        draftRevision: $.model.draftRevision + 1,
        saveRevision: $.model.saveRevision + 1,
      })
    },

    TickedNoteDraft: ($, { revision }) => {
      if (
        revision !== $.model.draftRevision ||
        $.model.loadState !== 'ready' ||
        $.model.isTrashed
      ) {
        return $.model
      }

      return $.run(
        SaveDraft.make({
          noteId: $.props.noteId,
          text: $.model.text,
          savedText: $.model.savedText,
          version: $.model.baseVersion,
          revision,
        }),
      )
    },

    TickedNoteSave: ($, { revision }) => {
      if (
        revision !== $.model.saveRevision ||
        $.model.loadState !== 'ready' ||
        $.model.isTrashed
      ) {
        return $.model
      }

      if (
        $.model.title === $.model.savedTitle &&
        $.model.text === $.model.savedText
      ) {
        return $.evolve({ saveState: 'saved' })
      }

      const generation = $.model.saveGeneration + 1

      return $.evolve({
        saveGeneration: generation,
        saveState: 'saving',
      }).run(
        SaveNote.make({
          noteId: $.props.noteId,
          title: $.model.title,
          text: $.model.text,
          generation,
        }),
      )
    },

    CompletedSaveNote: ($, { noteId, title, text, generation }) => {
      if (noteId !== $.props.noteId || generation !== $.model.saveGeneration) {
        return $.model
      }

      const hasNewer = $.model.title !== title || $.model.text !== text

      return $.evolve({
        savedTitle: title,
        savedText: text,
        saveState: hasNewer ? 'saving' : 'saved',
      })
    },

    FailedSaveNote: ($, { noteId, generation }) =>
      noteId === $.props.noteId && generation === $.model.saveGeneration
        ? $.evolve({ saveState: 'error' })
        : $.model,

    CompletedSaveNoteDraft: $ => $.model,
    FailedSaveNoteDraft: $ => $.model,
    CompletedClearNoteDraft: $ => $.model,
    FailedClearNoteDraft: $ => $.model,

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

      if (!isArchived) {
        return $.run(
          SetNoteArchived.make({ noteId, isArchived: false }).pipe(
            Command.match({
              onSuccess: () =>
                NotePageMessage.CompletedSetArchived({
                  noteId,
                  isArchived: false,
                }),
              onFailure: error =>
                NotePageMessage.FailedSetArchived({
                  message: error.message,
                }),
            }),
          ),
        )
      }

      return $.evolve({
        saveState: 'saving',
        maybeActionError: Option.none(),
      }).run(
        ArchiveNote.make({
          noteId,
          title: $.model.title,
          text: $.model.text,
        }),
      )
    },

    CompletedSetArchived: ($, { isArchived }) =>
      $.evolve({ isArchived, maybeActionError: Option.none() }),

    FailedSetArchived: ($, { message }) =>
      $.evolve({ maybeActionError: Option.some(message) }),

    CompletedArchiveNote: ($, { noteId, title, text }) =>
      $.evolve({
        isArchived: true,
        savedTitle: title,
        savedText: text,
        saveState: 'saved',
        announcement: 'یادداشت آرشیو شد',
      }).emit(NotePageEvents.Archived({ noteId })),

    FailedArchiveNote: ($, { message }) =>
      $.evolve({
        saveState: 'error',
        maybeActionError: Option.some(message),
      }),

    RequestedOpenTags: $ => $.evolve({ isTagPickerOpen: true }),
    RequestedCloseTags: $ => $.evolve({ isTagPickerOpen: false }),

    PickedTags: ($, { tagIds }) => {
      if ($.model.loadState !== 'ready' || $.model.isTrashed) {
        return $.model
      }

      return $.evolve({
        tagIds,
        maybeActionError: Option.none(),
      }).run(
        SetNoteTags.make({ noteId: $.props.noteId, tagIds }).pipe(
          Command.match({
            onSuccess: () =>
              NotePageMessage.CompletedSetTags({
                noteId: $.props.noteId,
                tagIds,
              }),
            onFailure: error =>
              NotePageMessage.FailedSetTags({
                noteId: $.props.noteId,
                message: error.message,
              }),
          }),
        ),
      )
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
        $.model.isTrashing
      ) {
        return $.model
      }

      return $.evolve({
        isTrashConfirmOpen: false,
        isTrashing: true,
        saveState: 'saving',
        maybeActionError: Option.none(),
      }).run(
        TrashEditedNote.make({
          noteId: $.props.noteId,
          title: $.model.title,
          text: $.model.text,
        }),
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
        saveState: 'error',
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

    FlushedNoteOnHide: $ => {
      if ($.model.loadState !== 'ready' || $.model.isTrashed) {
        return $.model
      }

      const needsDraft = $.model.text !== $.model.savedText
      const needsSave = needsDraft || $.model.title !== $.model.savedTitle

      if (!needsSave) {
        return $.model
      }

      const generation = $.model.saveGeneration + 1

      const next = $.evolve({
        saveGeneration: generation,
        saveState: 'saving',
      })

      return needsDraft
        ? next.run(
            SaveDraft.make({
              noteId: $.props.noteId,
              text: $.model.text,
              savedText: $.model.savedText,
              version: $.model.baseVersion,
              revision: $.model.draftRevision,
            }),
            SaveNote.make({
              noteId: $.props.noteId,
              title: $.model.title,
              text: $.model.text,
              generation,
            }),
          )
        : next.run(
            SaveNote.make({
              noteId: $.props.noteId,
              title: $.model.title,
              text: $.model.text,
              generation,
            }),
          )
    },
  },

  subscriptions: ({ model }) => [
    model.loadState === 'ready' && !model.isTrashed && model.saveRevision > 0
      ? Subscription.make(
          'notes-save',
          [model.saveRevision, model.loadState, model.isTrashed],
          ([revision]) => noteSaveTick(revision),
        )
      : undefined,
    model.loadState === 'ready' && !model.isTrashed && model.draftRevision > 0
      ? Subscription.make(
          'notes-draft',
          [model.draftRevision, model.loadState, model.isTrashed],
          ([revision]) => noteDraftTick(revision),
        )
      : undefined,
    model.loadState === 'ready' && !model.isTrashed
      ? Subscription.make('notes-flush', pageHideEvents())
      : undefined,
  ],

  head: () => [Head.title('یادداشت | تالی')],

  view: (h, model) => {
    const mirror = AsyncResult.isSuccess(h.queries.mirror)
      ? h.queries.mirror.value
      : undefined

    const tags = mirror?.mirror.tags ?? []
    const pending = mirror?.pending ?? 0
    const maybeSyncError = Option.getOrUndefined(model.maybeSyncError)
    const share = shareActionOf(model.visibility)

    return h.div.class('page-wrap grid gap-4').children(
      h.header
        .class('flex flex-wrap items-center justify-between gap-3')
        .children(
          h.a
            .attr('href', AppRoute.Notes.href())
            .class('btn btn-ghost gap-1.5')
            .children(
              h.span.attr('aria-hidden', 'true').children('→'),
              'یادداشت‌ها',
            ),
          h.span
            .attr('role', 'status')
            .attr('aria-live', 'polite')
            .class(
              model.saveState === 'error' || maybeSyncError !== undefined
                ? 'badge badge-error badge-sm h-7 gap-1.5'
                : 'badge badge-ghost badge-sm h-7 gap-1.5',
            )
            .children(
              model.saveState === 'saving'
                ? h.span.class('spinner spinner-xs')
                : h.span.class('size-1.5 rounded-full bg-current opacity-60'),
              model.loadState === 'ready' ? statusText(model, pending) : '',
            ),
        ),
      h.h1.class('sr-only').children('یادداشت'),
      model.loadState === 'missing'
        ? h.section
            .class('panel grid gap-3 p-4 sm:p-5')
            .children(
              h.p
                .class('m-0 text-sm leading-8')
                .children(
                  Option.getOrElse(
                    model.maybeLoadHint,
                    () => 'این یادداشت پیدا نشد.',
                  ),
                ),
              h.a
                .attr('href', AppRoute.Notes.href())
                .class('btn btn-ghost w-fit')
                .children('بازگشت'),
            )
        : undefined,
      model.loadState === 'loading'
        ? h.p
            .attr('role', 'status')
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .children(
              h.span.class('spinner spinner-sm'),
              'در حال باز کردن یادداشت…',
            )
        : undefined,
      model.loadState === 'ready'
        ? h.div.class('grid gap-3').children(
            model.isTrashed
              ? h.section
                  .class('notice notice-warning m-0 items-start')
                  .children(
                    h.div.class('grid gap-2').children(
                      h.p
                        .class('m-0 font-medium')
                        .children('این یادداشت در سطل زباله است.'),
                      h.div.class('flex flex-wrap items-center gap-2').children(
                        actionButton(h, {
                          onClick: NotePageMessage.ClickedRestoreNote(),
                          loading: model.isRestoring,
                        }).children(
                          model.isRestoring ? 'در حال بازگردانی…' : 'بازگردانی',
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
            h.section.class('panel grid gap-4 p-4 sm:p-5').children(
              textField(h, {
                key: 'note-title',
                id: 'note-title',
                label: 'عنوان',
                value: model.title,
                placeholder: 'بی‌عنوان',
                disabled: model.isTrashed,
                class: 'text-base font-bold',
                onUpdate: title => NotePageMessage.UpdatedNoteTitle({ title }),
              }),
              tags.length === 0
                ? undefined
                : tagPicker(h, tags, {
                    key: 'note-editor-tags',
                    open: model.isTagPickerOpen,
                    value: model.tagIds,
                    label: 'برچسب‌ها',
                    placeholder: 'بدون برچسب',
                    disabled: model.isTrashed,
                    onOpen: NotePageMessage.RequestedOpenTags(),
                    onClose: NotePageMessage.RequestedCloseTags(),
                    onPick: tagIds => NotePageMessage.PickedTags({ tagIds }),
                  }),
              textAreaField(h, {
                key: 'note-body',
                id: 'note-body',
                label: 'متن (ساده یا مارک‌داون)',
                value: model.text,
                rows: 14,
                placeholder: 'از همین‌جا شروع کنید…',
                disabled: model.isTrashed,
                class: 'min-h-[45dvh] p-4 text-base leading-8',
                onUpdate: text => NotePageMessage.UpdatedNoteText({ text }),
              }),
              h.div.class('flex flex-wrap items-center gap-2').children(
                Switch(h, {
                  props: {
                    checked: model.isPinned,
                    disabled: model.isTrashed,
                  },
                  onToggle: ({ checked }) =>
                    NotePageMessage.ToggledPinned({
                      noteId: model.noteId,
                      isPinned: checked,
                    }),
                  view: parts =>
                    h.label
                      .class(
                        'flex items-center gap-2 rounded-full px-3 py-2 text-sm',
                      )
                      .children(
                        parts
                          .root(
                            h.button.class(
                              'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-base-300 bg-base-100 transition-colors data-[checked]:bg-primary',
                            ),
                          )
                          .children(
                            parts
                              .thumb(
                                h.span.class(
                                  'size-4 rounded-full bg-base-content/40 transition-transform data-[checked]:translate-x-5 data-[checked]:bg-primary-content',
                                ),
                              )
                              .class('ms-1'),
                          ),
                        parts.checked ? 'پین‌شده' : 'پین کردن',
                      ),
                }),
                Switch(h, {
                  props: {
                    checked: model.isArchived,
                    disabled: model.isTrashed,
                  },
                  onToggle: ({ checked }) =>
                    NotePageMessage.ToggledArchived({
                      noteId: model.noteId,
                      isArchived: checked,
                    }),
                  view: parts =>
                    h.label
                      .class(
                        'flex items-center gap-2 rounded-full px-3 py-2 text-sm',
                      )
                      .children(
                        parts
                          .root(
                            h.button.class(
                              'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-base-300 bg-base-100 transition-colors data-[checked]:bg-primary',
                            ),
                          )
                          .children(
                            parts
                              .thumb(
                                h.span.class(
                                  'size-4 rounded-full bg-base-content/40 transition-transform data-[checked]:translate-x-5 data-[checked]:bg-primary-content',
                                ),
                              )
                              .class('ms-1'),
                          ),
                        parts.checked ? 'بازگردانی از آرشیو' : 'آرشیو',
                      ),
                }),
                model.isOwner
                  ? actionButton(h, {
                      onClick: NotePageMessage.ToggledVisibility({
                        visibility: share.next,
                      }),
                      variant: 'ghost',
                      disabled: model.isTrashed,
                    }).children(share.label)
                  : undefined,
                actionButton(h, {
                  onClick: NotePageMessage.RequestedTrashNote(),
                  variant: 'ghost',
                  class: 'me-auto text-error',
                  disabled: model.isTrashed,
                }).children('انتقال به سطل زباله'),
              ),
            ),
            confirmTrash(h, {
              open: model.isTrashConfirmOpen,
              onClose: () => NotePageMessage.RequestedCloseTrash(),
              onConfirm: () => NotePageMessage.ConfirmedTrashNote(),
            }),
            h.p
              .attr('role', 'status')
              .attr('aria-live', 'polite')
              .class('sr-only')
              .children(model.announcement),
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
    SaveDraft.layer,
    ClearDraft.layer,
    ArchiveNote.layer,
    TrashEditedNote.layer,
    SetNotePinned.layer,
    SetNoteArchived.layer,
    SetNoteTags.layer,
    SetNoteVisibility.layer,
    TrashNote.layer,
    RestoreNote.layer,
    RetryNoteSync.layer,
  ]),
)

// NOTES TRASH

export const NotesTrashMessage = UiSchema.TaggedEnum({
  RequestedRestoreNote: { noteId: Schema.String },
  CompletedRestoreNote: { noteId: Schema.String },
  FailedRestoreNote: { noteId: Schema.String, message: Schema.String },
  RequestedRetryNote: { noteId: Schema.String },
  CompletedRetryNote: { noteId: Schema.String },
  FailedRetryNote: { message: Schema.String },
})

export type NotesTrashMessage = typeof NotesTrashMessage.Type

export const NotesTrashEvents = UiSchema.TaggedEnum({
  Restored: { noteId: Schema.String },
})

export type NotesTrashEvents = typeof NotesTrashEvents.Type

const NotesTrashDef = Html.component({
  name: 'NotesTrashPage',
  model: Schema.Struct({
    maybeError: Schema.Option(Schema.String),
    maybeRestoringId: Schema.Option(Schema.String),
    maybeRetryingId: Schema.Option(Schema.String),
    announcement: Schema.String,
  }),
  message: NotesTrashMessage,
  events: NotesTrashEvents,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
  },
})

export const NotesTrashPageNoDeps = NotesTrashDef.make({
  init: () => ({
    maybeError: Option.none(),
    maybeRestoringId: Option.none(),
    maybeRetryingId: Option.none(),
    announcement: '',
  }),

  update: {
    RequestedRestoreNote: ($, { noteId }) => {
      if (Option.isSome($.model.maybeRestoringId)) {
        return $.model
      }

      const isOnline = AsyncResult.isSuccess($.queries.mirror)
        ? $.queries.mirror.value.isOnline
        : true

      if (!isOnline) {
        return $.evolve({
          maybeError: Option.some(RESTORE_OFFLINE_MESSAGE),
        })
      }

      return $.evolve({
        maybeRestoringId: Option.some(noteId),
        maybeError: Option.none(),
      }).run(
        RestoreNote.make({ noteId }).pipe(
          Command.match({
            onSuccess: () => NotesTrashMessage.CompletedRestoreNote({ noteId }),
            onFailure: error =>
              NotesTrashMessage.FailedRestoreNote({
                noteId,
                message: error.message,
              }),
          }),
        ),
      )
    },

    CompletedRestoreNote: ($, { noteId }) =>
      $.evolve({
        maybeRestoringId: Option.none(),
        announcement: 'یادداشت بازگردانی شد',
      }).emit(NotesTrashEvents.Restored({ noteId })),

    FailedRestoreNote: ($, { message }) =>
      $.evolve({
        maybeRestoringId: Option.none(),
        maybeError: Option.some(message),
      }),

    RequestedRetryNote: ($, { noteId }) => {
      if (Option.isSome($.model.maybeRetryingId)) {
        return $.model
      }

      return $.evolve({
        maybeRetryingId: Option.some(noteId),
        maybeError: Option.none(),
      }).run(
        RetryNoteSync.make({ noteId }).pipe(
          Command.match({
            onSuccess: () => NotesTrashMessage.CompletedRetryNote({ noteId }),
            onFailure: error =>
              NotesTrashMessage.FailedRetryNote({
                message: error.message,
              }),
          }),
        ),
      )
    },

    CompletedRetryNote: $ => $.evolve({ maybeRetryingId: Option.none() }),

    FailedRetryNote: ($, { message }) =>
      $.evolve({
        maybeRetryingId: Option.none(),
        maybeError: Option.some(message),
      }),
  },

  head: () => [Head.title('سطل زباله | تالی')],

  view: (h, model) =>
    h.div.class('page-wrap grid gap-4').children(
      PageHeader(h, {
        title: 'سطل زباله',
        subtitle:
          'یادداشت‌های حذف‌شده تا ۳۰ روز اینجا می‌مانند و بعد از آن پاک می‌شوند.',
        actions: h.a
          .attr('href', AppRoute.Notes.href())
          .class('btn btn-ghost')
          .children('بازگشت به یادداشت‌ها'),
      }),
      InlineAlert(h, Option.getOrUndefined(model.maybeError)),
      AsyncResult.match(h.queries.mirror, {
        onInitial: () =>
          h.p
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .children(
              h.span.class('spinner spinner-sm'),
              'در حال خواندن سطل زباله…',
            ),
        onFailure: () =>
          h.p
            .attr('role', 'alert')
            .class('notice notice-error text-sm leading-7')
            .children('خواندن سطل زباله ممکن نشد.'),
        onSuccess: ({ value }) => {
          const rows = sortTrashedNoteRows(value.mirror.trashedNotes)

          return rows.length === 0
            ? h.section
                .class('panel grid justify-items-center gap-2 px-6 py-12')
                .children(EmptyState(h, 'سطل زباله خالی است.'))
            : h.section.class('panel p-4 sm:p-5').children(
                h.ul
                  .class('m-0 list-none divide-y divide-base-300 p-0')
                  .children(
                    Array.map(rows, note => {
                      const isRestoring = Option.contains(
                        model.maybeRestoringId,
                        note.id,
                      )

                      const isRetrying = Option.contains(
                        model.maybeRetryingId,
                        note.id,
                      )

                      return h.li
                        .key(note.id)
                        .class('grid min-w-0 gap-1.5 py-3')
                        .children(
                          h.strong
                            .class(
                              'text-[0.95rem] leading-7 font-semibold break-words',
                            )
                            .children(note.title),
                          note.excerpt === ''
                            ? undefined
                            : h.span
                                .class(
                                  'text-sm leading-7 break-words text-base-content/70',
                                )
                                .children(note.excerpt),
                          h.div
                            .class('flex flex-wrap items-center gap-2')
                            .children(
                              actionButton(h, {
                                onClick: NotesTrashMessage.RequestedRestoreNote(
                                  { noteId: note.id },
                                ),
                                size: 'sm',
                                loading: isRestoring,
                                disabled: Option.isSome(model.maybeRestoringId),
                              }).children(
                                isRestoring ? 'در حال بازگردانی…' : 'بازگردانی',
                              ),
                              Option.isSome(note.syncErrorCode)
                                ? actionButton(h, {
                                    onClick:
                                      NotesTrashMessage.RequestedRetryNote({
                                        noteId: note.id,
                                      }),
                                    variant: 'secondary',
                                    size: 'sm',
                                    loading: isRetrying,
                                    disabled: Option.isSome(
                                      model.maybeRetryingId,
                                    ),
                                  }).children(
                                    isRetrying ? 'در حال تلاش…' : 'تلاش دوباره',
                                  )
                                : undefined,
                            ),
                        )
                    }),
                  ),
              )
        },
      }),
      h.p
        .attr('role', 'status')
        .attr('aria-live', 'polite')
        .class('sr-only')
        .children(model.announcement),
    ),
})

export const NotesTrashPage = NotesTrashPageNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    RestoreNote.layer,
    RetryNoteSync.layer,
  ]),
)
