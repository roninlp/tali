import { Array, Clock, Effect, Option, Predicate, Schema } from 'effect'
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
  Button,
  Checkbox,
  Collapsible,
  Dialog,
  Form,
  RadioGroup,
  Select,
} from 'effect/ui/kit'

import {
  EventExceptionId,
  EventId,
  LocalDate,
  type Digits,
  isRealLocalDate,
  localizeDigits,
  uuidV7,
} from '@tali/domain'

import { AuthFailure } from '../../lib/auth-api'
import { fetchCalendarMonth, fetchCalendarWeek } from '../../lib/calendar-api'
import {
  CalendarEventOccurrence,
  CalendarMonthPayload,
  CalendarWeekPayload,
} from '../../lib/calendar-data'
import {
  CalendarEventDraft,
  EVENT_MISSING_COPY,
  applyEventChangeFromServer,
  applyEventScopeInMirror,
  createEventInMirror,
  deleteEventWithinScope,
  draftFromOccurrence,
  editEventWithinScope,
  eventFromMirror,
  eventScopeUsesServer,
  newScopedIds,
  occurrenceDurationMinutes,
  occurrenceStartMinutes,
  occurrenceTimeLabel,
  timingOfDraft,
  toEventRow,
} from '../../lib/event-writes'
import {
  ADVANCE_OPTIONS,
  type OccasionRow,
  OccasionRow as OccasionRowSchema,
  advanceLabel,
  createOccasionInMirror,
  deleteOccasionInMirror,
  formatAdvanceReminder,
  formatOccasionDate,
  prepareOccasionTaskInMirror,
  updateOccasionInMirror,
  upcomingOccasions,
} from '../../lib/occasion-writes'
import { withRpcClient } from '../../lib/rpc'
import {
  completeTaskInMirror,
  createTaskInMirror,
  moveTaskInMirror,
  updateTaskInMirror,
} from '../../lib/task-writes'
import {
  setVisibilityInMirror,
  shareActionOf,
} from '../../lib/visibility-writes'
import { entityKey } from '../../mirror'
import {
  CalendarFetchState,
  type CalendarView,
  type CalendarViewName,
  PRIORITY_LABELS,
  calendarViewOf,
  dayLabel,
  emptyDayCopy,
  emptyWeekCopy,
  jalaliDayNumber,
  monthDayLabel,
  monthEventSummary,
  monthNameOf,
  monthOccasionSummary,
  monthTitle,
  showsSourceHint,
  sourceText,
  shiftDay,
  shiftMonth,
  taskCountLabel,
  todayIn,
  weekDaysFor,
  weekTitle,
  weekdayOf,
} from '../../page/calendar-model'
import {
  type DisplayFields,
  Preferences,
  displayFieldsOf,
} from '../../preferences-model'
import { clockEvents } from '../../ui/dom-stream'
import { MirrorQuery, Sync } from '../data/sync'
import type { SyncSnapshot } from '../data/sync'
import { actionButton } from '../ui/button'
import { classNames } from '../ui/class-names'
import { ConfirmDialog } from '../ui/confirm'
import { InlineAlert } from '../ui/feedback'
import { textField } from '../ui/field'
import {
  calendarIcon,
  checkIcon,
  chevronDownIcon,
  chevronLeftIcon,
  chevronRightIcon,
  plusIcon,
  repeatIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import {
  JalaliPicker,
  PickerMode,
  pickerDisplayValue,
  pickerTrigger,
} from '../ui/picker'
import {
  DIALOG_POPUP_CLASS,
  DIALOG_VIEWPORT_CLASS,
  selectPlacement,
} from '../ui/popup'

/**
 * `/calendar`, ported from the Foldkit week/month Submodel.
 *
 * The screen paints the same domain read models the API serves: the `mirror`
 * query is the local-first base every view is built from, the week and month
 * queries are the server snapshots, and `calendar-model.ts` overlays the two
 * exactly as the Foldkit screen did. Nothing here re-derives Jalali math or
 * recurrence: `calendarViewOf`, `weekFromMirror`, `monthFromMirror` and the
 * shared occasion projections do the work.
 *
 * Writes are page-local Commands over `Sync.write`, so the IndexedDB row and
 * its outbox entry commit together and the mirror stream repaints the grid.
 * Jolting the read models after a write is a Command `invalidates`; local ids
 * stay in the dirty overlay, which keeps a just-written row visible while the
 * outbox drains and is idempotent afterwards.
 */

// ── Schemas ───────────────────────────────────────────────────────────────

const CalendarTaskDraft = Schema.Struct({
  date: Schema.String,
  value: Schema.String,
})

type CalendarTaskDraft = typeof CalendarTaskDraft.Type

const CalendarQuickEventDraft = Schema.Struct({
  date: Schema.String,
  title: Schema.String,
  allDay: Schema.Boolean,
  startTime: Schema.String,
  endTime: Schema.String,
  open: Schema.Boolean,
})

type CalendarQuickEventDraft = typeof CalendarQuickEventDraft.Type

const CalendarEditScope = Schema.Literals([
  'thisOccurrence',
  'thisAndFollowing',
])

type CalendarEditScope = typeof CalendarEditScope.Type

const CalendarScopeAction = Schema.Literals(['edit', 'delete'])

type CalendarScopeAction = typeof CalendarScopeAction.Type

const CalendarEventEditorState = Schema.Struct({
  occurrence: CalendarEventOccurrence,
  draft: CalendarEventDraft,
})

type CalendarEventEditorState = typeof CalendarEventEditorState.Type

const CalendarPendingScope = Schema.Struct({
  action: CalendarScopeAction,
  occurrence: CalendarEventOccurrence,
  maybeDraft: Schema.Option(CalendarEventDraft),
})

type CalendarPendingScope = typeof CalendarPendingScope.Type

const ConfirmTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(['occasion']),
    occasionId: Schema.String,
    title: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literals(['event']),
    occurrence: CalendarEventOccurrence,
  }),
])

type ConfirmTarget = typeof ConfirmTarget.Type

const PickerTarget = Schema.Struct({
  open: Schema.Boolean,
  target: Schema.String,
  mode: Schema.Literals(['date', 'time', 'datetime']),
})

type PickerTarget = typeof PickerTarget.Type

const CalendarModel = Schema.Struct({
  now: Schema.Finite,
  view: Schema.Literals(['week', 'month']),
  anchor: Schema.String,
  maybeSelectedDay: Schema.Option(Schema.String),
  planningOpen: Schema.Boolean,
  dirtyTaskIds: Schema.Array(Schema.String),
  dirtyEventIds: Schema.Array(Schema.String),
  taskDrafts: Schema.Array(CalendarTaskDraft),
  quickEvents: Schema.Array(CalendarQuickEventDraft),
  maybeBusyKey: Schema.Option(Schema.String),
  maybePageError: Schema.Option(Schema.String),
  announcement: Schema.String,
  maybeEditingEvent: Schema.Option(CalendarEventEditorState),
  maybePendingScope: Schema.Option(CalendarPendingScope),
  eventScope: CalendarEditScope,
  isEventBusy: Schema.Boolean,
  maybeEditorError: Schema.Option(Schema.String),
  maybeConfirm: Schema.Option(ConfirmTarget),
  occasionFormOpen: Schema.Boolean,
  occasionEditingId: Schema.Option(Schema.String),
  occasionTitle: Schema.String,
  occasionOriginDate: Schema.String,
  occasionYearly: Schema.Boolean,
  occasionAdvance: Schema.String,
  isAdvanceOpen: Schema.Boolean,
  maybeOccasionBusy: Schema.Option(Schema.String),
  maybeOccasionError: Schema.Option(Schema.String),
  occasionAnnouncement: Schema.String,
  picker: PickerTarget,
})

type CalendarModel = typeof CalendarModel.Type

// ── Messages ──────────────────────────────────────────────────────────────

export const CalendarMessage = UiSchema.TaggedEnum({
  TickedCalendar: { now: Schema.Finite },
  SelectedCalendarView: { view: Schema.Literals(['week', 'month']) },
  PressedPreviousWeek: {},
  PressedNextWeek: {},
  PressedTodayWeek: {},
  PressedPreviousMonth: {},
  PressedNextMonth: {},
  PressedTodayMonth: {},
  SelectedCalendarDay: { date: Schema.String },
  ClosedCalendarDay: {},
  OpenedDayInWeek: { date: Schema.String },
  ClickedTogglePlanning: {},
  ToggledOccasionForm: {},
  UpdatedTaskDraft: { date: Schema.String, value: Schema.String },
  SubmittedTaskQuickAdd: { date: Schema.String },
  CompletedCreateCalendarTask: {
    taskId: Schema.String,
    title: Schema.String,
    date: Schema.String,
  },
  FailedCreateCalendarTask: { message: Schema.String },
  ClickedCompleteCalendarTask: {
    taskId: Schema.String,
    title: Schema.String,
    projected: Schema.Boolean,
  },
  CompletedCompleteCalendarTask: {
    taskId: Schema.String,
    title: Schema.String,
  },
  FailedCompleteCalendarTask: { message: Schema.String },
  ClickedPrioritizeCalendarTask: {
    taskId: Schema.String,
    title: Schema.String,
    priority: Schema.Literals(['high', 'medium', 'low']),
    currentPriority: Schema.Literals(['high', 'medium', 'low']),
    projected: Schema.Boolean,
  },
  CompletedPrioritizeCalendarTask: {
    taskId: Schema.String,
    title: Schema.String,
    priority: Schema.Literals(['high', 'medium', 'low']),
  },
  FailedPrioritizeCalendarTask: { message: Schema.String },
  ClickedMoveCalendarTask: {
    taskId: Schema.String,
    title: Schema.String,
    date: Schema.String,
    days: Schema.Int,
    projected: Schema.Boolean,
  },
  CompletedMoveCalendarTask: {
    taskId: Schema.String,
    title: Schema.String,
    target: Schema.String,
  },
  FailedMoveCalendarTask: { message: Schema.String },
  ToggledEventQuickAdd: { date: Schema.String, isOpen: Schema.Boolean },
  UpdatedQuickEventTitle: { date: Schema.String, value: Schema.String },
  ToggledQuickEventAllDay: { date: Schema.String, allDay: Schema.Boolean },
  UpdatedQuickEventStart: { date: Schema.String, value: Schema.String },
  UpdatedQuickEventEnd: { date: Schema.String, value: Schema.String },
  SubmittedEventQuickAdd: { date: Schema.String },
  CompletedCreateCalendarEvent: {
    eventId: Schema.String,
    title: Schema.String,
    date: Schema.String,
  },
  FailedCreateCalendarEvent: { message: Schema.String },
  OpenedEventEditor: { occurrence: CalendarEventOccurrence },
  ClosedEventEditor: {},
  UpdatedEventEditorTitle: { value: Schema.String },
  ToggledEventEditorAllDay: { allDay: Schema.Boolean },
  SubmittedEventEditor: {},
  ClickedToggleEventVisibility: {},
  CompletedSetEventVisibility: {
    eventId: Schema.String,
    visibility: Schema.Literals(['private', 'shared']),
  },
  FailedSetEventVisibility: { message: Schema.String },
  ClickedDeleteEvent: {},
  SelectedEventScope: { scope: CalendarEditScope },
  PressedConfirmEventScope: {},
  PressedCancelEventScope: {},
  CompletedCommitEventScope: {
    action: CalendarScopeAction,
    scope: CalendarEditScope,
    seriesId: Schema.String,
    maybeFollowingId: Schema.Option(Schema.String),
    title: Schema.String,
  },
  FailedCommitEventScope: { message: Schema.String },
  UpdatedOccasionTitle: { value: Schema.String },
  ToggledOccasionYearly: { yearly: Schema.Boolean },
  SelectedOccasionAdvance: { value: Schema.String },
  RequestedOpenAdvance: {},
  RequestedCloseAdvance: {},
  SubmittedOccasion: {},
  ClickedEditOccasion: { occasionId: Schema.String },
  ClickedToggleOccasionVisibility: {},
  CompletedSetOccasionVisibility: {
    occasionId: Schema.String,
    visibility: Schema.Literals(['private', 'shared']),
  },
  FailedSetOccasionVisibility: { message: Schema.String },
  ClickedCancelOccasionEdit: {},
  CompletedSaveOccasion: {
    occasionId: Schema.String,
    title: Schema.String,
    isEdit: Schema.Boolean,
  },
  FailedSaveOccasion: { message: Schema.String },
  ClickedDeleteOccasion: { occasionId: Schema.String, title: Schema.String },
  ClickedPrepareOccasion: { occasionId: Schema.String },
  CompletedPrepareOccasion: { title: Schema.String, created: Schema.Boolean },
  FailedPrepareOccasion: {
    noUpcomingOccurrence: Schema.Boolean,
    message: Schema.String,
  },
  CompletedDeleteOccasion: { occasionId: Schema.String, title: Schema.String },
  FailedDeleteOccasion: { message: Schema.String },
  RequestedCloseConfirm: {},
  ConfirmedDelete: {},
  OpenedPicker: { target: Schema.String, mode: PickerMode },
  PickedPickerValue: { value: Schema.String },
  ClearedPickerValue: {},
  RequestedClosePicker: {},
})

export type CalendarMessage = typeof CalendarMessage.Type

// ── Queries ───────────────────────────────────────────────────────────────

/**
 * The server week snapshot. A `Network` failure keeps the screen on the mirror
 * projection, which is why the error is carried as a value instead of
 * blanking the view.
 */
export class CalendarWeekQuery extends Query.Service<CalendarWeekQuery>()(
  'calendar/Week',
  {
    args: { anchor: Schema.String },
    success: CalendarWeekPayload,
    error: AuthFailure,
    staleTime: '30 seconds',
    refetchInterval: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    ({ anchor }: { readonly anchor: string }) =>
      fetchCalendarWeek(anchor, Option.none()).pipe(
        Effect.flatMap(result =>
          result.ok
            ? result.notModified
              ? Effect.fail(
                  AuthFailure.make({ code: 'InternalError', retryable: true }),
                )
              : Effect.succeed(result.model)
            : Effect.fail(result.error),
        ),
      ),
  )
}

/** The server month snapshot; the selected day is rebuilt locally. */
export class CalendarMonthQuery extends Query.Service<CalendarMonthQuery>()(
  'calendar/Month',
  {
    args: { anchor: Schema.String },
    success: CalendarMonthPayload,
    error: AuthFailure,
    staleTime: '30 seconds',
    refetchInterval: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    ({ anchor }: { readonly anchor: string }) =>
      fetchCalendarMonth(anchor, Option.none(), Option.none()).pipe(
        Effect.flatMap(result =>
          result.ok
            ? result.notModified
              ? Effect.fail(
                  AuthFailure.make({ code: 'InternalError', retryable: true }),
                )
              : Effect.succeed(result.model)
            : Effect.fail(result.error),
        ),
      ),
  )
}

const calendarReads = () => [CalendarWeekQuery, CalendarMonthQuery]

// ── Commands ──────────────────────────────────────────────────────────────

export class CreateCalendarTask extends Command.Service<CreateCalendarTask>()(
  'calendar/CreateCalendarTask',
  {
    args: {
      title: Schema.String,
      date: Schema.String,
      timeZone: Schema.String,
    },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly date: string
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const taskId = uuidV7(now)

          yield* sync.write((store, instant) =>
            createTaskInMirror(
              store,
              {
                title: draft.title,
                dueDate: draft.date,
                priority: 'medium',
                projectId: null,
                tagIds: [],
                timeZone: draft.timeZone,
              },
              taskId,
              instant,
            ),
          )

          return CalendarMessage.CompletedCreateCalendarTask({
            taskId,
            title: draft.title,
            date: draft.date,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              CalendarMessage.FailedCreateCalendarTask({
                message: error.message,
              }),
          }),
        )
    }),
  )
}

export class CompleteCalendarTask extends Command.Service<CompleteCalendarTask>()(
  'calendar/CompleteCalendarTask',
  {
    args: { taskId: Schema.String, title: Schema.String },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (task: { readonly taskId: string; readonly title: string }) =>
        sync
          .write((store, now) => completeTaskInMirror(store, task.taskId, now))
          .pipe(
            Effect.match({
              onSuccess: () =>
                CalendarMessage.CompletedCompleteCalendarTask({
                  taskId: task.taskId,
                  title: task.title,
                }),
              onFailure: error =>
                CalendarMessage.FailedCompleteCalendarTask({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class PrioritizeCalendarTask extends Command.Service<PrioritizeCalendarTask>()(
  'calendar/PrioritizeCalendarTask',
  {
    args: {
      taskId: Schema.String,
      title: Schema.String,
      priority: Schema.Literals(['high', 'medium', 'low']),
    },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (task: {
        readonly taskId: string
        readonly title: string
        readonly priority: 'high' | 'medium' | 'low'
      }) =>
        sync
          .write((store, now) =>
            updateTaskInMirror(
              store,
              task.taskId,
              { priority: task.priority },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                CalendarMessage.CompletedPrioritizeCalendarTask({
                  taskId: task.taskId,
                  title: task.title,
                  priority: task.priority,
                }),
              onFailure: error =>
                CalendarMessage.FailedPrioritizeCalendarTask({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class MoveCalendarTask extends Command.Service<MoveCalendarTask>()(
  'calendar/MoveCalendarTask',
  {
    args: {
      taskId: Schema.String,
      title: Schema.String,
      target: Schema.String,
      timeZone: Schema.String,
    },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (task: {
        readonly taskId: string
        readonly title: string
        readonly target: string
        readonly timeZone: string
      }) =>
        sync
          .write((store, now) =>
            moveTaskInMirror(
              store,
              task.taskId,
              task.target,
              task.timeZone,
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                CalendarMessage.CompletedMoveCalendarTask({
                  taskId: task.taskId,
                  title: task.title,
                  target: task.target,
                }),
              onFailure: error =>
                CalendarMessage.FailedMoveCalendarTask({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class CreateCalendarEvent extends Command.Service<CreateCalendarEvent>()(
  'calendar/CreateCalendarEvent',
  {
    args: { draft: CalendarEventDraft, timeZone: Schema.String },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (input: {
        readonly draft: CalendarEventDraft
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const eventId = uuidV7(now)

          yield* sync.write((store, instant) =>
            createEventInMirror(
              store,
              { ...input.draft, timeZone: input.timeZone },
              eventId,
              instant,
            ),
          )

          return CalendarMessage.CompletedCreateCalendarEvent({
            eventId,
            title: input.draft.title,
            date: input.draft.date,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              CalendarMessage.FailedCreateCalendarEvent({
                message: error.message,
              }),
          }),
        )
    }),
  )
}

export class SetCalendarEventVisibility extends Command.Service<SetCalendarEventVisibility>()(
  'calendar/SetCalendarEventVisibility',
  {
    args: {
      eventId: Schema.String,
      visibility: Schema.Literals(['private', 'shared']),
    },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (input: {
        readonly eventId: string
        readonly visibility: 'private' | 'shared'
      }) =>
        sync
          .write((store, now) =>
            setVisibilityInMirror(
              store,
              'event',
              input.eventId,
              input.visibility,
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                CalendarMessage.CompletedSetEventVisibility({
                  eventId: input.eventId,
                  visibility: input.visibility,
                }),
              onFailure: error =>
                CalendarMessage.FailedSetEventVisibility({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class SetCalendarOccasionVisibility extends Command.Service<SetCalendarOccasionVisibility>()(
  'calendar/SetCalendarOccasionVisibility',
  {
    args: {
      occasionId: Schema.String,
      visibility: Schema.Literals(['private', 'shared']),
    },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (input: {
        readonly occasionId: string
        readonly visibility: 'private' | 'shared'
      }) =>
        sync
          .write((store, now) =>
            setVisibilityInMirror(
              store,
              'occasion',
              input.occasionId,
              input.visibility,
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                CalendarMessage.CompletedSetOccasionVisibility({
                  occasionId: input.occasionId,
                  visibility: input.visibility,
                }),
              onFailure: error =>
                CalendarMessage.FailedSetOccasionVisibility({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

/**
 * One scoped edit or delete.
 *
 * A one-off, or a series while offline or with an unsent head write, commits a
 * single mirrored row and lets the outbox carry it. A connected series with a
 * clean head uses the service's gated occurrence RPC, which is the only path
 * that can split the series atomically; the returned rows are adopted so the
 * mirror matches the server at once.
 */
export class CommitCalendarEvent extends Command.Service<CommitCalendarEvent>()(
  'calendar/CommitCalendarEvent',
  {
    args: {
      occurrence: CalendarEventOccurrence,
      action: CalendarScopeAction,
      scope: CalendarEditScope,
      maybeDraft: Schema.Option(CalendarEventDraft),
    },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (input: {
        readonly occurrence: CalendarEventOccurrence
        readonly action: CalendarScopeAction
        readonly scope: CalendarEditScope
        readonly maybeDraft: Option.Option<CalendarEventDraft>
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const snapshot = yield* sync.snapshot

          const overrides = Option.match(input.maybeDraft, {
            onNone: () => ({}),
            onSome: draft => ({
              title: draft.title,
              timing: timingOfDraft({
                ...draft,
                timeZone: input.occurrence.timeZone,
              }),
            }),
          })

          const decision = yield* sync.write(async (store, instant) => {
            const record = await store.get('event', input.occurrence.id)

            if (record === undefined) {
              throw new Error(EVENT_MISSING_COPY)
            }

            const row = toEventRow(record)

            const event = eventFromMirror(row, {
              userId: Option.getOrElse(
                snapshot.maybeUserId,
                () => store.userId,
              ),
              householdId: row.householdId ?? '',
            })

            if (event === null) {
              throw new Error(EVENT_MISSING_COPY)
            }

            const hasPending = await store.hasPending('event', event.id)

            const useServer = eventScopeUsesServer({
              event,
              action: input.action,
              scope: input.scope,
              isOnline: snapshot.isOnline,
              hasPending,
            })

            if (!useServer) {
              const change =
                input.action === 'edit'
                  ? editEventWithinScope({
                      event,
                      instanceId: input.occurrence.instanceId,
                      overrides,
                      scope: input.scope,
                      exceptionId: uuidV7(now),
                      followingId: uuidV7(now),
                      now: instant,
                    })
                  : deleteEventWithinScope({
                      event,
                      instanceId: input.occurrence.instanceId,
                      scope: input.scope,
                      exceptionId: uuidV7(now),
                      followingId: uuidV7(now),
                      now: instant,
                    })

              await applyEventScopeInMirror(store, change, instant)

              return {
                useServer: false as const,
                seriesId: change.series.id,
                maybeFollowingId: Option.map(
                  Option.fromNullishOr(change.following),
                  following => following.id,
                ),
              }
            }

            return { useServer: true as const, event, ids: newScopedIds(now) }
          })

          const title = Option.match(input.maybeDraft, {
            onNone: () => input.occurrence.title,
            onSome: draft => draft.title,
          })

          if (!decision.useServer) {
            return CalendarMessage.CompletedCommitEventScope({
              action: input.action,
              scope: input.scope,
              seriesId: decision.seriesId,
              maybeFollowingId: decision.maybeFollowingId,
              title,
            })
          }

          const { event, ids } = decision

          const base = {
            id: EventId.make(event.id),
            instanceId: LocalDate.make(input.occurrence.instanceId),
            clientMutationId: ids.clientMutationId,
            scope: input.scope,
            exceptionId: EventExceptionId.make(ids.exceptionId),
          }

          const change = yield* withRpcClient(client => {
            if (input.action !== 'edit') {
              return client.DeleteEventOccurrence(base)
            }

            const scoped =
              input.scope === 'thisAndFollowing'
                ? {
                    ...base,
                    followingId: EventId.make(ids.followingId),
                    followingMutationId: ids.followingMutationId,
                  }
                : base

            return client.EditEventOccurrence({ ...scoped, overrides })
          })

          const hasCompleteSeries = change.series.id !== ''

          const hasCompleteFollowing =
            change.following === null || change.following.id !== ''

          if (hasCompleteSeries && hasCompleteFollowing) {
            yield* sync.write(store =>
              applyEventChangeFromServer(store, change),
            )
          }

          const seriesId = hasCompleteSeries ? change.series.id : event.id

          const maybeFollowingId =
            change.following !== null && change.following.id !== ''
              ? Option.some(change.following.id)
              : input.action === 'edit' && input.scope === 'thisAndFollowing'
                ? Option.some(ids.followingId)
                : Option.none()

          return CalendarMessage.CompletedCommitEventScope({
            action: input.action,
            scope: input.scope,
            seriesId,
            maybeFollowingId,
            title,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              CalendarMessage.FailedCommitEventScope({
                message:
                  error instanceof Error
                    ? error.message
                    : 'ذخیرهٔ رویداد در حافظهٔ محلی ناموفق بود',
              }),
          }),
        )
    }),
  )
}

export class SaveCalendarOccasion extends Command.Service<SaveCalendarOccasion>()(
  'calendar/SaveCalendarOccasion',
  {
    args: {
      maybeEditingId: Schema.Option(Schema.String),
      title: Schema.String,
      originDate: Schema.String,
      yearly: Schema.Boolean,
      maybeAdvanceDays: Schema.Option(Schema.Int),
      timeZone: Schema.String,
    },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (input: {
        readonly maybeEditingId: Option.Option<string>
        readonly title: string
        readonly originDate: string
        readonly yearly: boolean
        readonly maybeAdvanceDays: Option.Option<number>
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const instant = new Date(now).toISOString()
          const advanceDays = Option.getOrNull(input.maybeAdvanceDays)

          const occasionId = yield* sync.write(store =>
            Option.match(input.maybeEditingId, {
              onNone: () =>
                createOccasionInMirror(
                  store,
                  {
                    title: input.title,
                    originDate: input.originDate,
                    timeZone: input.timeZone,
                    yearly: input.yearly,
                    advanceReminderDays: advanceDays,
                  },
                  uuidV7(now),
                  instant,
                ),
              onSome: async occasionId => {
                await updateOccasionInMirror(
                  store,
                  occasionId,
                  {
                    title: input.title,
                    originDate: input.originDate,
                    yearly: input.yearly,
                    advanceReminderDays: advanceDays,
                  },
                  instant,
                )

                return occasionId
              },
            }),
          )

          return CalendarMessage.CompletedSaveOccasion({
            occasionId,
            title: input.title,
            isEdit: Option.isSome(input.maybeEditingId),
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              CalendarMessage.FailedSaveOccasion({ message: error.message }),
          }),
        )
    }),
  )
}

export class DeleteCalendarOccasion extends Command.Service<DeleteCalendarOccasion>()(
  'calendar/DeleteCalendarOccasion',
  {
    args: { occasionId: Schema.String, title: Schema.String },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (occasion: {
        readonly occasionId: string
        readonly title: string
      }) =>
        sync
          .write((store, now) =>
            deleteOccasionInMirror(store, occasion.occasionId, now),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                CalendarMessage.CompletedDeleteOccasion({
                  occasionId: occasion.occasionId,
                  title: occasion.title,
                }),
              onFailure: error =>
                CalendarMessage.FailedDeleteOccasion({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class PrepareCalendarOccasion extends Command.Service<PrepareCalendarOccasion>()(
  'calendar/PrepareCalendarOccasion',
  {
    args: { occasion: OccasionRowSchema, today: Schema.String },
    success: CalendarMessage,
    invalidates: calendarReads,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (input: {
        readonly occasion: OccasionRow
        readonly today: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const instant = new Date(now).toISOString()

          const result = yield* sync.write(store =>
            prepareOccasionTaskInMirror(
              store,
              input.occasion,
              input.today,
              uuidV7(now),
              instant,
            ),
          )

          return CalendarMessage.CompletedPrepareOccasion({
            title: input.occasion.title,
            created: result.created,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => {
              const nested = 'message' in error ? error.message : ''

              return CalendarMessage.FailedPrepareOccasion({
                noUpcomingOccurrence:
                  nested === 'this occasion has no upcoming occurrence',
                message: nested,
              })
            },
          }),
        )
    }),
  )
}

// ── Pure helpers ──────────────────────────────────────────────────────────

const VIEW_ITEMS: ReadonlyArray<{
  readonly value: CalendarViewName
  readonly label: string
}> = [
  { value: 'week', label: 'هفته' },
  { value: 'month', label: 'ماه' },
]

const PRIORITY_OPTIONS = [
  { value: 'high', label: PRIORITY_LABELS.high },
  { value: 'medium', label: PRIORITY_LABELS.medium },
  { value: 'low', label: PRIORITY_LABELS.low },
]

const priorityOf = (value: string): 'high' | 'medium' | 'low' =>
  value === 'high' || value === 'low' ? value : 'medium'

const anchorOf = (model: CalendarModel, display: DisplayFields): string =>
  model.anchor === ''
    ? todayIn(display.timeZone, new Date(model.now))
    : model.anchor

const defaultQuickEvent = (date: string): CalendarQuickEventDraft => ({
  date,
  title: '',
  allDay: true,
  startTime: '09:00',
  endTime: '10:00',
  open: false,
})

const quickEventOf = (
  model: CalendarModel,
  date: string,
): CalendarQuickEventDraft =>
  Option.getOrElse(
    Array.findFirst(model.quickEvents, draft => draft.date === date),
    () => defaultQuickEvent(date),
  )

const setQuickEvent = (
  drafts: ReadonlyArray<CalendarQuickEventDraft>,
  next: CalendarQuickEventDraft,
): ReadonlyArray<CalendarQuickEventDraft> => [
  ...Array.filter(drafts, draft => draft.date !== next.date),
  next,
]

const quickEventField = (
  model: CalendarModel,
  date: string,
  update: (draft: CalendarQuickEventDraft) => CalendarQuickEventDraft,
): ReadonlyArray<CalendarQuickEventDraft> =>
  setQuickEvent(model.quickEvents, update(quickEventOf(model, date)))

const setTaskDraft = (
  drafts: ReadonlyArray<CalendarTaskDraft>,
  date: string,
  value: string,
): ReadonlyArray<CalendarTaskDraft> => [
  ...Array.filter(drafts, draft => draft.date !== date),
  { date, value },
]

const taskDraftOf = (model: CalendarModel, date: string): string =>
  Option.getOrElse(
    Array.findFirst(model.taskDrafts, draft => draft.date === date),
    () => ({ date, value: '' }),
  ).value

const withoutTaskDraft = (
  drafts: ReadonlyArray<CalendarTaskDraft>,
  date: string,
): ReadonlyArray<CalendarTaskDraft> =>
  Array.filter(drafts, draft => draft.date !== date)

const parsedAdvance = (value: string): Option.Option<number> => {
  if (value === '') {
    return Option.none()
  }

  const parsed = Number(value)

  return Number.isFinite(parsed)
    ? Option.some(Math.trunc(parsed))
    : Option.none()
}

const seriesRowOf = (
  snapshot: SyncSnapshot,
  occurrence: CalendarEventOccurrence,
) => Array.findFirst(snapshot.mirror.events, row => row.id === occurrence.id)

const editorError = (model: CalendarModel, message: string): CalendarModel => ({
  ...model,
  maybeEditorError: Option.some(message),
  isEventBusy: false,
})

const withDraftPatch = (
  model: CalendarModel,
  patch: Partial<CalendarEventDraft>,
): CalendarModel =>
  Option.match(model.maybeEditingEvent, {
    onNone: () => model,
    onSome: editor => ({
      ...model,
      maybeEditingEvent: Option.some({
        ...editor,
        draft: { ...editor.draft, ...patch },
      }),
    }),
  })

const setEventEditorField = (
  model: CalendarModel,
  field: 'date' | 'startTime' | 'endTime',
  value: string,
): CalendarModel => withDraftPatch(model, { [field]: value })

const pickerValueOf = (model: CalendarModel): string => {
  const target = model.picker.target

  if (target.startsWith('quick:')) {
    const [, date, field] = target.split(':')

    if (date === undefined || field === undefined) {
      return ''
    }

    const draft = quickEventOf(model, date)

    return field === 'startTime' ? draft.startTime : draft.endTime
  }

  if (target === 'event:date') {
    return Option.match(model.maybeEditingEvent, {
      onNone: () => '',
      onSome: editor => editor.draft.date,
    })
  }

  if (target === 'event:startTime') {
    return Option.match(model.maybeEditingEvent, {
      onNone: () => '',
      onSome: editor => editor.draft.startTime,
    })
  }

  if (target === 'event:endTime') {
    return Option.match(model.maybeEditingEvent, {
      onNone: () => '',
      onSome: editor => editor.draft.endTime,
    })
  }

  if (target === 'occasion:originDate') {
    return model.occasionOriginDate
  }

  return ''
}

const applyPickerValue = (
  model: CalendarModel,
  target: string,
  value: string,
): CalendarModel => {
  if (target.startsWith('quick:')) {
    const [, date, field] = target.split(':')

    if (date === undefined || field === undefined) {
      return model
    }

    return {
      ...model,
      quickEvents: quickEventField(model, date, draft =>
        field === 'startTime'
          ? { ...draft, startTime: value }
          : { ...draft, endTime: value },
      ),
    }
  }

  if (target === 'event:date') {
    return setEventEditorField(model, 'date', value)
  }

  if (target === 'event:startTime') {
    return setEventEditorField(model, 'startTime', value)
  }

  if (target === 'event:endTime') {
    return setEventEditorField(model, 'endTime', value)
  }

  if (target === 'occasion:originDate') {
    return { ...model, occasionOriginDate: value }
  }

  return model
}

const closedPicker = (model: CalendarModel): PickerTarget => ({
  ...model.picker,
  open: false,
})

const pickerTitle = (mode: PickerMode): string => {
  if (mode === 'date') {
    return 'انتخاب تاریخ'
  }

  if (mode === 'time') {
    return 'انتخاب ساعت'
  }

  return 'انتخاب تاریخ و ساعت'
}

const fetchStateOf = <A>(
  isOnline: boolean,
  result: AsyncResult.AsyncResult<A, AuthFailure>,
): CalendarFetchState => {
  if (!isOnline) {
    return CalendarFetchState.Offline()
  }

  return AsyncResult.match(result, {
    onInitial: () => CalendarFetchState.Idle(),
    onFailure: () =>
      Option.match(AsyncResult.error(result), {
        onNone: () => CalendarFetchState.Error(),
        onSome: failure =>
          failure.code === 'Network'
            ? CalendarFetchState.Offline()
            : CalendarFetchState.Error(),
      }),
    onSuccess: () => CalendarFetchState.Ready(),
  })
}

const scopeAnnouncement = (
  action: CalendarScopeAction,
  scope: CalendarEditScope,
  title: string,
): string => {
  const following = scope === 'thisAndFollowing'

  if (action === 'edit') {
    return following
      ? `این رویداد و رویدادهای بعدی ویرایش شد: ${title}`
      : `رویداد ویرایش شد: ${title}`
  }

  return following
    ? `این رویداد و رویدادهای بعدی حذف شد: ${title}`
    : `رویداد حذف شد: ${title}`
}

const editingOccasion = (
  snapshot: SyncSnapshot,
  model: CalendarModel,
): Option.Option<OccasionRow> =>
  Option.flatMap(model.occasionEditingId, occasionId =>
    Array.findFirst(
      snapshot.mirror.occasions,
      occasion => occasion.id === occasionId,
    ),
  )

const confirmBody = (target: ConfirmTarget): string =>
  target.kind === 'occasion'
    ? `مناسبت «${target.title}» حذف شود؟`
    : `رویداد «${target.occurrence.title}» حذف شود؟`

// ── View recipes ──────────────────────────────────────────────────────────

const HOUR_HEIGHT = 40
const MIN_BLOCK_MINUTES = 28

const TASK_ROW_CLASS =
  'grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-1 py-0.5 xl:items-start xl:gap-1.5'

const TASK_TITLE_CLASS =
  'text-[0.94rem] leading-7 font-medium wrap-anywhere group-data-[priority=high]:text-warning xl:py-2 xl:text-sm xl:leading-6'

const TASK_BADGE_CLASS =
  'justify-self-start rounded-full border border-primary/25 bg-primary/10 px-1.5 text-[0.68rem] leading-5 text-primary'

const TASK_CHECK_CLASS =
  'grid size-11 shrink-0 place-items-center rounded-xl text-base-content/50 transition-colors hover:bg-primary/5 hover:text-primary disabled:opacity-45 xl:h-10 xl:w-6'

const NAV_BUTTON_CLASS = 'btn btn-sm btn-outline min-h-10 rounded-full px-3.5'

const EVENT_CHIP_CLASS =
  'flex w-full min-w-0 items-center gap-1 rounded-lg bg-primary/10 px-1.5 py-1 text-start text-[0.66rem] leading-6 text-primary data-[allday=true]:bg-secondary/12 data-[allday=true]:text-secondary'

const EVENT_CHIP_MONTH_CLASS =
  'flex w-full min-w-0 items-center justify-start gap-1 rounded-md bg-primary/10 px-1 py-0.5 text-start text-[0.58rem] leading-5 text-primary data-[allday=true]:bg-secondary/15 data-[allday=true]:text-secondary'

const EVENT_CHIP_MORE_CLASS =
  'flex w-full items-center justify-center rounded-lg px-1.5 py-0.5 text-[0.66rem] leading-6 text-base-content/70'

const OCCASION_CHIP_CLASS =
  'min-w-0 truncate rounded-full bg-error/12 px-1.5 text-[0.55rem] leading-5 text-error'

const OCCASION_CHIP_WEEK_CLASS =
  'w-full truncate rounded-full bg-error/12 px-1.5 py-0.5 text-[0.64rem] leading-5 text-error'

const OCCASION_CHIP_MORE_CLASS =
  'min-w-0 rounded-full px-1.5 text-center text-[0.55rem] leading-5 text-base-content/70'

const META_CLASS = 'm-0 text-[0.78rem] leading-6 text-base-content/70'
const FIELD_CLASS = 'grid min-w-0 gap-1.5'
const FIELD_LABEL_CLASS = 'text-sm font-medium text-base-content/70'

const DIALOG_TITLE_CLASS = 'm-0 text-lg font-bold outline-none'
const DIALOG_HINT_CLASS = 'm-0 text-sm leading-7 text-base-content/70'

const DIALOG_ACTIONS_CLASS =
  'flex flex-wrap items-center justify-end gap-2 border-t border-base-300 pt-3'

const SCOPE_HINT_CLASS = 'text-[0.7rem] leading-6 text-base-content/70'

const SCOPE_OPTION_CLASS =
  'grid cursor-pointer grid-cols-1 items-start gap-2 rounded-xl border border-base-300 bg-base-100 p-3 text-start transition-colors aria-checked:border-primary aria-checked:bg-primary/8'

// ── View: shared pieces ───────────────────────────────────────────────────

const SEGMENTED_OPTION_CLASS = 'segmented-option'

const viewOf = (value: string): CalendarViewName =>
  value === 'month' ? 'month' : 'week'

const viewTabs = (h: Html.H<CalendarMessage>, model: CalendarModel) =>
  RadioGroup(h, {
    key: 'calendar-view',
    props: {
      value: model.view,
      items: VIEW_ITEMS.map(item => ({ value: item.value })),
    },
    onEmit: {
      Picked: ({ value }) =>
        CalendarMessage.SelectedCalendarView({ view: viewOf(value) }),
    },
    view: group =>
      group
        .root(
          h.div
            .class('segmented grid max-w-full grid-cols-2 sm:w-40')
            .attr('aria-label', 'نمای تقویم'),
        )
        .children(
          VIEW_ITEMS.map(item =>
            group
              .radio({
                element: h.button.class(`${SEGMENTED_OPTION_CLASS} w-full`),
                value: item.value,
              })
              .children(item.label),
          ),
        ),
  })

const sourceHint = (
  h: Html.H<CalendarMessage>,
  isOnline: boolean,
  fetchState: CalendarFetchState,
) =>
  h.p
    .attr('role', 'status')
    .class('m-0 min-h-6 text-xs leading-6 text-warning')
    .children(
      showsSourceHint(isOnline, fetchState)
        ? sourceText(isOnline, fetchState)
        : '',
    )

const calendarNav = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  view: CalendarView,
  anchor: string,
  digits: Digits,
) =>
  h.div
    .class('flex min-w-0 flex-wrap items-center justify-between gap-2')
    .children(
      h.div
        .class(
          'flex min-w-0 flex-1 basis-36 items-center sm:w-68 sm:flex-none sm:gap-2',
        )
        .children(
          actionButton(h, {
            variant: 'ghost',
            square: true,
            ariaLabel: model.view === 'week' ? 'هفتهٔ قبل' : 'ماه قبل',
            onClick:
              model.view === 'week'
                ? CalendarMessage.PressedPreviousWeek()
                : CalendarMessage.PressedPreviousMonth(),
          }).children(chevronRightIcon(h, 'size-5')),
          h.strong
            .attr('aria-live', 'polite')
            .class(
              'grid min-h-12 min-w-0 flex-1 place-content-center text-center text-sm leading-6 font-bold wrap-anywhere tabular-nums sm:text-base',
            )
            .children(
              model.view === 'week'
                ? weekTitle(view.week.start, view.week.end, digits)
                : monthTitle(anchor, digits),
            ),
          actionButton(h, {
            variant: 'ghost',
            square: true,
            ariaLabel: model.view === 'week' ? 'هفتهٔ بعد' : 'ماه بعد',
            onClick:
              model.view === 'week'
                ? CalendarMessage.PressedNextWeek()
                : CalendarMessage.PressedNextMonth(),
          }).children(chevronLeftIcon(h, 'size-5')),
        ),
      h.div
        .class(
          'ms-auto flex min-w-0 flex-wrap items-center justify-end gap-1 sm:gap-2',
        )
        .children(
          actionButton(h, {
            size: 'sm',
            variant: 'soft',
            class: 'min-h-10',
            onClick:
              model.view === 'week'
                ? CalendarMessage.PressedTodayWeek()
                : CalendarMessage.PressedTodayMonth(),
          }).children(calendarIcon(h, 'hidden size-4 sm:block'), 'امروز'),
          model.view === 'week'
            ? actionButton(h, {
                size: 'sm',
                variant: 'outline',
                onClick: CalendarMessage.ClickedTogglePlanning(),
                class: 'min-h-10',
                ariaLabel: model.planningOpen
                  ? 'بستن برنامه‌ریزی هفته'
                  : 'بازکردن برنامه‌ریزی هفته',
              })
                .attr('aria-expanded', model.planningOpen ? 'true' : 'false')
                .children(
                  h.span.class('hidden sm:inline').children('برنامه‌ریزی هفته'),
                  h.span.class('sm:hidden').children('برنامه‌ریزی'),
                  chevronDownIcon(
                    h,
                    model.planningOpen
                      ? 'hidden size-4 rotate-180 sm:block'
                      : 'hidden size-4 sm:block',
                  ),
                )
            : undefined,
        ),
    )

const headerView = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
  fetchState: CalendarFetchState,
  view: CalendarView,
  anchor: string,
  digits: Digits,
) =>
  h.div.class('grid grid-cols-1 gap-3').children(
    PageHeader(h, {
      title: 'تقویم',
      subtitle:
        model.view === 'week'
          ? `${localizeDigits(view.week.totals.tasks, digits)} کار · ${localizeDigits(view.week.totals.events, digits)} رویداد · ${localizeDigits(view.week.totals.occasions, digits)} مناسبت`
          : `${localizeDigits(
              view.month.days.reduce((sum, day) => sum + day.events, 0),
              digits,
            )} رویداد در این ماه`,
      actions: viewTabs(h, model),
    }),
    sourceHint(h, snapshot.isOnline, fetchState),
    h.div
      .class('panel grid min-w-0 gap-3 p-2 sm:px-3')
      .children(calendarNav(h, model, view, anchor, digits)),
  )

const pickerField = (
  h: Html.H<CalendarMessage>,
  config: Readonly<{
    id: string
    label: string
    target: string
    mode: PickerMode
    value: string
    disabled?: boolean
    digits?: Digits
  }>,
) => {
  const display = pickerDisplayValue(config.mode, config.value)

  const trigger = {
    id: config.id,
    mode: config.mode,
    label: config.label,
    disabled: config.disabled === true,
    onClick: CalendarMessage.OpenedPicker({
      target: config.target,
      mode: config.mode,
    }),
  }

  return pickerTrigger(
    h,
    display === undefined
      ? trigger
      : { ...trigger, value: localizeDigits(display, config.digits) },
  )
}

// ── View: tasks ───────────────────────────────────────────────────────────

const taskRow = (
  h: Html.H<CalendarMessage>,
  item: CalendarView['week']['days'][number]['tasks'][number],
  model: CalendarModel,
  isStoreReady: boolean,
) => {
  const busy = Option.contains(model.maybeBusyKey, `done:${item.id}`)

  const body = h.div
    .class('grid min-w-0 gap-px')
    .children(
      h.span.class(TASK_TITLE_CLASS).children(item.title),
      item.projected
        ? h.span.class(TASK_BADGE_CLASS).children('تکرارشونده — فقط نمایش')
        : undefined,
      item.priority === 'high' && !item.projected
        ? h.span.class(TASK_BADGE_CLASS).children('اولویت بالا')
        : undefined,
    )

  if (item.projected) {
    return h.li
      .key(item.key)
      .attr('data-priority', item.priority)
      .attr('data-projected', 'true')
      .class(`${TASK_ROW_CLASS} group`)
      .children(
        h.span
          .attr('aria-hidden', 'true')
          .class(TASK_CHECK_CLASS)
          .children(repeatIcon(h, 'size-4 text-secondary')),
        body,
      )
  }

  return Checkbox(h, {
    key: `calendar-check-${item.id}`,
    props: { checked: false, disabled: !isStoreReady || busy },
    onEmit: {
      Toggled: () =>
        CalendarMessage.ClickedCompleteCalendarTask({
          taskId: item.id,
          title: item.title,
          projected: item.projected,
        }),
    },
    view: checkbox =>
      h.li
        .key(item.key)
        .attr('data-priority', item.priority)
        .class(`${TASK_ROW_CLASS} group`)
        .children(
          checkbox
            .root(
              h.button
                .attr('aria-label', `انجام ${item.title}`)
                .class(TASK_CHECK_CLASS),
            )
            .children(
              checkbox.indicator(
                h.span.class(
                  'size-[21px] rounded-full border-[1.5px] border-current data-checked:bg-primary',
                ),
              ),
            ),
          body,
        ),
  })
}

const taskQuickAdd = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  date: string,
  label: string,
  isStoreReady: boolean,
) => {
  const value = taskDraftOf(model, date)
  const busy = Option.contains(model.maybeBusyKey, `add:${date}`)

  return Form(h, {
    key: `calendar-task-form-${date}`,
    onEmit: {
      Submitted: () => CalendarMessage.SubmittedTaskQuickAdd({ date }),
    },
    view: form =>
      form.root(h.form.class('flex min-w-0 items-end gap-1.5')).children(
        textField(h, {
          key: `calendar-task-${date}`,
          id: `calendar-task-${date}`,
          label: `کار تازه برای ${label}`,
          value,
          placeholder: 'کار تازه…',
          disabled: !isStoreReady,
          class: 'min-w-0 flex-1 [&>label]:sr-only',
          onUpdate: next =>
            CalendarMessage.UpdatedTaskDraft({ date, value: next }),
        }),
        actionButton(h, {
          type: 'submit',
          size: 'sm',
          disabled: !isStoreReady || busy || value.trim() === '',
          ariaLabel: `افزودن کار برای ${label}`,
        }).children(plusIcon(h, 'size-4')),
      ),
  })
}

// ── View: events ──────────────────────────────────────────────────────────

const isAllDay = (occurrence: CalendarEventOccurrence): boolean =>
  Predicate.isTagged(occurrence.timing, 'allDay')

const eventChip = (
  h: Html.H<CalendarMessage>,
  occurrence: CalendarEventOccurrence,
  digits: Digits,
  timeZone: string,
) => {
  const time = occurrenceTimeLabel(occurrence, timeZone, digits)

  return Button(h, {
    onPress: CalendarMessage.OpenedEventEditor({ occurrence }),
  })
    .attr('data-calendar-event-chip', 'true')
    .attr('data-allday', isAllDay(occurrence) ? 'true' : undefined)
    .attr('title', `${time === null ? 'تمام روز' : time} — ${occurrence.title}`)
    .class(EVENT_CHIP_CLASS)
    .children(
      time === null
        ? undefined
        : h.span.class('flex-none tabular-nums opacity-85').children(time),
      h.span.class('min-w-0 truncate').children(occurrence.title),
    )
}

const eventRow = (
  h: Html.H<CalendarMessage>,
  occurrence: CalendarEventOccurrence,
  digits: Digits,
  timeZone: string,
) => {
  const time = occurrenceTimeLabel(occurrence, timeZone, digits)

  return h.li
    .attr('data-allday', isAllDay(occurrence) ? 'true' : undefined)
    .class('min-w-0')
    .children(
      Button(h, {
        onPress: CalendarMessage.OpenedEventEditor({ occurrence }),
      })
        .attr('aria-label', `بازکردن ${occurrence.title}`)
        .class(
          'flex w-full min-w-0 items-center gap-1.5 rounded-xl border border-transparent px-1.5 py-1 text-start transition-colors hover:border-base-300 hover:bg-base-200',
        )
        .children(
          h.span
            .class('flex-none text-[0.68rem] tabular-nums text-base-content/70')
            .children(time ?? 'تمام روز'),
          h.span
            .class('min-w-0 text-[0.82rem] leading-6 break-words')
            .children(occurrence.title),
          occurrence.projected
            ? h.span.class(TASK_BADGE_CLASS).children('از مجموعه')
            : undefined,
        ),
    )
}

const hourLabel = (hour: number, digits: Digits): string =>
  localizeDigits(`${String(hour).padStart(2, '0')}`, digits)

const timedStarts = (
  occurrences: ReadonlyArray<CalendarEventOccurrence>,
  timeZone: string,
): ReadonlyArray<number> =>
  Array.flatMap(occurrences, occurrence => {
    const start = occurrenceStartMinutes(occurrence, timeZone)

    return start === null ? [] : [start]
  })

const timedEnds = (
  occurrences: ReadonlyArray<CalendarEventOccurrence>,
  timeZone: string,
): ReadonlyArray<number> =>
  Array.flatMap(occurrences, occurrence => {
    const start = occurrenceStartMinutes(occurrence, timeZone)

    return start === null ? [] : [start + occurrenceDurationMinutes(occurrence)]
  })

const windowStart = (
  occurrences: ReadonlyArray<CalendarEventOccurrence>,
  timeZone: string,
): number => {
  const starts = timedStarts(occurrences, timeZone)

  return Array.isReadonlyArrayEmpty(starts)
    ? 8
    : Math.max(0, Math.floor(Math.min(...starts) / 60) - 1)
}

const windowEnd = (
  occurrences: ReadonlyArray<CalendarEventOccurrence>,
  timeZone: string,
): number => {
  const ends = timedEnds(occurrences, timeZone)
  const start = windowStart(occurrences, timeZone)

  return Array.isReadonlyArrayEmpty(ends)
    ? Math.min(24, start + 3)
    : Math.min(24, Math.max(start + 2, Math.ceil(Math.max(...ends) / 60) + 1))
}

const timeGrid = (
  h: Html.H<CalendarMessage>,
  occurrences: ReadonlyArray<CalendarEventOccurrence>,
  digits: Digits,
  timeZone: string,
) => {
  const base = windowStart(occurrences, timeZone)

  const hours = Array.makeBy(
    windowEnd(occurrences, timeZone) - base,
    index => base + index,
  )

  const positioned = [
    ...Array.flatMap(occurrences, occurrence => {
      const start = occurrenceStartMinutes(occurrence, timeZone)

      return start === null
        ? []
        : [
            {
              occurrence,
              start,
              top: (start - base * 60) * (HOUR_HEIGHT / 60),
              height:
                Math.max(
                  MIN_BLOCK_MINUTES,
                  occurrenceDurationMinutes(occurrence),
                ) *
                (HOUR_HEIGHT / 60),
              time: occurrenceTimeLabel(occurrence, timeZone, digits) ?? '',
            },
          ]
    }),
  ].sort((left, right) => left.start - right.start)

  return h.div
    .class('relative my-0.5 border-s border-base-300 ps-[34px]')
    .attr('data-calendar-time-grid', 'true')
    .attr('role', 'group')
    .attr('aria-label', 'رویدادهای زمانی')
    .attr('style', `height:${hours.length * HOUR_HEIGHT}px`)
    .children(
      hours.map(hour =>
        h.div
          .key(String(hour))
          .class('h-10 border-t border-base-content/8 first:border-t-0')
          .attr('aria-hidden', 'true')
          .attr('data-hour', String(hour))
          .children(
            h.span
              .class(
                'absolute start-0 translate-y-[-0.6em] text-[0.58rem] tabular-nums text-base-content/70',
              )
              .children(hourLabel(hour, digits)),
          ),
      ),
      positioned.map(entry =>
        Button(h, {
          onPress: CalendarMessage.OpenedEventEditor({
            occurrence: entry.occurrence,
          }),
        })
          .attr('data-event-key', entry.occurrence.key)
          .attr('data-calendar-time-event', 'true')
          .attr('aria-label', `${entry.time} ${entry.occurrence.title}`)
          .attr('style', `top:${entry.top}px;height:${entry.height}px`)
          .class(
            'absolute start-[34px] end-0.5 grid content-start gap-0 overflow-hidden rounded-lg border border-secondary/35 bg-secondary/12 px-1.5 py-px text-start text-secondary',
          )
          .children(
            h.span.class('text-[0.62rem] tabular-nums').children(entry.time),
            h.span
              .class('truncate text-[0.72rem] leading-6')
              .children(entry.occurrence.title),
          ),
      ),
    )
}

const eventLanes = (
  h: Html.H<CalendarMessage>,
  day: CalendarView['week']['days'][number],
  digits: Digits,
  timeZone: string,
) => {
  const allDay = Array.filter(day.events, isAllDay)
  const timed = Array.filter(day.events, occurrence => !isAllDay(occurrence))

  return [
    allDay.length > 0 || day.occasions.length > 0
      ? h.div
          .class('grid gap-1')
          .attr(
            'aria-label',
            `تمام‌روزها و مناسبت‌های ${dayLabel(day.date, digits)}`,
          )
          .children(
            allDay.map(occurrence =>
              eventChip(h, occurrence, digits, timeZone),
            ),
            day.occasions.map(occasion =>
              h.span
                .key(occasion.id)
                .attr('data-occasion', occasion.id)
                .attr(
                  'aria-label',
                  `مناسبت ${occasion.title} — ${formatOccasionDate(occasion, digits)}`,
                )
                .class(OCCASION_CHIP_WEEK_CLASS)
                .children(occasion.title),
            ),
          )
      : undefined,
    timed.length > 0 ? timeGrid(h, timed, digits, timeZone) : undefined,
  ]
}

const eventQuickAddForm = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  date: string,
  label: string,
  isStoreReady: boolean,
) => {
  const draft = quickEventOf(model, date)

  return Form(h, {
    key: `quick-event-form-${date}`,
    onEmit: {
      Submitted: () => CalendarMessage.SubmittedEventQuickAdd({ date }),
    },
    view: form =>
      form
        .root(
          h.form.class(
            'grid min-w-0 gap-3 rounded-xl border border-base-300 bg-base-200/50 p-3 xl:p-2',
          ),
        )
        .children(
          textField(h, {
            key: `quick-event-title-${date}`,
            id: `quick-event-title-${date}`,
            label: `عنوان رویداد برای ${label}`,
            value: draft.title,
            placeholder: 'رویداد تازه…',
            disabled: !isStoreReady,
            onUpdate: value =>
              CalendarMessage.UpdatedQuickEventTitle({ date, value }),
          }),
          Checkbox(h, {
            key: `quick-event-all-day-${date}`,
            props: { checked: draft.allDay },
            onEmit: {
              Toggled: ({ checked }) =>
                CalendarMessage.ToggledQuickEventAllDay({
                  date,
                  allDay: checked,
                }),
            },
            view: checkbox =>
              h.label
                .class(
                  'inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm leading-6 text-base-content',
                )
                .children(
                  checkbox
                    .root(h.button.class('form-check'))
                    .children(checkbox.indicator(h.span)),
                  'تمام روز',
                ),
          }),
          draft.allDay
            ? h.p
                .class('m-0 text-[0.68rem] leading-6 text-base-content/70')
                .children('بدون ساعت')
            : h.div
                .class('grid min-w-0 grid-cols-2 gap-2 xl:grid-cols-1')
                .children(
                  pickerField(h, {
                    id: `quick-event-start-${date}`,
                    label: 'از',
                    target: `quick:${date}:startTime`,
                    mode: 'time',
                    value: draft.startTime,
                  }),
                  pickerField(h, {
                    id: `quick-event-end-${date}`,
                    label: 'تا',
                    target: `quick:${date}:endTime`,
                    mode: 'time',
                    value: draft.endTime,
                  }),
                ),
          actionButton(h, {
            type: 'submit',
            disabled:
              !isStoreReady || model.isEventBusy || draft.title.trim() === '',
            class: 'w-full',
          }).children(model.isEventBusy ? 'در حال ذخیره…' : 'افزودن رویداد'),
        ),
  })
}

const eventQuickAdd = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  date: string,
  label: string,
  isStoreReady: boolean,
) => {
  const draft = quickEventOf(model, date)

  return Collapsible(h, {
    key: `calendar-event-add-${date}`,
    props: { open: draft.open },
    onEmit: {
      Toggled: ({ open }) =>
        CalendarMessage.ToggledEventQuickAdd({ date, isOpen: open }),
      Settled: () => undefined,
    },
    view: collapsible =>
      collapsible
        .root(
          h.div.class('group min-w-0').attr('data-calendar-event-add', 'true'),
        )
        .children(
          collapsible
            .trigger(
              h.button
                .attr('aria-label', `رویداد تازه برای ${label}`)
                .class(
                  'inline-flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-lg px-1 text-sm leading-6 font-semibold text-secondary transition-colors hover:bg-secondary/5',
                ),
            )
            .children(plusIcon(h, 'size-4'), 'رویداد'),
          collapsible
            .panel(h.div.class('mt-1'))
            ?.children(eventQuickAddForm(h, model, date, label, isStoreReady)),
        ),
  })
}

// ── View: week ────────────────────────────────────────────────────────────

const weekDayCard = (
  h: Html.H<CalendarMessage>,
  day: CalendarView['week']['days'][number],
  model: CalendarModel,
  snapshot: SyncSnapshot,
  view: CalendarView,
  digits: Digits,
  target: {
    readonly event?: string | undefined
    readonly occasion?: string | undefined
  },
) => {
  const label = dayLabel(day.date, digits)
  const focused = day.date === (model.anchor || view.today)

  const linkedEvent = focused
    ? day.events.find(item => item.id === target.event)
    : undefined

  const linkedOccasion = focused
    ? day.occasions.find(item => item.id === target.occasion)
    : undefined

  const isToday = day.date === view.today
  const tasksLabel = `کارهای ${label}`
  const isStoreReady = snapshot.status === 'ready'

  return h.section
    .key(day.date)
    .attr('id', `week-${day.date}`)
    .attr('data-calendar-week-day', 'true')
    .attr('data-today', isToday ? 'true' : undefined)
    .attr('aria-current', isToday ? 'date' : undefined)
    .attr('aria-label', label)
    .class(
      (focused ? 'grid ' : 'hidden xl:grid ') +
        'group panel min-w-0 scroll-mt-36 grid-cols-1 content-start gap-3 p-3 sm:p-4 xl:min-h-64 xl:scroll-mt-4 xl:gap-2 xl:rounded-none xl:border-0 xl:p-2.5 xl:shadow-none xl:data-[today=true]:shadow-[inset_0_3px_0_var(--color-primary)]',
    )
    .children(
      h.header
        .class(
          'flex flex-wrap items-center justify-between gap-1.5 border-b border-base-300/75 pb-2 xl:flex-col xl:justify-center xl:gap-1 xl:py-2',
        )
        .children(
          h.span
            .class(
              'text-base leading-7 font-bold group-data-[today=true]:text-primary xl:text-sm',
            )
            .children(weekdayOf(day.date)),
          h.span.children(
            h.span
              .class(
                'inline-grid min-h-8 min-w-8 place-items-center rounded-full text-base leading-5 font-bold tabular-nums group-data-[today=true]:bg-primary group-data-[today=true]:text-primary-content',
              )
              .children(jalaliDayNumber(day.date, digits)),
            ' ',
            h.span
              .class('text-sm text-base-content/75 xl:sr-only')
              .children(monthNameOf(day.date)),
          ),
        ),
      linkedEvent === undefined
        ? undefined
        : actionButton(h, {
            variant: 'soft',
            onClick: CalendarMessage.OpenedEventEditor({
              occurrence: linkedEvent,
            }),
          }).children('بازکردن ' + linkedEvent.title),
      linkedOccasion === undefined
        ? undefined
        : h.p
            .class(
              'm-0 rounded-xl bg-primary/10 p-3 font-semibold wrap-anywhere',
            )
            .children(linkedOccasion.title),
      day.tasks.length > 0
        ? h.ul
            .attr('aria-label', tasksLabel)
            .class('m-0 grid list-none divide-y divide-base-300/60 p-0')
            .children(
              day.tasks.map(item => taskRow(h, item, model, isStoreReady)),
            )
        : undefined,
      ...eventLanes(h, day, digits, view.week.timeZone),
      day.tasks.length === 0 &&
        day.events.length === 0 &&
        day.occasions.length === 0
        ? h.p
            .class(
              'm-0 py-5 text-center text-sm leading-6 text-base-content/75 xl:sr-only',
            )
            .children(emptyDayCopy)
        : undefined,
      h.details
        .class('grid gap-2')
        .children(
          h.summary
            .class(
              'flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-primary/8 text-sm font-semibold text-primary transition-colors hover:bg-primary/15 xl:bg-transparent',
            )
            .children(plusIcon(h, 'size-4'), 'افزودن'),
          h.div
            .class('grid gap-2 pt-2')
            .children(
              taskQuickAdd(h, model, day.date, label, isStoreReady),
              eventQuickAdd(h, model, day.date, label, isStoreReady),
            ),
        ),
    )
}

const planningGroups = (view: CalendarView) =>
  Array.flatMap(view.week.days, day => {
    const items = Array.filter(day.tasks, item => !item.projected)

    return Array.isReadonlyArrayEmpty(items) ? [] : [{ date: day.date, items }]
  })

const planningRow = (
  h: Html.H<CalendarMessage>,
  item: CalendarView['week']['days'][number]['tasks'][number],
  date: string,
  view: CalendarView,
  isStoreReady: boolean,
) =>
  h.li
    .key(item.id)
    .class(
      'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-t border-base-300 py-2 first:border-t-0 first:pt-0',
    )
    .children(
      h.span
        .class('min-w-0 text-[0.82rem] leading-6 break-words')
        .children(item.title),
      h.div.class('flex flex-wrap items-center justify-end gap-1.5').children(
        RadioGroup(h, {
          key: `planning-priority-${item.id}`,
          props: {
            value: item.priority,
            items: PRIORITY_OPTIONS.map(option => ({
              value: option.value,
            })),
            disabled: !isStoreReady || item.projected,
          },
          onEmit: {
            Picked: ({ value }) =>
              CalendarMessage.ClickedPrioritizeCalendarTask({
                taskId: item.id,
                title: item.title,
                priority: priorityOf(value),
                currentPriority: item.priority,
                projected: item.projected,
              }),
          },
          view: group =>
            h.div.class('grid gap-1').children(
              h.span
                .class('text-[0.68rem] text-base-content/70')
                .children(`اولویت ${item.title}`),
              group
                .root(
                  h.div
                    .class('segmented')
                    .attr('aria-label', `اولویت ${item.title}`),
                )
                .children(
                  PRIORITY_OPTIONS.map(option =>
                    group
                      .radio({
                        element: h.button.class(
                          'segmented-option aria-checked:bg-base-100 aria-checked:font-semibold aria-checked:text-base-content aria-checked:shadow-panel',
                        ),
                        value: option.value,
                      })
                      .children(option.label),
                  ),
                ),
            ),
        }),
        actionButton(h, {
          size: 'sm',
          variant: 'outline',
          ariaLabel: `یک روز قبل ${item.title}`,
          disabled: !isStoreReady || date <= view.week.start,
          onClick: CalendarMessage.ClickedMoveCalendarTask({
            taskId: item.id,
            title: item.title,
            date,
            days: -1,
            projected: item.projected,
          }),
        }).children('← روز'),
        actionButton(h, {
          size: 'sm',
          variant: 'outline',
          ariaLabel: `یک روز بعد ${item.title}`,
          disabled: !isStoreReady || date >= view.week.end,
          onClick: CalendarMessage.ClickedMoveCalendarTask({
            taskId: item.id,
            title: item.title,
            date,
            days: 1,
            projected: item.projected,
          }),
        }).children('روز →'),
      ),
    )

const planningPanel = (
  h: Html.H<CalendarMessage>,
  view: CalendarView,
  digits: Digits,
  isStoreReady: boolean,
) => {
  const groups = planningGroups(view)

  return h.section
    .attr('aria-label', 'برنامه‌ریزی هفته')
    .class('panel grid grid-cols-1 gap-3 p-4 sm:p-5')
    .children(
      h.h2
        .class('m-0 text-[0.95rem] font-semibold')
        .children('برنامه‌ریزی هفته'),
      h.p
        .class('m-0 text-[0.72rem] leading-6 text-base-content/70')
        .children(
          'هفته را مرور کنید: اولویت هر کار را تعیین کنید یا آن را یک روز جابه‌جا کنید. کارهای تکرارشونده فقط نمایشی‌اند.',
        ),
      Array.isReadonlyArrayEmpty(groups)
        ? h.p
            .class('m-0 text-[0.78rem] leading-6 text-base-content/70')
            .children(emptyWeekCopy)
        : groups.map(group =>
            h.div
              .key(group.date)
              .class('grid gap-1.5')
              .children(
                h.p
                  .class('m-0 text-[0.74rem] leading-6 text-base-content/70')
                  .children(dayLabel(group.date, digits)),
                h.ul
                  .class('m-0 grid list-none gap-2 p-0')
                  .children(
                    group.items.map(item =>
                      planningRow(h, item, group.date, view, isStoreReady),
                    ),
                  ),
              ),
          ),
    )
}

const weekView = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
  view: CalendarView,
  digits: Digits,
  target: {
    readonly event?: string | undefined
    readonly occasion?: string | undefined
  },
) =>
  h.div.class('grid min-w-0 gap-3').children(
    model.planningOpen
      ? planningPanel(h, view, digits, snapshot.status === 'ready')
      : undefined,
    h.nav
      .attr('aria-label', 'پرش به روز هفته')
      .class(
        'panel sticky top-14 z-10 grid grid-cols-7 gap-0.5 p-1.5 sm:gap-1 lg:top-2 xl:hidden',
      )
      .children(
        view.week.days.map(day =>
          h.div
            .key(day.date)
            .class('relative min-w-0')
            .children(
              Button(h, {
                onPress: CalendarMessage.OpenedDayInWeek({ date: day.date }),
              })
                .attr('aria-label', dayLabel(day.date, digits))
                .attr(
                  'aria-current',
                  day.date === view.today ? 'date' : undefined,
                )
                .attr(
                  'aria-pressed',
                  day.date === (model.anchor || view.today) ? 'true' : 'false',
                )
                .class(
                  'peer grid w-full place-items-center rounded-xl pt-7 pb-2 text-base font-bold tabular-nums transition-colors aria-[current=date]:ring-1 aria-[current=date]:ring-primary aria-[current=date]:ring-inset aria-pressed:bg-primary aria-pressed:text-primary-content hover:aria-[pressed=false]:bg-base-200',
                )
                .children(jalaliDayNumber(day.date, digits)),
              h.span
                .attr('aria-hidden', 'true')
                .class(
                  'pointer-events-none absolute inset-x-0 top-1.5 text-center text-xs text-base-content/75 peer-aria-pressed:text-primary-content',
                )
                .children(
                  h.span
                    .class('sm:hidden')
                    .children(weekdayOf(day.date).slice(0, 1)),
                  h.span
                    .class('hidden sm:inline')
                    .children(weekdayOf(day.date)),
                ),
            ),
        ),
      ),
    h.div
      .class(
        'week-agenda grid min-w-0 grid-cols-1 xl:grid-cols-7 xl:gap-px xl:overflow-hidden xl:rounded-[var(--radius-box)] xl:border xl:border-base-300 xl:bg-base-300 xl:shadow-panel',
      )
      .children(
        view.week.days.map(day =>
          weekDayCard(h, day, model, snapshot, view, digits, target),
        ),
      ),
  )

// ── View: month ───────────────────────────────────────────────────────────

const monthGrid = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  view: CalendarView,
  anchor: string,
  digits: Digits,
) => {
  const weekdays = weekDaysFor(anchor, view.month.weekStart)

  // The month stays a labelled list of day buttons: the kit's `Calendar` only
  // computes Gregorian weeks, and the Jalali grid has no roving tab stop yet.
  // The weekday header is decorative; each day button names its full date.
  return h.div
    .class(
      'min-w-0 overflow-hidden rounded-[var(--radius-box)] border border-base-300 bg-base-300/70 shadow-panel',
    )
    .children(
      h.div.class('grid grid-cols-7 gap-px border-b border-base-300').children(
        weekdays.map(day =>
          h.div
            .key(day.key)
            .class(
              'bg-base-100 py-3 text-center text-xs leading-5 font-semibold text-base-content/80',
            )
            .children(
              h.span
                .attr('aria-hidden', 'true')
                .children(
                  h.span.class('sm:hidden').children(day.shortWeekday),
                  h.span.class('hidden sm:inline').children(day.weekday),
                ),
            ),
        ),
      ),
      h.ol
        .attr('aria-label', monthTitle(anchor, digits))
        .class('m-0 grid min-w-0 list-none grid-cols-7 gap-px p-0')
        .children(
          view.month.days.map(cell => {
            const dayEvents = Option.getOrElse(
              Option.fromNullishOr(view.monthEvents.get(cell.date)),
              () => [],
            )

            const dayOccasions = Option.getOrElse(
              Option.fromNullishOr(view.monthOccasions.get(cell.date)),
              () => [],
            )

            const parts = [
              `${dayLabel(cell.date, digits)} — ${taskCountLabel(cell.tasks, digits)}`,
            ]

            if (cell.events > 0) {
              parts.push(monthEventSummary(cell.events, digits))
            }

            if (cell.occasions > 0) {
              parts.push(monthOccasionSummary(cell.occasions, digits))
            }

            const isSelected = Option.contains(
              model.maybeSelectedDay,
              cell.date,
            )

            return h.li
              .key(cell.date)
              .class('min-w-0')
              .children(
                Button(h, {
                  onPress: CalendarMessage.SelectedCalendarDay({
                    date: cell.date,
                  }),
                })
                  .attr('data-outside', cell.inMonth ? undefined : 'true')
                  .attr('data-busy', cell.isBusy ? 'true' : undefined)
                  .attr(
                    'data-today',
                    cell.date === view.today ? 'true' : undefined,
                  )
                  .attr('data-calendar-month-day', 'true')
                  .attr('aria-label', parts.join(' — '))
                  .attr('aria-pressed', isSelected ? 'true' : 'false')
                  .attr(
                    'aria-current',
                    cell.date === view.today ? 'date' : undefined,
                  )
                  .class(
                    'grid h-full min-h-14 w-full min-w-0 content-start justify-items-center gap-1 bg-base-100 px-1 py-2 text-base-content transition-colors hover:bg-base-200 data-[outside=true]:bg-base-200 data-[outside=true]:text-base-content/70 aria-pressed:bg-base-200 aria-pressed:ring-2 aria-pressed:ring-primary aria-pressed:ring-inset sm:min-h-20',
                  )
                  .children(
                    h.span
                      .class(
                        classNames(
                          'grid min-h-7 min-w-7 place-items-center rounded-full text-sm leading-5 font-semibold tabular-nums',
                          cell.date === view.today
                            ? 'bg-primary text-primary-content'
                            : undefined,
                        ),
                      )
                      .children(jalaliDayNumber(cell.date, digits)),
                    h.span
                      .attr('aria-hidden', 'true')
                      .class('flex min-h-1 gap-0.5')
                      .children(
                        cell.busyLevel === 0
                          ? undefined
                          : Array.makeBy(cell.busyLevel, index =>
                              h.span
                                .key(String(index))
                                .attr('data-calendar-month-dot', 'true')
                                .class('size-1 rounded-full bg-primary/75'),
                            ),
                      ),
                    dayEvents.length > 0
                      ? h.span
                          .attr('aria-hidden', 'true')
                          .class(
                            'grid w-full min-w-0 justify-items-stretch gap-px',
                          )
                          .children(
                            Array.take(dayEvents, 2).map(occurrence =>
                              h.span
                                .key(occurrence.key)
                                .attr('data-calendar-month-event', 'true')
                                .attr(
                                  'data-allday',
                                  isAllDay(occurrence) ? 'true' : undefined,
                                )
                                .attr('title', occurrence.title)
                                .class(EVENT_CHIP_MONTH_CLASS)
                                .children(
                                  Option.match(
                                    Option.fromNullishOr(
                                      occurrenceTimeLabel(
                                        occurrence,
                                        view.month.timeZone,
                                        digits,
                                      ),
                                    ),
                                    {
                                      onNone: () => undefined,
                                      onSome: time =>
                                        h.span
                                          .class(
                                            'flex-none tabular-nums opacity-85',
                                          )
                                          .children(time),
                                    },
                                  ),
                                  h.span
                                    .class('min-w-0 truncate')
                                    .children(occurrence.title),
                                ),
                            ),
                            dayEvents.length > 2
                              ? h.span
                                  .attr('data-more', 'true')
                                  .class(EVENT_CHIP_MORE_CLASS)
                                  .children(
                                    `+${localizeDigits(
                                      dayEvents.length - 2,
                                      digits,
                                    )}`,
                                  )
                              : undefined,
                          )
                      : undefined,
                    dayOccasions.length > 0
                      ? h.span
                          .attr('aria-hidden', 'true')
                          .class(
                            'grid w-full min-w-0 justify-items-stretch gap-px',
                          )
                          .children(
                            Array.take(dayOccasions, 2).map(occasion =>
                              h.span
                                .key(occasion.key)
                                .attr('data-calendar-occasion-chip', 'true')
                                .attr('data-color', occasion.color ?? undefined)
                                .attr(
                                  'title',
                                  `${occasion.title} — ${formatOccasionDate(occasion, digits)}`,
                                )
                                .class(OCCASION_CHIP_CLASS)
                                .children(occasion.title),
                            ),
                            dayOccasions.length > 2
                              ? h.span
                                  .attr('data-more', 'true')
                                  .class(OCCASION_CHIP_MORE_CLASS)
                                  .children(
                                    `+${localizeDigits(
                                      dayOccasions.length - 2,
                                      digits,
                                    )}`,
                                  )
                              : undefined,
                          )
                      : undefined,
                  ),
              )
          }),
        ),
    )
}

const dayDetail = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
  view: CalendarView,
  digits: Digits,
) => {
  const detail = view.month.day
  const isStoreReady = snapshot.status === 'ready'

  if (detail === null) {
    return h.div
      .class('panel grid gap-2 p-5 text-sm leading-7 text-base-content/75')
      .children(
        h.p
          .class(
            'm-0 flex items-center gap-2 text-base font-bold text-base-content',
          )
          .children(calendarIcon(h, 'size-5 text-secondary'), 'جزئیات روز'),
        h.p
          .class('m-0')
          .children(
            'برای دیدن برنامه‌ها و کارهای یک روز، آن را از تقویم انتخاب کنید.',
          ),
      )
  }

  const label = monthDayLabel(detail.date, digits)

  return h.section
    .attr('aria-label', 'جزئیات روز')
    .class('panel grid grid-cols-1 gap-3 p-4 sm:p-5')
    .children(
      h.header
        .class('flex flex-wrap items-center justify-between gap-2')
        .children(
          h.h2.class('m-0 text-[0.95rem] font-semibold').children(label),
          h.div.class('flex flex-wrap items-center gap-1.5').children(
            actionButton(h, {
              size: 'sm',
              variant: 'outline',
              onClick: CalendarMessage.OpenedDayInWeek({
                date: detail.date,
              }),
              class: NAV_BUTTON_CLASS,
            }).children('دیدن در نمای هفته'),
            actionButton(h, {
              size: 'sm',
              variant: 'outline',
              ariaLabel: 'بستن جزئیات روز',
              onClick: CalendarMessage.ClosedCalendarDay(),
              class: NAV_BUTTON_CLASS,
            }).children('بستن'),
          ),
        ),
      taskQuickAdd(h, model, detail.date, label, isStoreReady),
      eventQuickAdd(h, model, detail.date, label, isStoreReady),
      detail.occasions.length > 0
        ? h.ul
            .attr('aria-label', `مناسبت‌های ${label}`)
            .class('m-0 grid list-none gap-1 p-0')
            .children(
              detail.occasions.map(occasion =>
                h.li
                  .key(occasion.key)
                  .attr('data-occasion-date', occasion.date)
                  .class('flex min-w-0 flex-wrap items-center gap-1.5')
                  .children(
                    h.span
                      .attr('data-color', occasion.color ?? undefined)
                      .class(OCCASION_CHIP_CLASS)
                      .children(occasion.title),
                    h.span
                      .class('text-[0.7rem] text-base-content/70')
                      .children(formatOccasionDate(occasion, digits)),
                  ),
              ),
            )
        : undefined,
      detail.events.length > 0
        ? h.ul
            .attr('aria-label', `رویدادهای ${label}`)
            .class('m-0 grid list-none divide-y divide-base-300/60 p-0')
            .children(
              detail.events.map(occurrence =>
                eventRow(h, occurrence, digits, view.month.timeZone),
              ),
            )
        : undefined,
      detail.tasks.length > 0
        ? h.ul
            .attr('aria-label', `کارهای ${label}`)
            .class('m-0 grid list-none divide-y divide-base-300/60 p-0')
            .children(
              detail.tasks.map(item => taskRow(h, item, model, isStoreReady)),
            )
        : undefined,
      detail.tasks.length === 0 &&
        detail.events.length === 0 &&
        detail.occasions.length === 0
        ? h.p
            .class('m-0 text-[0.78rem] leading-6 text-base-content/70')
            .children(emptyDayCopy)
        : undefined,
    )
}

const monthView = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
  view: CalendarView,
  anchor: string,
  digits: Digits,
) =>
  h.div
    .class(
      'grid min-w-0 grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]',
    )
    .children(
      monthGrid(h, model, view, anchor, digits),
      dayDetail(h, model, snapshot, view, digits),
    )

// ── View: occasions ───────────────────────────────────────────────────────

const advancePicker = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  disabled: boolean,
) =>
  Select(h, {
    key: 'calendar-occasion-advance',
    props: {
      ...selectPlacement,
      open: model.isAdvanceOpen,
      value: model.occasionAdvance,
      items: ADVANCE_OPTIONS,
      disabled,
    },
    onEmit: {
      RequestedOpen: () => CalendarMessage.RequestedOpenAdvance(),
      RequestedClose: () => CalendarMessage.RequestedCloseAdvance(),
      Picked: ({ value }) =>
        CalendarMessage.SelectedOccasionAdvance({
          value: Predicate.isString(value) ? value : '',
        }),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class(FIELD_CLASS).children(
        select
          .label(h.div.class(FIELD_LABEL_CLASS))
          .children('یادآوری پیش از موعد'),
        select
          .trigger(h.button.attr('type', 'button').class('listbox-trigger'))
          .children(
            select.value(h.span.class('truncate')),
            select.icon(h.span).children(chevronDownIcon(h, 'size-4')),
          ),
        select.positioner(h.div).children(
          select
            .popup(h.div)
            .class('select-panel')
            .children(
              ADVANCE_OPTIONS.map(item =>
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
            ),
        ),
      ),
  })

const occasionForm = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
  view: CalendarView,
  digits: Digits,
) => {
  const isEditing = Option.isSome(model.occasionEditingId)
  const editing = editingOccasion(snapshot, model)
  const busy = Option.isSome(model.maybeOccasionBusy)

  const canShare = Option.match(editing, {
    onNone: () => false,
    onSome: occasion => Option.contains(snapshot.maybeUserId, occasion.ownerId),
  })

  const visibility = Option.match(editing, {
    onNone: () => 'private' as const,
    onSome: occasion => occasion.visibility,
  })

  return Form(h, {
    key: 'calendar-occasion-form',
    onEmit: {
      Submitted: () => CalendarMessage.SubmittedOccasion(),
    },
    view: form =>
      form
        .root(
          h.form.class(
            'grid min-w-0 gap-4 rounded-xl border border-base-300 p-3 sm:grid-cols-2 sm:p-4',
          ),
        )
        .children(
          h.div.class('min-w-0 sm:col-span-2').children(
            textField(h, {
              key: 'occasion-title',
              id: 'occasion-title',
              label: 'عنوان',
              value: model.occasionTitle,
              placeholder: 'تولد، سالگرد…',
              onUpdate: value =>
                CalendarMessage.UpdatedOccasionTitle({ value }),
            }),
          ),
          pickerField(h, {
            id: 'occasion-origin',
            label: 'تاریخ شروع',
            target: 'occasion:originDate',
            mode: 'date',
            value: model.occasionOriginDate,
            digits,
            disabled: busy,
          }),
          advancePicker(h, model, busy),
          Checkbox(h, {
            key: 'occasion-yearly-check',
            props: { checked: model.occasionYearly },
            onEmit: {
              Toggled: ({ checked }) =>
                CalendarMessage.ToggledOccasionYearly({ yearly: checked }),
            },
            view: checkbox =>
              h.label
                .class(
                  'inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm text-base-content sm:col-span-2',
                )
                .children(
                  checkbox
                    .root(h.button.class('form-check'))
                    .children(checkbox.indicator(h.span)),
                  'هر سال تکرار شود',
                ),
          }),
          h.div
            .class('flex flex-wrap items-center gap-1.5 sm:col-span-2')
            .children(
              actionButton(h, {
                type: 'submit',
                disabled:
                  snapshot.status !== 'ready' ||
                  Option.contains(model.maybeOccasionBusy, 'save') ||
                  model.occasionTitle.trim() === '' ||
                  model.occasionOriginDate === '',
              }).children(isEditing ? 'ذخیرهٔ ویرایش' : 'افزودن مناسبت'),
              isEditing && canShare
                ? actionButton(h, {
                    size: 'sm',
                    variant: 'outline',
                    disabled: busy,
                    onClick: CalendarMessage.ClickedToggleOccasionVisibility(),
                  }).children(shareActionOf(visibility).label)
                : undefined,
              isEditing
                ? actionButton(h, {
                    size: 'sm',
                    variant: 'outline',
                    onClick: CalendarMessage.ClickedCancelOccasionEdit(),
                  }).children('انصراف')
                : undefined,
            ),
        ),
  })
}

const occasionRowView = (
  h: Html.H<CalendarMessage>,
  entry: ReturnType<typeof upcomingOccasions>[number],
  model: CalendarModel,
  snapshot: SyncSnapshot,
  digits: Digits,
) => {
  const occasion = entry.occasion
  const busy = model.maybeOccasionBusy
  const isStoreReady = snapshot.status === 'ready'

  return h.li
    .key(occasion.id)
    .attr('data-occasion-id', occasion.id)
    .class('grid min-w-0 gap-1.5 py-3')
    .children(
      h.div
        .class('flex min-w-0 items-center gap-1.5')
        .children(
          occasion.color === null
            ? undefined
            : h.span
                .attr('aria-hidden', 'true')
                .attr('style', `background:${occasion.color}`)
                .class('size-2.5 flex-none rounded-full'),
          h.strong
            .class('min-w-0 wrap-anywhere text-[0.92rem] font-semibold')
            .children(occasion.title),
          occasion.yearly
            ? undefined
            : h.span
                .class('text-[0.78rem] leading-6 text-base-content/70')
                .children('یک‌بار'),
        ),
      entry.occurrence === null
        ? h.p
            .class('m-0 text-[0.78rem] leading-6 text-base-content/70')
            .children('تاریخ این مناسبت گذشته است.')
        : h.div
            .class('grid gap-0.5')
            .children(
              h.p
                .class('m-0 text-[0.78rem] leading-6 text-base-content/70')
                .children(formatOccasionDate(entry.occurrence, digits)),
              h.p
                .class('m-0 text-[0.78rem] leading-6 text-base-content/70')
                .children(
                  formatAdvanceReminder(entry.occurrence, digits) ??
                    advanceLabel(occasion.advanceReminderDays),
                ),
            ),
      h.div.class('flex flex-wrap items-center gap-1.5').children(
        actionButton(h, {
          size: 'sm',
          variant: 'outline',
          ariaLabel: `آماده‌سازی ${occasion.title}`,
          disabled:
            !isStoreReady || Option.contains(busy, `prepare:${occasion.id}`),
          onClick: CalendarMessage.ClickedPrepareOccasion({
            occasionId: occasion.id,
          }),
        }).children(
          occasion.preparationTaskId === null
            ? 'آماده‌سازی'
            : 'آماده‌سازی ساخته شده',
        ),
        actionButton(h, {
          size: 'sm',
          variant: 'outline',
          ariaLabel: `ویرایش ${occasion.title}`,
          onClick: CalendarMessage.ClickedEditOccasion({
            occasionId: occasion.id,
          }),
        }).children('ویرایش'),
        actionButton(h, {
          size: 'sm',
          variant: 'error',
          ariaLabel: `حذف ${occasion.title}`,
          disabled:
            !isStoreReady || Option.contains(busy, `delete:${occasion.id}`),
          onClick: CalendarMessage.ClickedDeleteOccasion({
            occasionId: occasion.id,
            title: occasion.title,
          }),
        }).children('حذف'),
      ),
    )
}

const occasionsPanel = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
  view: CalendarView,
  digits: Digits,
) => {
  const ordered = upcomingOccasions(snapshot.mirror.occasions, view.today)

  return h.section
    .attr('aria-label', 'مناسبت‌ها')
    .class('panel grid min-w-0 grid-cols-1 gap-3 p-4 sm:p-5')
    .children(
      h.header
        .class('flex flex-wrap items-center justify-between gap-2')
        .children(
          h.h2
            .class('m-0 flex items-center gap-2 text-base font-bold')
            .children(repeatIcon(h, 'size-5 text-secondary'), 'مناسبت‌ها'),
          Option.isSome(model.occasionEditingId)
            ? undefined
            : actionButton(h, {
                variant: 'soft',
                size: 'sm',
                onClick: CalendarMessage.ToggledOccasionForm(),
              })
                .attr(
                  'aria-expanded',
                  model.occasionFormOpen ? 'true' : 'false',
                )
                .children(
                  model.occasionFormOpen ? 'بستن فرم' : 'افزودن مناسبت',
                ),
        ),
      model.occasionFormOpen
        ? occasionForm(h, model, snapshot, view, digits)
        : undefined,
      Array.isReadonlyArrayEmpty(ordered)
        ? h.p
            .class(META_CLASS)
            .children(
              'تولدها و سالگردها را ثبت کنید تا هر سال در تقویم نمایش داده شوند.',
            )
        : h.ul
            .class('m-0 list-none divide-y divide-base-300 p-0')
            .children(
              ordered.map(entry =>
                occasionRowView(h, entry, model, snapshot, digits),
              ),
            ),
      InlineAlert(h, Option.getOrUndefined(model.maybeOccasionError)),
      h.p
        .attr('role', 'status')
        .attr('aria-live', 'polite')
        .attr('title', model.occasionAnnouncement || undefined)
        .class('m-0 min-h-6 truncate text-xs leading-6 text-base-content/75')
        .children(model.occasionAnnouncement),
    )
}

// ── View: dialogs ─────────────────────────────────────────────────────────

const eventEditorDialog = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
) =>
  Option.match(model.maybeEditingEvent, {
    onNone: () => undefined,
    onSome: editor => {
      const occurrence = editor.occurrence
      const draft = editor.draft

      const seriesRow = seriesRowOf(snapshot, occurrence)

      const isOwner = Option.exists(seriesRow, row =>
        Option.contains(snapshot.maybeUserId, row.ownerId),
      )

      const visibility = Option.match(seriesRow, {
        onNone: () => 'private' as const,
        onSome: row => row.visibility,
      })

      const canEdit =
        Option.isSome(seriesRow) &&
        Option.isSome(snapshot.maybeUserId) &&
        snapshot.hasHousehold

      return Dialog(h, {
        key: 'calendar-event-editor',
        props: { open: true },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => CalendarMessage.ClosedEventEditor(),
          Settled: () => undefined,
        },
        view: dialog =>
          h.div.class('contents').children(
            dialog.portal(h.div)?.children(
              dialog.backdrop(h.div.class('app-dialog-backdrop')),
              dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
                dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
                  dialog
                    .title(h.h2.class(DIALOG_TITLE_CLASS))
                    .children('رویداد'),
                  dialog
                    .description(h.p.class(DIALOG_HINT_CLASS))
                    .children(
                      occurrence.recurring
                        ? 'این رویداد بخشی از یک مجموعهٔ تکرارشونده است.'
                        : 'رویداد تک‌باره.',
                    ),
                  Form(h, {
                    key: 'calendar-event-editor-form',
                    onEmit: {
                      Submitted: () => CalendarMessage.SubmittedEventEditor(),
                    },
                    view: form =>
                      form.root(h.form.class('grid min-w-0 gap-3')).children(
                        textField(h, {
                          key: 'calendar-event-editor-title',
                          id: 'calendar-event-editor-title',
                          label: 'عنوان',
                          value: draft.title,
                          disabled: !canEdit || model.isEventBusy,
                          onUpdate: value =>
                            CalendarMessage.UpdatedEventEditorTitle({
                              value,
                            }),
                        }),
                        Checkbox(h, {
                          key: 'event-all-day-check',
                          props: {
                            checked: draft.allDay,
                            disabled: !canEdit || model.isEventBusy,
                          },
                          onEmit: {
                            Toggled: ({ checked }) =>
                              CalendarMessage.ToggledEventEditorAllDay({
                                allDay: checked,
                              }),
                          },
                          view: checkbox =>
                            h.label
                              .class(
                                'inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm leading-6 text-base-content',
                              )
                              .children(
                                checkbox
                                  .root(h.button.class('form-check'))
                                  .children(checkbox.indicator(h.span)),
                                'تمام روز',
                              ),
                        }),
                        pickerField(h, {
                          id: 'calendar-event-editor-date',
                          label: 'تاریخ',
                          target: 'event:date',
                          mode: 'date',
                          value: draft.date,
                          disabled: !canEdit || model.isEventBusy,
                        }),
                        draft.allDay
                          ? undefined
                          : h.div.class('grid gap-2 sm:grid-cols-2').children(
                              pickerField(h, {
                                id: 'calendar-event-editor-start',
                                label: 'از',
                                target: 'event:startTime',
                                mode: 'time',
                                value: draft.startTime,
                                disabled: !canEdit || model.isEventBusy,
                              }),
                              pickerField(h, {
                                id: 'calendar-event-editor-end',
                                label: 'تا',
                                target: 'event:endTime',
                                mode: 'time',
                                value: draft.endTime,
                                disabled: !canEdit || model.isEventBusy,
                              }),
                            ),
                        canEdit
                          ? undefined
                          : h.p
                              .attr('role', 'status')
                              .class(
                                'm-0 text-[0.68rem] leading-6 text-base-content/70',
                              )
                              .children(
                                'این رویداد هنوز در حافظهٔ محلی نیست؛ کمی بعد دوباره تلاش کنید.',
                              ),
                        InlineAlert(
                          h,
                          Option.getOrUndefined(model.maybeEditorError),
                        ),
                        h.div.class(DIALOG_ACTIONS_CLASS).children(
                          actionButton(h, {
                            type: 'submit',
                            class: 'min-h-11',
                            disabled:
                              !canEdit ||
                              model.isEventBusy ||
                              draft.title.trim() === '' ||
                              draft.date === '',
                          }).children('ذخیره'),
                          isOwner
                            ? actionButton(h, {
                                size: 'sm',
                                class: 'min-h-11',
                                variant: 'outline',
                                disabled: !canEdit || model.isEventBusy,
                                onClick:
                                  CalendarMessage.ClickedToggleEventVisibility(),
                              }).children(shareActionOf(visibility).label)
                            : undefined,
                          actionButton(h, {
                            size: 'sm',
                            class: 'min-h-11',
                            variant: 'error',
                            disabled: !canEdit || model.isEventBusy,
                            onClick: CalendarMessage.ClickedDeleteEvent(),
                          }).children('حذف رویداد'),
                          actionButton(h, {
                            size: 'sm',
                            class: 'min-h-11',
                            variant: 'ghost',
                            onClick: CalendarMessage.ClosedEventEditor(),
                          }).children('بستن'),
                        ),
                      ),
                  }),
                ),
              ),
            ),
          ),
      })
    },
  })

const scopePrompt = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
) =>
  Option.match(model.maybePendingScope, {
    onNone: () => undefined,
    onSome: pending => {
      const title = Option.match(pending.maybeDraft, {
        onNone: () => pending.occurrence.title,
        onSome: draft => draft.title,
      })

      const splitAvailable =
        pending.action === 'delete' ||
        (snapshot.isOnline &&
          !Array.contains(
            snapshot.pendingKeys,
            entityKey('event', pending.occurrence.id),
          ))

      const confirmDisabled =
        model.isEventBusy ||
        (!splitAvailable && model.eventScope === 'thisAndFollowing')

      return Dialog(h, {
        key: 'calendar-scope-prompt',
        props: { open: true },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => CalendarMessage.PressedCancelEventScope(),
          Settled: () => undefined,
        },
        view: dialog =>
          h.div.class('contents').children(
            dialog.portal(h.div)?.children(
              dialog.backdrop(h.div.class('app-dialog-backdrop')),
              dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
                dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
                  dialog
                    .title(h.h2.class(DIALOG_TITLE_CLASS))
                    .children('این رویداد یا این رویداد و رویدادهای بعدی؟'),
                  dialog
                    .description(h.p.class(DIALOG_HINT_CLASS))
                    .children(
                      `«${title}» بخشی از یک مجموعهٔ تکرارشونده است. تغییر را روی کدام بخش اعمال کنم؟`,
                    ),
                  RadioGroup(h, {
                    key: 'calendar-scope',
                    props: {
                      value: model.eventScope,
                      items: [
                        { value: 'thisOccurrence' },
                        {
                          value: 'thisAndFollowing',
                          disabled: !splitAvailable,
                        },
                      ],
                      disabled: model.isEventBusy,
                    },
                    onEmit: {
                      Picked: ({ value }) =>
                        CalendarMessage.SelectedEventScope({
                          scope:
                            value === 'thisAndFollowing'
                              ? 'thisAndFollowing'
                              : 'thisOccurrence',
                        }),
                    },
                    view: group =>
                      group
                        .root(
                          h.div
                            .class('grid gap-2')
                            .attr('aria-label', 'دامنهٔ تغییر'),
                        )
                        .children([
                          group
                            .radio({
                              element: h.button.class(SCOPE_OPTION_CLASS),
                              value: 'thisOccurrence',
                            })
                            .children(
                              h.span
                                .class('grid min-w-0 gap-0.5')
                                .children(
                                  h.strong
                                    .class(
                                      'text-[0.84rem] leading-6 font-semibold',
                                    )
                                    .children('فقط این رویداد'),
                                  h.small
                                    .class(SCOPE_HINT_CLASS)
                                    .children(
                                      'تازه‌ترین تغییر فقط روی همین روز اعمال می‌شود؛ بقیهٔ رویدادهای این مجموعه همان‌طور که هست می‌ماند.',
                                    ),
                                ),
                            ),
                          group
                            .radio({
                              element: h.button.class(
                                classNames(
                                  SCOPE_OPTION_CLASS,
                                  splitAvailable ? undefined : 'opacity-60',
                                ),
                              ),
                              value: 'thisAndFollowing',
                            })
                            .children(
                              h.span
                                .class('grid min-w-0 gap-0.5')
                                .children(
                                  h.strong
                                    .class(
                                      'text-[0.84rem] leading-6 font-semibold',
                                    )
                                    .children('این رویداد و رویدادهای بعدی'),
                                  h.small
                                    .class(SCOPE_HINT_CLASS)
                                    .children(
                                      splitAvailable
                                        ? 'مجموعه از همین روز به بعد جدا می‌شود؛ روزهای پیش از آن دست‌نخورده می‌مانند.'
                                        : 'برای جدا کردن مجموعه باید به سرور متصل باشید و این رویداد همگام شده باشد.',
                                    ),
                                ),
                            ),
                        ]),
                  }),
                  InlineAlert(h, Option.getOrUndefined(model.maybeEditorError)),
                  h.div.class(DIALOG_ACTIONS_CLASS).children(
                    actionButton(h, {
                      loading: model.isEventBusy,
                      disabled: confirmDisabled,
                      onClick: CalendarMessage.PressedConfirmEventScope(),
                    }).children(model.isEventBusy ? 'در حال اعمال…' : 'ادامه'),
                    actionButton(h, {
                      size: 'sm',
                      variant: 'ghost',
                      onClick: CalendarMessage.PressedCancelEventScope(),
                    }).children('انصراف'),
                  ),
                ),
              ),
            ),
          ),
      })
    },
  })

const confirmDialog = (h: Html.H<CalendarMessage>, model: CalendarModel) => {
  const maybeTarget = model.maybeConfirm

  return ConfirmDialog(h, {
    key: 'calendar-confirm-delete',
    props: {
      open: Option.isSome(maybeTarget),
      title: 'حذف',
      body: Option.match(maybeTarget, {
        onNone: () => '',
        onSome: confirmBody,
      }),
      confirmLabel: 'حذف',
      cancelLabel: 'انصراف',
      danger: true,
    },
    onEmit: {
      Confirmed: () => CalendarMessage.ConfirmedDelete(),
      Cancelled: () => CalendarMessage.RequestedCloseConfirm(),
    },
  })
}

const pickerDialog = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  today: string,
) =>
  JalaliPicker(h, {
    key: `calendar-picker-${model.picker.target}`,
    props: {
      open: model.picker.open,
      mode: model.picker.mode,
      value: pickerValueOf(model),
      today,
      title: pickerTitle(model.picker.mode),
    },
    onEmit: {
      PickedValue: ({ value }) => CalendarMessage.PickedPickerValue({ value }),
      ClearedValue: () => CalendarMessage.ClearedPickerValue(),
      RequestedClose: () => CalendarMessage.RequestedClosePicker(),
    },
  })

// ── View ──────────────────────────────────────────────────────────────────

const pageBody = (
  h: Html.H<CalendarMessage>,
  model: CalendarModel,
  snapshot: SyncSnapshot,
  display: DisplayFields,
  maybeServerWeek: Option.Option<CalendarWeekPayload>,
  maybeServerMonth: Option.Option<CalendarMonthPayload>,
  fetchState: CalendarFetchState,
  target: {
    readonly event?: string | undefined
    readonly occasion?: string | undefined
  },
) => {
  const digits = display.digits
  const today = todayIn(display.timeZone, new Date(model.now))
  const anchor = anchorOf(model, display)

  const view = calendarViewOf({
    view: model.view,
    anchor,
    maybeSelectedDay: model.maybeSelectedDay,
    maybeServerWeek,
    maybeServerMonth,
    dirtyTaskIds: model.dirtyTaskIds,
    dirtyEventIds: model.dirtyEventIds,
    now: model.now,
    inputs: {
      display,
      isOnline: snapshot.isOnline,
      pending: snapshot.pending,
      mirror: snapshot.mirror,
      pendingKeys: snapshot.pendingKeys,
    },
  })

  return h.section
    .attr('data-source', view.source)
    .attr('dir', 'rtl')
    .attr('lang', 'fa')
    .class('page-wrap grid max-w-7xl grid-cols-1 gap-4')
    .children(
      headerView(h, model, snapshot, fetchState, view, anchor, digits),
      model.view === 'week'
        ? weekView(h, model, snapshot, view, digits, target)
        : monthView(h, model, snapshot, view, anchor, digits),
      occasionsPanel(h, model, snapshot, view, digits),
      InlineAlert(h, Option.getOrUndefined(model.maybePageError)),
      eventEditorDialog(h, model, snapshot),
      scopePrompt(h, model, snapshot),
      confirmDialog(h, model),
      pickerDialog(h, model, today),
      h.p
        .attr('data-calendar-status', 'true')
        .attr('role', 'status')
        .attr('aria-live', 'polite')
        .class('sr-only')
        .children(model.announcement),
    )
}

// ── Component ─────────────────────────────────────────────────────────────

/**
 * Seeds the clock immediately and keeps the day boundary moving, on the
 * house helper every other screen uses.
 */
const calendarClock = Subscription.make(
  'calendarClock',
  clockEvents(now => CalendarMessage.TickedCalendar({ now })),
)

const CalendarProps = Schema.Struct({
  date: Schema.optional(Schema.String),
  event: Schema.optional(Schema.String),
  occasion: Schema.optional(Schema.String),
  /** The resolved display preferences the root read once for every page. */
  preferences: Preferences,
})

const CalendarPageDef = Html.component({
  name: 'CalendarPage',
  props: CalendarProps,
  model: CalendarModel,
  message: CalendarMessage,
  restore: false,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
    week: {
      query: CalendarWeekQuery,
      args: ({ model, props }) =>
        model.now !== 0 && model.view === 'week'
          ? { anchor: anchorOf(model, displayFieldsOf(props.preferences)) }
          : undefined,
    },
    month: {
      query: CalendarMonthQuery,
      args: ({ model, props }) =>
        model.now !== 0 && model.view === 'month'
          ? { anchor: anchorOf(model, displayFieldsOf(props.preferences)) }
          : undefined,
    },
  },
})

const closedConfirm = (): Option.Option<ConfirmTarget> => Option.none()

export const CalendarPageNoDeps = CalendarPageDef.make({
  init: $ => ({
    now: 0,
    view: 'week',
    anchor:
      $.props.date !== undefined && isRealLocalDate($.props.date)
        ? $.props.date
        : '',
    maybeSelectedDay: Option.none(),
    planningOpen: false,
    dirtyTaskIds: [],
    dirtyEventIds: [],
    taskDrafts: [],
    quickEvents: [],
    maybeBusyKey: Option.none(),
    maybePageError: Option.none(),
    announcement: '',
    maybeEditingEvent: Option.none(),
    maybePendingScope: Option.none(),
    eventScope: 'thisOccurrence',
    isEventBusy: false,
    maybeEditorError: Option.none(),
    maybeConfirm: Option.none(),
    occasionFormOpen: false,
    occasionEditingId: Option.none(),
    occasionTitle: '',
    occasionOriginDate: '',
    occasionYearly: true,
    occasionAdvance: '7',
    isAdvanceOpen: false,
    maybeOccasionBusy: Option.none(),
    maybeOccasionError: Option.none(),
    occasionAnnouncement: '',
    picker: { open: false, target: '', mode: 'date' },
  }),

  update: {
    TickedCalendar: ($, { now }) => {
      const timeZone = displayFieldsOf($.props.preferences).timeZone
      const today = todayIn(timeZone, new Date(now))

      return $.evolve({
        now,
        anchor: $.model.anchor === '' ? today : $.model.anchor,
        occasionOriginDate:
          $.model.occasionOriginDate === ''
            ? today
            : $.model.occasionOriginDate,
      })
    },

    SelectedCalendarView: ($, { view }) =>
      $.model.view === view
        ? $.model
        : $.evolve({
            view,
            maybeSelectedDay: Option.none(),
            planningOpen: false,
          }),

    PressedPreviousWeek: $ =>
      $.evolve({
        anchor: shiftDay(
          anchorOf($.model, displayFieldsOf($.props.preferences)),
          -7,
        ),
      }),

    PressedNextWeek: $ =>
      $.evolve({
        anchor: shiftDay(
          anchorOf($.model, displayFieldsOf($.props.preferences)),
          7,
        ),
      }),

    PressedTodayWeek: $ =>
      $.evolve({
        anchor: todayIn(
          displayFieldsOf($.props.preferences).timeZone,
          new Date($.model.now),
        ),
      }),

    PressedPreviousMonth: $ =>
      $.evolve({
        anchor: shiftMonth(
          anchorOf($.model, displayFieldsOf($.props.preferences)),
          -1,
        ),
        maybeSelectedDay: Option.none(),
      }),

    PressedNextMonth: $ =>
      $.evolve({
        anchor: shiftMonth(
          anchorOf($.model, displayFieldsOf($.props.preferences)),
          1,
        ),
        maybeSelectedDay: Option.none(),
      }),

    PressedTodayMonth: $ =>
      $.evolve({
        anchor: todayIn(
          displayFieldsOf($.props.preferences).timeZone,
          new Date($.model.now),
        ),
        maybeSelectedDay: Option.none(),
      }),

    SelectedCalendarDay: ($, { date }) =>
      Option.contains($.model.maybeSelectedDay, date)
        ? $.model
        : $.evolve({ maybeSelectedDay: Option.some(date) }),

    ClosedCalendarDay: $ => $.evolve({ maybeSelectedDay: Option.none() }),

    OpenedDayInWeek: ($, { date }) =>
      $.evolve({
        anchor: date,
        maybeSelectedDay: Option.none(),
        planningOpen: false,
        view: 'week',
      }),

    ToggledOccasionForm: $ =>
      $.evolve({ occasionFormOpen: !$.model.occasionFormOpen }),
    ClickedTogglePlanning: $ =>
      $.evolve({ planningOpen: !$.model.planningOpen }),

    UpdatedTaskDraft: ($, { date, value }) =>
      $.evolve({
        taskDrafts: setTaskDraft($.model.taskDrafts, date, value),
      }),

    SubmittedTaskQuickAdd: ($, { date }) => {
      const title = taskDraftOf($.model, date).trim()
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (
        title === '' ||
        Option.isNone(maybeSnapshot) ||
        maybeSnapshot.value.status !== 'ready' ||
        Option.contains($.model.maybeBusyKey, `add:${date}`)
      ) {
        return $.model
      }

      return $.evolve({
        maybeBusyKey: Option.some(`add:${date}`),
        maybePageError: Option.none(),
      }).run(
        CreateCalendarTask.make({
          title,
          date,
          timeZone: displayFieldsOf($.props.preferences).timeZone,
        }),
      )
    },

    CompletedCreateCalendarTask: ($, { taskId, title, date }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.none(),
        taskDrafts: withoutTaskDraft($.model.taskDrafts, date),
        announcement: `کار تازه برای ${dayLabel(
          date,
          displayFieldsOf($.props.preferences).digits,
        )}: ${title}`,
        dirtyTaskIds: [...$.model.dirtyTaskIds, taskId],
      }),

    FailedCreateCalendarTask: ($, { message }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.some(message),
      }),

    ClickedCompleteCalendarTask: ($, { taskId, title, projected }) => {
      if (projected) {
        return $.model
      }

      return $.evolve({
        maybeBusyKey: Option.some(`done:${taskId}`),
        maybePageError: Option.none(),
      }).run(CompleteCalendarTask.make({ taskId, title }))
    },

    CompletedCompleteCalendarTask: ($, { taskId, title }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        announcement: `انجام شد: ${title}`,
        dirtyTaskIds: [...$.model.dirtyTaskIds, taskId],
      }),

    FailedCompleteCalendarTask: ($, { message }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.some(message),
      }),

    ClickedPrioritizeCalendarTask: (
      $,
      { taskId, title, priority, currentPriority, projected },
    ) => {
      if (projected || priority === currentPriority) {
        return $.model
      }

      return $.evolve({ maybePageError: Option.none() }).run(
        PrioritizeCalendarTask.make({ taskId, title, priority }),
      )
    },

    CompletedPrioritizeCalendarTask: ($, { taskId, title, priority }) =>
      $.evolve({
        announcement: `اولویت ${title}: ${PRIORITY_LABELS[priority]}`,
        dirtyTaskIds: [...$.model.dirtyTaskIds, taskId],
      }),

    FailedPrioritizeCalendarTask: ($, { message }) =>
      $.evolve({ maybePageError: Option.some(message) }),

    ClickedMoveCalendarTask: ($, { taskId, title, date, days, projected }) => {
      if (projected) {
        return $.model
      }

      return $.evolve({ maybePageError: Option.none() }).run(
        MoveCalendarTask.make({
          taskId,
          title,
          target: shiftDay(date, days),
          timeZone: displayFieldsOf($.props.preferences).timeZone,
        }),
      )
    },

    CompletedMoveCalendarTask: ($, { taskId, title, target }) =>
      $.evolve({
        announcement: `${title} به ${dayLabel(
          target,
          displayFieldsOf($.props.preferences).digits,
        )} منتقل شد`,
        dirtyTaskIds: [...$.model.dirtyTaskIds, taskId],
      }),

    FailedMoveCalendarTask: ($, { message }) =>
      $.evolve({ maybePageError: Option.some(message) }),

    ToggledEventQuickAdd: ($, { date, isOpen }) =>
      $.evolve({
        quickEvents: quickEventField($.model, date, draft => ({
          ...draft,
          open: isOpen,
        })),
      }),

    UpdatedQuickEventTitle: ($, { date, value }) =>
      $.evolve({
        quickEvents: quickEventField($.model, date, draft => ({
          ...draft,
          title: value,
        })),
      }),

    ToggledQuickEventAllDay: ($, { date, allDay }) =>
      $.evolve({
        quickEvents: quickEventField($.model, date, draft => ({
          ...draft,
          allDay,
        })),
      }),

    UpdatedQuickEventStart: ($, { date, value }) =>
      $.evolve({
        quickEvents: quickEventField($.model, date, draft => ({
          ...draft,
          startTime: value,
        })),
      }),

    UpdatedQuickEventEnd: ($, { date, value }) =>
      $.evolve({
        quickEvents: quickEventField($.model, date, draft => ({
          ...draft,
          endTime: value,
        })),
      }),

    SubmittedEventQuickAdd: ($, { date }) => {
      const draft = quickEventOf($.model, date)
      const title = draft.title.trim()
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (
        title === '' ||
        $.model.isEventBusy ||
        Option.isNone(maybeSnapshot) ||
        maybeSnapshot.value.status !== 'ready'
      ) {
        return $.model
      }

      return $.evolve({
        isEventBusy: true,
        maybePageError: Option.none(),
      }).run(
        CreateCalendarEvent.make({
          draft: {
            title,
            date: draft.date,
            allDay: draft.allDay,
            startTime: draft.startTime,
            endTime: draft.endTime,
          },
          timeZone: displayFieldsOf($.props.preferences).timeZone,
        }),
      )
    },

    CompletedCreateCalendarEvent: ($, { eventId, title, date }) =>
      $.evolve({
        isEventBusy: false,
        maybePageError: Option.none(),
        quickEvents: setQuickEvent(
          $.model.quickEvents,
          defaultQuickEvent(date),
        ),
        announcement: `رویداد تازه برای ${dayLabel(
          date,
          displayFieldsOf($.props.preferences).digits,
        )}: ${title}`,
        dirtyEventIds: [...$.model.dirtyEventIds, eventId],
      }),

    FailedCreateCalendarEvent: ($, { message }) =>
      $.evolve({
        isEventBusy: false,
        maybePageError: Option.some(message),
      }),

    OpenedEventEditor: ($, { occurrence }) =>
      $.evolve({
        maybeEditingEvent: Option.some({
          occurrence,
          draft: draftFromOccurrence(occurrence),
        }),
        maybePendingScope: Option.none(),
        maybeEditorError: Option.none(),
      }),

    ClosedEventEditor: $ =>
      $.evolve({
        maybeEditingEvent: Option.none(),
        maybePendingScope: Option.none(),
        maybeEditorError: Option.none(),
      }),

    UpdatedEventEditorTitle: ($, { value }) =>
      $.set(withDraftPatch($.model, { title: value })),

    ToggledEventEditorAllDay: ($, { allDay }) =>
      $.set(withDraftPatch($.model, { allDay })),

    SubmittedEventEditor: $ => {
      const maybeEditor = $.model.maybeEditingEvent

      if (Option.isNone(maybeEditor)) {
        return $.model
      }

      const editor = maybeEditor.value
      const title = editor.draft.title.trim()
      const draft = { ...editor.draft, title }
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (
        $.model.isEventBusy ||
        title === '' ||
        draft.date === '' ||
        Option.isNone(maybeSnapshot)
      ) {
        return $.model
      }

      const series = seriesRowOf(maybeSnapshot.value, editor.occurrence)

      if (Option.isNone(series)) {
        return $.set(editorError($.model, EVENT_MISSING_COPY))
      }

      if (series.value.recurrence !== null) {
        return $.evolve({
          maybePendingScope: Option.some({
            action: 'edit',
            occurrence: editor.occurrence,
            maybeDraft: Option.some(draft),
          }),
          eventScope: 'thisOccurrence',
          maybeEditorError: Option.none(),
        })
      }

      return $.evolve({
        isEventBusy: true,
        maybeEditorError: Option.none(),
      }).run(
        CommitCalendarEvent.make({
          occurrence: editor.occurrence,
          action: 'edit',
          scope: 'thisOccurrence',
          maybeDraft: Option.some(draft),
        }),
      )
    },

    ClickedToggleEventVisibility: $ => {
      const maybeEditor = $.model.maybeEditingEvent
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (Option.isNone(maybeEditor) || Option.isNone(maybeSnapshot)) {
        return $.model
      }

      const series = seriesRowOf(
        maybeSnapshot.value,
        maybeEditor.value.occurrence,
      )

      if (
        Option.isNone(series) ||
        !Option.contains(maybeSnapshot.value.maybeUserId, series.value.ownerId)
      ) {
        return $.model
      }

      return $.evolve({ maybeEditorError: Option.none() }).run(
        SetCalendarEventVisibility.make({
          eventId: maybeEditor.value.occurrence.id,
          visibility:
            series.value.visibility === 'shared' ? 'private' : 'shared',
        }),
      )
    },

    CompletedSetEventVisibility: ($, { visibility }) =>
      $.evolve({
        announcement:
          visibility === 'shared'
            ? 'رویداد با خانه به اشتراک گذاشته شد'
            : 'رویداد خصوصی شد',
        maybeEditorError: Option.none(),
      }),

    FailedSetEventVisibility: ($, { message }) =>
      $.evolve({ maybeEditorError: Option.some(message) }),

    ClickedDeleteEvent: $ => {
      const maybeEditor = $.model.maybeEditingEvent
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (Option.isNone(maybeEditor) || Option.isNone(maybeSnapshot)) {
        return $.model
      }

      const series = seriesRowOf(
        maybeSnapshot.value,
        maybeEditor.value.occurrence,
      )

      if (Option.isNone(series)) {
        return $.set(editorError($.model, EVENT_MISSING_COPY))
      }

      if (series.value.recurrence !== null) {
        return $.evolve({
          maybePendingScope: Option.some({
            action: 'delete',
            occurrence: maybeEditor.value.occurrence,
            maybeDraft: Option.none(),
          }),
          eventScope: 'thisOccurrence',
          maybeEditorError: Option.none(),
        })
      }

      return $.evolve({
        maybeConfirm: Option.some({
          kind: 'event' as const,
          occurrence: maybeEditor.value.occurrence,
        }),
      })
    },

    SelectedEventScope: ($, { scope }) => $.evolve({ eventScope: scope }),

    PressedConfirmEventScope: $ => {
      const maybePending = $.model.maybePendingScope
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (
        Option.isNone(maybePending) ||
        Option.isNone(maybeSnapshot) ||
        $.model.isEventBusy
      ) {
        return $.model
      }

      const pending = maybePending.value

      return $.evolve({
        isEventBusy: true,
        maybeEditorError: Option.none(),
      }).run(
        CommitCalendarEvent.make({
          occurrence: pending.occurrence,
          action: pending.action,
          scope: $.model.eventScope,
          maybeDraft: pending.maybeDraft,
        }),
      )
    },

    PressedCancelEventScope: $ =>
      $.evolve({
        maybePendingScope: Option.none(),
        maybeEditorError: Option.none(),
      }),

    CompletedCommitEventScope: (
      $,
      { action, scope, seriesId, maybeFollowingId, title },
    ) =>
      $.evolve({
        maybeEditingEvent: Option.none(),
        maybePendingScope: Option.none(),
        eventScope: 'thisOccurrence',
        isEventBusy: false,
        maybeEditorError: Option.none(),
        announcement: scopeAnnouncement(action, scope, title),
        dirtyEventIds: [
          ...$.model.dirtyEventIds,
          seriesId,
          ...Option.match(maybeFollowingId, {
            onNone: () => [],
            onSome: followingId => [followingId],
          }),
        ],
      }),

    FailedCommitEventScope: ($, { message }) =>
      $.set(editorError($.model, message)),

    UpdatedOccasionTitle: ($, { value }) => $.evolve({ occasionTitle: value }),

    ToggledOccasionYearly: ($, { yearly }) =>
      $.evolve({ occasionYearly: yearly }),

    SelectedOccasionAdvance: ($, { value }) =>
      $.evolve({ occasionAdvance: value, isAdvanceOpen: false }),

    RequestedOpenAdvance: $ => $.evolve({ isAdvanceOpen: true }),
    RequestedCloseAdvance: $ => $.evolve({ isAdvanceOpen: false }),

    SubmittedOccasion: $ => {
      const title = $.model.occasionTitle.trim()
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (
        title === '' ||
        $.model.occasionOriginDate === '' ||
        Option.isSome($.model.maybeOccasionBusy) ||
        Option.isNone(maybeSnapshot) ||
        maybeSnapshot.value.status !== 'ready'
      ) {
        return $.model
      }

      return $.evolve({
        maybeOccasionBusy: Option.some('save'),
        maybeOccasionError: Option.none(),
      }).run(
        SaveCalendarOccasion.make({
          maybeEditingId: $.model.occasionEditingId,
          title,
          originDate: $.model.occasionOriginDate,
          yearly: $.model.occasionYearly,
          maybeAdvanceDays: parsedAdvance($.model.occasionAdvance),
          timeZone: displayFieldsOf($.props.preferences).timeZone,
        }),
      )
    },

    ClickedEditOccasion: ($, { occasionId }) => {
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (Option.isNone(maybeSnapshot)) {
        return $.model
      }

      const maybeOccasion = Array.findFirst(
        maybeSnapshot.value.mirror.occasions,
        occasion => occasion.id === occasionId,
      )

      return Option.match(maybeOccasion, {
        onNone: () => $.model,
        onSome: occasion =>
          $.evolve({
            occasionFormOpen: true,
            occasionEditingId: Option.some(occasion.id),
            occasionTitle: occasion.title,
            occasionOriginDate: occasion.originDate,
            occasionYearly: occasion.yearly,
            occasionAdvance:
              occasion.advanceReminderDays === null
                ? ''
                : String(occasion.advanceReminderDays),
            maybeOccasionError: Option.none(),
          }),
      })
    },

    ClickedToggleOccasionVisibility: $ => {
      const maybeSnapshot = AsyncResult.value($.queries.mirror)
      const maybeEditingId = $.model.occasionEditingId

      if (Option.isNone(maybeSnapshot) || Option.isNone(maybeEditingId)) {
        return $.model
      }

      const maybeOccasion = Array.findFirst(
        maybeSnapshot.value.mirror.occasions,
        occasion => occasion.id === maybeEditingId.value,
      )

      return Option.match(maybeOccasion, {
        onNone: () => $.model,
        onSome: occasion =>
          Option.contains(maybeSnapshot.value.maybeUserId, occasion.ownerId)
            ? $.evolve({ maybeOccasionError: Option.none() }).run(
                SetCalendarOccasionVisibility.make({
                  occasionId: occasion.id,
                  visibility:
                    occasion.visibility === 'shared' ? 'private' : 'shared',
                }),
              )
            : $.model,
      })
    },

    CompletedSetOccasionVisibility: ($, { visibility }) =>
      $.evolve({
        occasionAnnouncement:
          visibility === 'shared'
            ? 'مناسبت با خانه به اشتراک گذاشته شد'
            : 'مناسبت خصوصی شد',
        maybeOccasionError: Option.none(),
      }),

    FailedSetOccasionVisibility: ($, { message }) =>
      $.evolve({ maybeOccasionError: Option.some(message) }),

    ClickedCancelOccasionEdit: $ =>
      $.evolve({
        occasionFormOpen: false,
        occasionEditingId: Option.none(),
        occasionTitle: '',
        occasionOriginDate: todayIn(
          displayFieldsOf($.props.preferences).timeZone,
          new Date($.model.now),
        ),
        occasionYearly: true,
        occasionAdvance: '7',
        maybeOccasionError: Option.none(),
      }),

    CompletedSaveOccasion: ($, { title, isEdit }) =>
      $.evolve({
        occasionFormOpen: false,
        occasionEditingId: Option.none(),
        occasionTitle: '',
        occasionOriginDate: todayIn(
          displayFieldsOf($.props.preferences).timeZone,
          new Date($.model.now),
        ),
        occasionYearly: true,
        occasionAdvance: '7',
        maybeOccasionBusy: Option.none(),
        maybeOccasionError: Option.none(),
        occasionAnnouncement: isEdit
          ? `مناسبت «${title}» ویرایش شد`
          : `مناسبت «${title}» افزوده شد`,
      }),

    FailedSaveOccasion: ($, { message }) =>
      $.evolve({
        maybeOccasionBusy: Option.none(),
        maybeOccasionError: Option.some(message),
      }),

    ClickedDeleteOccasion: ($, { occasionId, title }) => {
      if (Option.isSome($.model.maybeOccasionBusy)) {
        return $.model
      }

      return $.evolve({
        maybeConfirm: Option.some({
          kind: 'occasion' as const,
          occasionId,
          title,
        }),
      })
    },

    ClickedPrepareOccasion: ($, { occasionId }) => {
      const maybeSnapshot = AsyncResult.value($.queries.mirror)

      if (
        Option.isSome($.model.maybeOccasionBusy) ||
        Option.isNone(maybeSnapshot)
      ) {
        return $.model
      }

      const maybeOccasion = Array.findFirst(
        maybeSnapshot.value.mirror.occasions,
        occasion => occasion.id === occasionId,
      )

      return Option.match(maybeOccasion, {
        onNone: () => $.model,
        onSome: occasion =>
          $.evolve({
            maybeOccasionBusy: Option.some(`prepare:${occasionId}`),
            maybeOccasionError: Option.none(),
          }).run(
            PrepareCalendarOccasion.make({
              occasion,
              today: todayIn(
                displayFieldsOf($.props.preferences).timeZone,
                new Date($.model.now),
              ),
            }),
          ),
      })
    },

    CompletedPrepareOccasion: ($, { title, created }) =>
      $.evolve({
        maybeOccasionBusy: Option.none(),
        maybeOccasionError: Option.none(),
        occasionAnnouncement: created
          ? `کار آماده‌سازی برای «${title}» ساخته شد`
          : `کار آماده‌سازی «${title}» از قبل ساخته شده است`,
      }),

    FailedPrepareOccasion: ($, { noUpcomingOccurrence, message }) =>
      $.evolve({
        maybeOccasionBusy: Option.none(),
        maybeOccasionError: Option.some(
          noUpcomingOccurrence
            ? 'برای این مناسبت تاریخ بعدی وجود ندارد'
            : message,
        ),
      }),

    CompletedDeleteOccasion: ($, { occasionId, title }) => {
      const isEditingDeleted = Option.contains(
        $.model.occasionEditingId,
        occasionId,
      )

      return $.evolve({
        maybeOccasionBusy: Option.none(),
        occasionAnnouncement: `مناسبت «${title}» حذف شد`,
        maybeConfirm: closedConfirm(),
        occasionEditingId: isEditingDeleted
          ? Option.none()
          : $.model.occasionEditingId,
        occasionTitle: isEditingDeleted ? '' : $.model.occasionTitle,
        occasionOriginDate: isEditingDeleted
          ? todayIn(
              displayFieldsOf($.props.preferences).timeZone,
              new Date($.model.now),
            )
          : $.model.occasionOriginDate,
        occasionYearly: isEditingDeleted ? true : $.model.occasionYearly,
        occasionAdvance: isEditingDeleted ? '7' : $.model.occasionAdvance,
      })
    },

    FailedDeleteOccasion: ($, { message }) =>
      $.evolve({
        maybeOccasionBusy: Option.none(),
        maybeOccasionError: Option.some(message),
      }),

    RequestedCloseConfirm: $ => $.evolve({ maybeConfirm: Option.none() }),

    ConfirmedDelete: $ =>
      Option.match($.model.maybeConfirm, {
        onNone: () => $.model,
        onSome: target => {
          if (target.kind === 'occasion') {
            return $.evolve({
              maybeConfirm: Option.none(),
              maybeOccasionBusy: Option.some(`delete:${target.occasionId}`),
              maybeOccasionError: Option.none(),
            }).run(
              DeleteCalendarOccasion.make({
                occasionId: target.occasionId,
                title: target.title,
              }),
            )
          }

          const maybeSnapshot = AsyncResult.value($.queries.mirror)

          if (Option.isNone(maybeSnapshot)) {
            return $.evolve({ maybeConfirm: Option.none() })
          }

          return $.evolve({
            maybeConfirm: Option.none(),
            isEventBusy: true,
            maybeEditorError: Option.none(),
          }).run(
            CommitCalendarEvent.make({
              occurrence: target.occurrence,
              action: 'delete',
              scope: 'thisOccurrence',
              maybeDraft: Option.none(),
            }),
          )
        },
      }),

    OpenedPicker: ($, { target, mode }) =>
      $.evolve({ picker: { open: true, target, mode } }),

    PickedPickerValue: ($, { value }) =>
      $.set({
        ...applyPickerValue($.model, $.model.picker.target, value),
        picker: closedPicker($.model),
      }),

    ClearedPickerValue: $ =>
      $.set({
        ...applyPickerValue($.model, $.model.picker.target, ''),
        picker: closedPicker($.model),
      }),

    RequestedClosePicker: $ => $.evolve({ picker: closedPicker($.model) }),
  },

  subscriptions: () => [calendarClock],

  head: () => [Head.title('تقویم | تالی')],

  view: (h, model) => {
    const loading = () =>
      h.p
        .attr('role', 'status')
        .class(
          'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
        )
        .children(
          h.span.class('spinner spinner-sm'),
          'در حال خواندن حافظه‌ی محلی…',
        )

    const failed = () =>
      h.p
        .attr('role', 'alert')
        .class('notice notice-error text-sm leading-7')
        .children('حافظه‌ی محلی باز نشد.')

    return AsyncResult.match(h.queries.mirror, {
      onInitial: loading,
      onFailure: failed,
      onSuccess: ({ value }) => {
        if (value.status === 'failed') return failed()

        // Avoid painting an empty week or the Unix epoch before both the
        // local agenda and the household clock are available.
        if (value.status !== 'ready' || model.now === 0) return loading()

        const fetchState = fetchStateOf(
          value.isOnline,
          model.view === 'week' ? h.queries.week : h.queries.month,
        )

        return pageBody(
          h,
          model,
          value,
          displayFieldsOf(h.props.preferences),
          AsyncResult.value(h.queries.week),
          AsyncResult.value(h.queries.month),
          fetchState,
          h.props,
        )
      },
    })
  },
})

export const CalendarPage = CalendarPageNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    CalendarWeekQuery.layer,
    CalendarMonthQuery.layer,
    CreateCalendarTask.layer,
    CompleteCalendarTask.layer,
    PrioritizeCalendarTask.layer,
    MoveCalendarTask.layer,
    CreateCalendarEvent.layer,
    SetCalendarEventVisibility.layer,
    SetCalendarOccasionVisibility.layer,
    CommitCalendarEvent.layer,
    SaveCalendarOccasion.layer,
    DeleteCalendarOccasion.layer,
    PrepareCalendarOccasion.layer,
  ]),
)
