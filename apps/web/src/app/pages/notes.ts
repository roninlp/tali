import { Array, Effect, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'
import { Collapsible, Field, Form, Toggle } from 'effect/ui/kit'

import { buildVariantInsensitivePattern } from '@tali/domain'

import { dateTimeFormat } from '../../lib/date-format'
import { noteJournal } from '../../lib/note-journal'
import { cleanPreview } from '../../lib/note-markdown'
import { mergedNoteHits } from '../../lib/note-search'
import { type NoteSearchSegment, markMatches } from '../../lib/note-search'
import type { NoteRow } from '../../mirror'
import { noteSections, sortTrashedNoteRows } from '../../page/notes-model'
import { MirrorQuery } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { ConfirmDialog } from '../ui/confirm'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { textField } from '../ui/field'
import {
  chevronRightIcon,
  lockIcon,
  pinIcon,
  plusIcon,
  restoreIcon,
  searchIcon,
  trashIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import {
  RESTORE_OFFLINE_MESSAGE,
  Format,
  FormatBody,
  CreateNote,
  SetNotePinned,
  SetNoteArchived,
  TrashNote,
  RestoreNote,
  RetryNoteSync,
  NoteSearchQuery,
} from './note-commands'
import {
  searchGate,
  liveRegion,
  pendingSet,
  markedSegments,
  tagPicker,
  tagChips,
  noteMenu,
  noteToolbar,
  ContextProps,
} from './note-controls'
import { NotePage } from './note-editor'

/**
 * `/notes`, `/notes/:noteId` and `/notes/trash`, ported from the Foldkit
 * `src/page/notes*` Submodel and its views.
 *
 * Reads are the live mirror (`MirrorQuery`) plus one debounced search Query.
 * Writes are page-local Commands over `Sync.write` and `lib/note-writes.ts`,
 * so every create, edit, pin, archive, tag, trash and restore commits the
 * IndexedDB row and its outbox entry in one transaction, then wakes sync.
 * Restore is the one write that cannot be queued: the sync protocol's
 * tombstone-wins rule means an offline upsert cannot resurrect a row, so it
 * calls `RestoreNote` over RPC and merges the answer into the mirror.
 */

// NOTES INDEX

const PAGE_SIZE = 40

const notebookCover = <M>(h: Html.H<M>) =>
  h.div
    .class('note-stationery')
    .attr('aria-hidden', 'true')
    .children(h.span.class('brand-mark'))

export const NotesMessage = UiSchema.TaggedEnum({
  ToggledMenu: { id: Schema.String },
  SelectedNote: { noteId: Schema.String },
  ClosedNote: {},
  ClickedReset: {},
  ClickedMoreNotes: {},
  UpdatedSearchQuery: { value: Schema.String },
  FocusedResult: { noteId: Schema.String },
  RestoredNewDraft: { title: Schema.String, text: Schema.String },
  JournaledNewDraft: { durable: Schema.Boolean },
  RequestedOpenTagFilter: {},
  RequestedCloseTagFilter: {},
  PickedTagFilter: { tagIds: Schema.Array(Schema.String) },
  ToggledArchive: { open: Schema.Boolean },
  RequestedCreateNote: {},
  RequestedCloseCreate: {},
  ClickedCreateFormat: { format: Format },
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
  ClosedNote: {},
})

export type NotesEvents = typeof NotesEvents.Type

const ResultRef = Html.ref('note-result', 'a')

const RestoreNewDraft = Command.make(
  'notes/RestoreNewDraft',
  { args: { userId: Schema.String } },
  ({ userId }) =>
    Effect.sync(() => {
      const draft = noteJournal(userId, 'new').read()

      return NotesMessage.RestoredNewDraft({
        title: draft?.title ?? '',
        text: draft?.text ?? '',
      })
    }),
)

const JournalNewDraft = Command.make(
  'notes/JournalNewDraft',
  {
    args: { userId: Schema.String, title: Schema.String, text: Schema.String },
  },
  ({ userId, title, text }) =>
    Effect.sync(() => {
      const journal = noteJournal(userId, 'new')
      const sequence = (journal.read()?.sequence ?? 0) + 1

      const durable = journal.write({
        title,
        text,
        baseTitle: '',
        baseText: '',
        version: 0,
        sequence,
        savedAt: new Date().toISOString(),
      })

      return NotesMessage.JournaledNewDraft({ durable })
    }),
)

const NotesIndexDef = Html.component({
  name: 'NotesPage',
  props: Schema.Struct({
    ...ContextProps,
    noteId: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    menu: Schema.String,
    selected: Schema.String,
    created: Schema.String,
    query: Schema.String,
    shown: Schema.Int,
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

        return q === undefined ? undefined : { q, tagIds: model.selectedTagIds }
      },
    },
  },
})

export const NotesPageNoDeps = NotesIndexDef.make({
  init: $ => ({
    menu: '',
    selected: $.props.noteId ?? '',
    created: '',
    query: '',
    shown: PAGE_SIZE,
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
    ToggledMenu: ($, { id }) => $.evolve({ menu: id }),
    SelectedNote: ($, { noteId }) =>
      $.evolve({ selected: noteId, created: '', isCreateOpen: false }),
    ClosedNote: $ => $.emit(NotesEvents.ClosedNote()),
    ClickedReset: $ =>
      $.evolve({
        query: '',
        shown: PAGE_SIZE,
        selectedTagIds: [],
        showArchived: false,
      }),
    ClickedMoreNotes: $ => $.evolve({ shown: $.model.shown + PAGE_SIZE }),
    UpdatedSearchQuery: ($, { value }) =>
      $.evolve({ query: value, shown: PAGE_SIZE }),

    FocusedResult: ($, { noteId }) =>
      $.run(
        HtmlCommand.Focus.make({ ref: ResultRef.at(noteId) }).pipe(
          Command.asNoop,
        ),
      ),
    RestoredNewDraft: ($, { title, text }) =>
      $.model.createTitle || $.model.createText
        ? $.model
        : $.evolve({ createTitle: title, createText: text }),
    JournaledNewDraft: ($, { durable }) =>
      durable
        ? $.model
        : $.evolve({
            maybeError: Option.some(
              'پیش‌نویس هنوز ذخیره نشده است. پیش از خروج ساختن یادداشت را بزنید.',
            ),
          }),

    RequestedOpenTagFilter: $ => $.evolve({ isTagFilterOpen: true }),
    RequestedCloseTagFilter: $ => $.evolve({ isTagFilterOpen: false }),

    PickedTagFilter: ($, { tagIds }) =>
      $.evolve({ selectedTagIds: tagIds, shown: PAGE_SIZE }),

    ToggledArchive: ($, { open }) => $.evolve({ showArchived: open }),

    RequestedCreateNote: $ => {
      const next = $.evolve({ isCreateOpen: true, maybeError: Option.none() })
      const userId = $.props.preferences?.userId

      return userId && !$.model.createText && !$.model.createTitle
        ? next.run(RestoreNewDraft.make({ userId }))
        : next
    },

    RequestedCloseCreate: $ =>
      $.model.isCreating ? $.model : $.evolve({ isCreateOpen: false }),

    ClickedCreateFormat: ($, { format }) =>
      $.run(
        FormatBody.make({ id: 'create-note-body', format }).pipe(
          Command.asNoop,
        ),
      ),

    UpdatedCreateTitle: ($, { title }) => {
      const next = $.evolve({ createTitle: title })
      const userId = $.props.preferences?.userId

      return userId
        ? next.run(
            JournalNewDraft.make({ userId, title, text: $.model.createText }),
          )
        : next
    },

    UpdatedCreateText: ($, { text }) => {
      const next = $.evolve({ createText: text })
      const userId = $.props.preferences?.userId

      return userId
        ? next.run(
            JournalNewDraft.make({ userId, text, title: $.model.createTitle }),
          )
        : next
    },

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
        selected: noteId,
        created: noteId,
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
    const activeId = h.props.noteId
    const focused = activeId !== undefined && !model.isCreateOpen

    return h.div.class('page-wrap notebook').children(
      h.div
        .class(
          focused || model.isCreateOpen
            ? 'note-library hidden lg:grid'
            : 'note-library grid',
        )
        .children(
          h.header.class('note-library-head').children(
            h.h1.class('m-0 me-auto text-2xl font-bold').children('یادداشت‌ها'),
            actionButton(h, {
              class: 'min-h-11 gap-1 px-3',
              disabled: model.isCreateOpen,
              onClick: NotesMessage.RequestedCreateNote(),
            }).children(plusIcon(h, 'size-4'), 'یادداشت تازه'),
            h.a
              .attr('href', AppRoute.NotesTrash.href())
              .attr('aria-label', 'سطل زباله')
              .attr('title', 'سطل زباله')
              .class('btn btn-ghost size-11 p-0')
              .children(trashIcon(h, 'size-5')),
          ),
          model.isCreateOpen
            ? undefined
            : InlineAlert(h, Option.getOrUndefined(model.maybeError)),
          AsyncResult.match(h.queries.mirror, {
            onInitial: () =>
              h.p
                .attr('role', 'status')
                .class('note-wait')
                .children(
                  h.span.class('spinner spinner-sm'),
                  'در حال خواندن یادداشت‌ها…',
                ),
            onFailure: () => InlineAlert(h, 'خواندن یادداشت‌ها ممکن نشد.'),
            onSuccess: ({ value }) => {
              const { notes, tags } = value.mirror
              const pending = pendingSet(value.pendingKeys)
              const sections = noteSections(notes, model.selectedTagIds)
              const pattern = buildVariantInsensitivePattern(query)

              const remote = AsyncResult.isSuccess(h.queries.results)
                ? h.queries.results.value
                : []

              const hits = query
                ? mergedNoteHits(
                    notes,
                    query,
                    model.selectedTagIds,
                    pending,
                    remote,
                  )
                : []

              const noMatches = query
                ? hits.length === 0
                : sections.active.length +
                    sections.pinned.length +
                    sections.archived.length ===
                  0

              const date = dateTimeFormat('fa-IR', {
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
                timeZone: h.props.preferences?.timeZone ?? 'Asia/Tehran',
              })

              // Search the entire library, but only mount the visible batch.
              // Keyboard navigation and the rendered rows share this boundary.
              const results = hits.slice(0, model.shown)
              const pinned = sections.pinned.slice(0, model.shown)
              const active = sections.active.slice(0, model.shown)

              const archived = model.showArchived
                ? sections.archived.slice(0, model.shown)
                : []

              const ordered = query
                ? results.map(({ row }) => row)
                : [...pinned, ...active, ...archived]

              const hasMore = query
                ? results.length < hits.length
                : pinned.length < sections.pinned.length ||
                  active.length < sections.active.length ||
                  (model.showArchived &&
                    archived.length < sections.archived.length)

              const order = new Map(
                ordered.map((item, index) => [item.id, index]),
              )

              const row = (
                note: NoteRow,
                segments?: ReadonlyArray<NoteSearchSegment>,
              ) => {
                const title =
                  cleanPreview(note.title).slice(0, 120) || 'یادداشت بی‌نام'

                // Quick notes use their first line as the title.
                const excerpt = cleanPreview(note.excerpt)

                const preview = excerpt.startsWith(title + ' ')
                  ? excerpt.slice(title.length + 1)
                  : excerpt

                const changed = Date.parse(note.updatedAt)

                const selected =
                  !model.isCreateOpen &&
                  (activeId ?? model.selected) === note.id

                const queued = pending.has(note.id)
                const failed = Option.isSome(note.syncErrorCode)

                return h.li
                  .key(note.id)
                  .class(selected ? 'note-result note-selected' : 'note-result')
                  .children(
                    h.a
                      .ref(ResultRef.at(note.id))
                      .on(
                        'keydown',
                        ({ key, composing, ctrl, meta, alt, shift }) => {
                          if (
                            composing ||
                            ctrl ||
                            meta ||
                            alt ||
                            shift ||
                            (key !== 'ArrowUp' && key !== 'ArrowDown')
                          )
                            return undefined

                          const next =
                            ordered[
                              (order.get(note.id) ?? 0) +
                                (key === 'ArrowDown' ? 1 : -1)
                            ]

                          return next
                            ? NotesMessage.FocusedResult({ noteId: next.id })
                            : undefined
                        },
                        { preventDefault: true },
                      )
                      .attr(
                        'href',
                        AppRoute.Note.href({ params: { noteId: note.id } }),
                      )
                      .attr(
                        'aria-current',
                        focused && activeId === note.id ? 'page' : undefined,
                      )
                      .on(
                        'click',
                        NotesMessage.SelectedNote({ noteId: note.id }),
                      )
                      .class('note-preview')
                      .children(
                        h.strong
                          .attr('dir', 'auto')
                          .class('line-clamp-1 text-[1rem] leading-7')
                          .children(
                            pattern
                              ? markedSegments(h, markMatches(title, pattern))
                              : title,
                          ),
                        segments?.length || (preview && preview !== title)
                          ? h.span
                              .attr('dir', 'auto')
                              .class(
                                'line-clamp-2 text-sm leading-6 text-base-content/75',
                              )
                              .children(
                                segments?.length
                                  ? markedSegments(h, segments)
                                  : preview,
                              )
                          : undefined,
                        h.span
                          .class('note-byline')
                          .children(
                            Number.isFinite(changed)
                              ? h.time
                                  .attr('datetime', note.updatedAt)
                                  .children(date.format(changed))
                              : undefined,
                            h.span
                              .class('inline-flex items-center gap-1')
                              .children(
                                note.visibility === 'shared'
                                  ? undefined
                                  : lockIcon(h, 'size-3'),
                                note.visibility === 'shared'
                                  ? 'مشترک با خانه'
                                  : 'خصوصی',
                              ),
                            note.isArchived
                              ? h.span.children('آرشیو')
                              : undefined,
                            failed
                              ? h.span
                                  .class('text-error')
                                  .children('خطای همگام‌سازی')
                              : queued
                                ? h.span.children('روی دستگاه')
                                : undefined,
                            tagChips(h, tags, note.tagIds),
                          ),
                      ),
                    h.div.class('note-row-actions').children(
                      Toggle(h, {
                        props: { pressed: note.isPinned },
                        onToggle: ({ pressed }) =>
                          NotesMessage.ClickedTogglePinned({
                            noteId: note.id,
                            isPinned: pressed,
                          }),
                      })
                        .class(
                          'btn btn-ghost size-11 p-0 aria-pressed:bg-primary/10 aria-pressed:text-primary',
                        )
                        .attr('aria-label', `پین ${title}`)
                        .children(pinIcon(h, 'size-4')),
                      noteMenu(h, {
                        key: `${note.id}-menu`,
                        label: `دستورهای ${title}`,
                        open: model.menu === note.id,
                        show: NotesMessage.ToggledMenu({ id: note.id }),
                        hide: NotesMessage.ToggledMenu({ id: '' }),
                        actions: [
                          {
                            value: 'archive',
                            label: note.isArchived
                              ? 'بازگردانی از آرشیو'
                              : 'آرشیو',
                            message: NotesMessage.ClickedToggleArchived({
                              noteId: note.id,
                              isArchived: !note.isArchived,
                            }),
                          },
                          {
                            value: 'trash',
                            label: 'حذف و انتقال به سطل زباله',
                            message: NotesMessage.RequestedTrashNote({
                              noteId: note.id,
                            }),
                          },
                        ],
                      }),
                    ),
                  )
              }

              const group = (title: string, rows: ReadonlyArray<NoteRow>) =>
                rows.length === 0
                  ? undefined
                  : h.section
                      .class('grid min-w-0 gap-1')
                      .children(
                        h.h2.class('note-group-title').children(title),
                        h.ul
                          .class('note-results')
                          .children(rows.map(note => row(note))),
                      )

              return h.div.class('note-collection').children(
                h.div.class('flex min-w-0 items-center gap-2').children(
                  h.div.class('note-search').children(
                    searchIcon(h, 'size-4'),
                    textField(h, {
                      key: 'note-search',
                      id: 'note-search',
                      label: 'جست‌وجو در یادداشت‌ها',
                      dir: model.query ? 'auto' : 'rtl',
                      type: 'search',
                      value: model.query,
                      placeholder: 'جست‌وجو در عنوان و متن',
                      class: 'min-w-0 flex-1 [&>label]:sr-only',
                      autoComplete: 'off',
                      onUpdate: value =>
                        NotesMessage.UpdatedSearchQuery({ value }),
                    }),
                  ),
                  tags.length
                    ? h.div.class('max-w-[42%]').children(
                        tagPicker(h, tags, {
                          key: 'note-tag-filter',
                          value: model.selectedTagIds,
                          open: model.isTagFilterOpen,
                          label: 'فیلتر برچسب',
                          placeholder: 'برچسب',
                          onOpen: NotesMessage.RequestedOpenTagFilter(),
                          onClose: NotesMessage.RequestedCloseTagFilter(),
                          onPick: tagIds =>
                            NotesMessage.PickedTagFilter({ tagIds }),
                        }),
                      )
                    : undefined,
                ),
                query || model.selectedTagIds.length
                  ? h.div
                      .class(
                        'flex min-w-0 flex-wrap items-center justify-between gap-2',
                      )
                      .children(
                        tagChips(h, tags, model.selectedTagIds),
                        actionButton(h, {
                          variant: 'ghost',
                          size: 'sm',
                          onClick: NotesMessage.ClickedReset(),
                        }).children('پاک کردن فیلترها'),
                      )
                  : undefined,
                query && AsyncResult.isFailure(h.queries.results)
                  ? h.p
                      .attr('role', 'status')
                      .class('m-0 text-xs')
                      .children('نتیجه‌های روی دستگاه')
                  : undefined,
                h.div
                  .key('rows')
                  .class('note-rows')
                  .children(
                    noMatches
                      ? h.div
                          .class('note-no-results')
                          .children(
                            query || model.selectedTagIds.length
                              ? undefined
                              : notebookCover(h),
                            h.p
                              .class('font-semibold')
                              .children(
                                query || model.selectedTagIds.length
                                  ? 'یادداشتی با این فیلترها پیدا نشد.'
                                  : 'هنوز یادداشتی ندارید.',
                              ),
                            query || model.selectedTagIds.length
                              ? undefined
                              : h.p.children(
                                  'برای نوشتن، «یادداشت تازه» را بزنید.',
                                ),
                          )
                      : undefined,
                    query
                      ? h.ul
                          .attr('aria-label', 'نتیجه‌های جست‌وجو')
                          .class('note-results')
                          .children(
                            results.map(hit => row(hit.row, hit.hit.segments)),
                          )
                      : undefined,
                    query ? undefined : group('پین‌شده', pinned),
                    query ? undefined : group('اخیر', active),
                    !query && sections.archived.length
                      ? Collapsible(h, {
                          key: 'archive',
                          props: { open: model.showArchived },
                          onEmit: {
                            Toggled: ({ open }) =>
                              NotesMessage.ToggledArchive({ open }),
                            Settled: () => undefined,
                          },
                          view: parts =>
                            parts
                              .root(h.section)
                              .children(
                                parts
                                  .trigger(
                                    h.button.class('btn btn-ghost min-h-11'),
                                  )
                                  .children(
                                    `آرشیو (${sections.archived.length.toLocaleString('fa-IR')})`,
                                  ),
                                parts
                                  .panel(h.div)
                                  ?.children(
                                    h.ul
                                      .class('m-0 grid min-w-0 list-none p-0')
                                      .children(
                                        archived.map(note => row(note)),
                                      ),
                                  ),
                              ),
                        })
                      : undefined,
                    hasMore
                      ? actionButton(h, {
                          variant: 'ghost',
                          onClick: NotesMessage.ClickedMoreNotes(),
                        }).children('نمایش یادداشت‌های بیشتر')
                      : undefined,
                  ),
              )
            },
          }),
          ConfirmDialog(h, {
            key: 'notes-trash-confirm',
            props: {
              open: Option.isSome(model.maybeTrashTarget),
              title: 'انتقال به سطل زباله',
              body: 'این یادداشت تا ۳۰ روز قابل بازگردانی است.',
              confirmLabel: 'انتقال به سطل',
              cancelLabel: 'انصراف',
              danger: true,
            },
            onEmit: {
              Confirmed: () => NotesMessage.ConfirmedTrashNote(),
              Cancelled: () => NotesMessage.RequestedCloseTrash(),
            },
          }),
          liveRegion(h, model.announcement),
        ),
      model.isCreateOpen
        ? Form(h, {
            onEmit: {
              Submitted: () => NotesMessage.SubmittedCreateNote(),
            },
            view: form =>
              form.root(h.form.class('note-document')).children(
                h.header.class('note-bar').children(
                  h.h2
                    .class('me-auto text-lg font-bold')
                    .children('یادداشت تازه'),
                  actionButton(h, {
                    variant: 'ghost',
                    onClick: NotesMessage.RequestedCloseCreate(),
                    disabled: model.isCreating,
                  }).children('بستن'),
                  actionButton(h, {
                    type: 'submit',
                    loading: model.isCreating,
                    disabled:
                      !model.createTitle.trim() && !model.createText.trim(),
                  }).children('ساختن یادداشت'),
                  h.div
                    .class('note-meta')
                    .children(
                      h.span
                        .class('note-privacy')
                        .children(lockIcon(h, 'size-4'), 'خصوصی'),
                      h.span.children('فقط شما این یادداشت را می‌بینید.'),
                    ),
                ),
                InlineAlert(h, Option.getOrUndefined(model.maybeError)),
                h.div.class('note-sheet note-write').children(
                  textField(h, {
                    key: 'create-note-title',
                    id: 'create-note-title',
                    label: 'عنوان یادداشت',
                    dir: model.createTitle ? 'auto' : 'rtl',
                    value: model.createTitle,
                    placeholder: 'عنوان اختیاری',
                    disabled: model.isCreating,
                    class: '[&>label]:sr-only',
                    onUpdate: title =>
                      NotesMessage.UpdatedCreateTitle({ title }),
                  }),
                  noteToolbar(h, {
                    onFormat: format =>
                      NotesMessage.ClickedCreateFormat({ format }),
                    disabled: model.isCreating,
                  }),
                  Field(h, {
                    key: 'create-note-body',
                    props: {
                      id: 'create-note-body',
                      disabled: model.isCreating,
                    },
                    view: field =>
                      field.root(h.div.class('grid min-w-0')).children(
                        field
                          .label(h.label.class('sr-only'))
                          .children('متن یادداشت'),
                        field
                          .control(h.textarea)
                          .value(model.createText)
                          .attr('autofocus', '')
                          .attr('dir', model.createText ? 'auto' : 'rtl')
                          .attr('placeholder', 'از همین‌جا شروع کنید…')
                          .attr('rows', '5')
                          .class('field-input note-text')
                          .on(
                            'input',
                            ({ value }: { readonly value: string }) =>
                              NotesMessage.UpdatedCreateText({
                                text: value,
                              }),
                          ),
                      ),
                  }),
                ),
              ),
          })
        : focused
          ? NotePage(h, {
              key: activeId,
              props: {
                ...h.props,
                noteId: activeId,
                startEditing: model.created === activeId,
              },
              onEmit: {
                Trashed: () => NotesMessage.ClosedNote(),
                Archived: () => NotesMessage.ClosedNote(),
                CreatedCopy: ({ noteId }) =>
                  NotesMessage.CompletedCreateNote({ noteId }),
              },
            })
          : h.div.class('note-landing hidden lg:grid').children(
              notebookCover(h),
              h.h2.class('text-2xl font-bold').children('دفتر یادداشت شما'),
              h.p
                .class('max-w-xs text-base-content/75')
                .children(
                  'یادداشتی را برای خواندن باز کنید یا یک یادداشت خصوصی بنویسید.',
                ),
              actionButton(h, {
                variant: 'soft',
                class: 'mt-2',
                onClick: NotesMessage.RequestedCreateNote(),
              }).children(plusIcon(h, 'size-4'), 'شروع به نوشتن'),
            ),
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
    h.div.class('page-wrap grid max-w-4xl gap-4').children(
      PageHeader(h, {
        title: 'سطل زباله',
        subtitle:
          'یادداشت‌های حذف‌شده تا ۳۰ روز اینجا می‌مانند و بعد از آن پاک می‌شوند.',
        actions: h.a
          .attr('href', AppRoute.Notes.href())
          .class('btn btn-ghost')
          .children(chevronRightIcon(h, 'size-4'), 'بازگشت به یادداشت‌ها'),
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
            ? EmptyState(h, {
                title: 'سطل زباله خالی است',
                description: 'یادداشت‌های حذف‌شده اینجا می‌مانند.',
                icon: trashIcon(h, 'size-6'),
              })
            : h.section.class('grid gap-2').children(
                h.ul.class('note-bin panel').children(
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
                      .class('note-bin-item')
                      .children(
                        h.div.class('grid min-w-0 gap-1').children(
                          h.strong
                            .attr('dir', 'auto')
                            .class(
                              'text-base leading-7 font-semibold wrap-anywhere',
                            )
                            .children(
                              cleanPreview(note.title) || 'یادداشت بی‌نام',
                            ),
                          note.excerpt === ''
                            ? undefined
                            : h.span
                                .class(
                                  'line-clamp-2 text-sm leading-7 wrap-anywhere text-base-content/70',
                                )
                                .attr('dir', 'auto')
                                .children(cleanPreview(note.excerpt)),
                        ),
                        h.div
                          .class('flex flex-wrap items-center gap-2')
                          .children(
                            actionButton(h, {
                              onClick: NotesTrashMessage.RequestedRestoreNote({
                                noteId: note.id,
                              }),
                              variant: 'soft',
                              loading: isRestoring,
                              disabled: Option.isSome(model.maybeRestoringId),
                            }).children(
                              restoreIcon(h, 'size-4'),
                              isRestoring ? 'در حال بازگردانی…' : 'بازگردانی',
                            ),
                            Option.isSome(note.syncErrorCode)
                              ? actionButton(h, {
                                  onClick: NotesTrashMessage.RequestedRetryNote(
                                    {
                                      noteId: note.id,
                                    },
                                  ),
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
      liveRegion(h, model.announcement),
    ),
})

export const NotesTrashPage = NotesTrashPageNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    RestoreNote.layer,
    RetryNoteSync.layer,
  ]),
)

export { CreateNote, RestoreNote, TrashNote } from './note-commands'

export {
  LoadNote,
  SaveNote,
  NotePageEvents,
  NotePageMessage,
  NotePageNoDeps,
  NotePage,
  noteStatus,
  persistNoteEdit,
} from './note-editor'
