import { Array, Clock, Effect, Option, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  Command,
  Component,
  Head,
  Query,
  Subscription,
  UiSchema,
  type View,
} from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'
import {
  Checkbox,
  Dialog,
  Field,
  Form,
  Menu,
  NumberField,
  RadioGroup,
  Select,
  Switch,
  ToggleGroup,
} from 'effect/ui/kit'

import { localDateIn, localizeDigits, uuidV7 } from '@tali/domain'
import type { HabitEntryStatus } from '@tali/domain'

import {
  DEFAULT_HABIT_COLOR,
  DEFAULT_HABIT_ICON,
  HABIT_COLORS,
  HabitFrequency,
  habitBadgeLabel,
  habitEntryOn,
  habitFrequencyDraft,
  habitFrequencyLabel,
  habitIconChoices,
  habitStatsFor,
  habitStatusIcon,
  habitStatusLabel,
  HabitFrequencyMode,
} from '../../habits-model'
import { createEventInMirror } from '../../lib/event-writes'
import { habitEntryStatusOf, tapHabitEntry } from '../../lib/habit-log'
import { createHabitInMirror } from '../../lib/habit-writes'
import {
  createNoteInMirror,
  saveNoteContentInMirror,
} from '../../lib/note-writes'
import {
  ADVANCE_OPTIONS,
  createOccasionInMirror,
  formatOccasionDate,
  upcomingOccasions,
} from '../../lib/occasion-writes'
import {
  completeTaskInMirror,
  createTaskInMirror,
  moveTaskInMirror,
  undoTaskInMirror,
  updateTaskInMirror,
} from '../../lib/task-writes'
import { TodayReadModel, fetchToday } from '../../lib/today-api'
import { listSummaries } from '../../lists-model'
import { PRIORITY_OPTIONS } from '../../page/tasks-model'
import {
  HabitWindow,
  SECTION_TITLES,
  boundsFor,
  dueLabel,
  formatTodayHeading,
  isOverdue,
  nextTimedTask,
  orderedTasks,
  sectionOrderOf,
  shiftLocalDate,
  taskCountForDay,
  tasksForDay,
  timeLabel,
  todayView,
  weekDaysFor,
  type DashboardSection,
  type WeekDay,
} from '../../page/today-model'
import {
  type DisplayFields,
  Preferences,
  displayFieldsOf,
} from '../../preferences-model'
import { MirrorQuery, Sync, type SyncSnapshot } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { classNames } from '../ui/class-names'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { textAreaField, textField } from '../ui/field'
import {
  calendarIcon,
  checkIcon,
  chevronDownIcon,
  chevronLeftIcon,
  closeIcon,
  habitsIcon,
  moreIcon,
  notesIcon,
  plusIcon,
  sparklesIcon,
  tasksIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import {
  JalaliPicker,
  pickerDisplayValue,
  pickerTrigger,
  type PickerMode,
} from '../ui/picker'
/**
 * The `/today` dashboard, its day board and the floating create overlay,
 * ported to Effect UI.
 *
 * The whole screen paints from the one `MirrorQuery` snapshot, so it is
 * complete offline and updates as soon as a local write commits. The `GET
 * /today` read model stays a `Query` (with a stale time) and is overlaid on the
 * mirror through `todayView` for the current day only; a selected day is
 * mirror-only. Preferences supply the household zone, week start and digits,
 * and the saved section order.
 *
 * The page is built around the work itself: the week strip changes the day,
 * the quick-add box creates on Enter without a dialog, each row expands into
 * its due/priority editor, and completing a task leaves an undo bar. Every
 * write is a page-local `Command.Service` over `Sync.write` and the
 * framework-free helpers in `lib/*-writes.ts`; the floating `+` still opens a
 * kit `Menu` of full create forms, and the shared `JalaliPicker` supplies every
 * date and time field.
 */

// ── Server read ───────────────────────────────────────────────────────────

/**
 * One `GET /today` answer: the read model, optional so a failure falls back to
 * the mirror, and when the request left. A write the sync engine saw
 * acknowledged after that instant may be missing from the model.
 */
export const TodayServerRead = Schema.Struct({
  requestedAt: Schema.Finite,
  maybeModel: Schema.Option(TodayReadModel),
})

export type TodayServerRead = typeof TodayServerRead.Type

export class TodayServerQuery extends Query.Service<TodayServerQuery>()(
  'today/Server',
  {
    success: TodayServerRead,
    staleTime: 30_000,
  },
) {
  static readonly layer = this.toLayer(() =>
    Effect.gen(function* () {
      const requestedAt = yield* Clock.currentTimeMillis
      const result = yield* fetchToday(Option.none())

      return {
        requestedAt,
        maybeModel:
          result.ok && !result.notModified
            ? Option.some(result.model)
            : Option.none(),
      }
    }),
  )
}

/**
 * The server model when it already holds every write this device saw
 * acknowledged. A write made on Tasks and acked before this read was requested
 * would otherwise come back undone from the 30-second cache; until a newer
 * read arrives the mirror, which has the write, paints the day.
 */
export const currentServerRead = (
  server: AsyncResult.AsyncResult<TodayServerRead, never>,
  snapshot: SyncSnapshot,
): Option.Option<TodayReadModel> =>
  AsyncResult.match(server, {
    onInitial: () => Option.none(),
    onFailure: () => Option.none(),
    onSuccess: ({ value }) =>
      value.requestedAt >= snapshot.ackedAt ? value.maybeModel : Option.none(),
  })

/** Fetches `/today` again after the sync engine acked writes it may lack. */
export class RefreshTodayServer extends Command.Service<RefreshTodayServer>()(
  'today/RefreshServer',
  { invalidates: () => [TodayServerQuery] },
) {
  static readonly layer = this.toLayer(() => Effect.void)
}

const isServerBehind = (
  server: AsyncResult.AsyncResult<TodayServerRead, never>,
  mirror: AsyncResult.AsyncResult<SyncSnapshot, never>,
): boolean =>
  AsyncResult.isSuccess(server) &&
  !server.waiting &&
  AsyncResult.isSuccess(mirror) &&
  server.value.requestedAt < mirror.value.ackedAt

// ── Drafts and pickers ────────────────────────────────────────────────────

const TaskPriority = Schema.Literals(['high', 'medium', 'low'])

type TaskPriority = typeof TaskPriority.Type

export const CreateKind = Schema.Literals([
  'task',
  'habit',
  'event',
  'occasion',
  'note',
])

export type CreateKind = typeof CreateKind.Type

const PickerField = Schema.Literals([
  'taskDue',
  'quickDue',
  'taskDueEdit',
  'habitReminder',
  'eventDate',
  'eventStart',
  'eventEnd',
  'occasionOrigin',
])

type PickerField = typeof PickerField.Type

const PickerState = Schema.Struct({
  field: PickerField,
  value: Schema.String,
})

type PickerState = typeof PickerState.Type

const SelectName = Schema.Literals(['priority', 'project', 'advance'])

type SelectName = typeof SelectName.Type

const TaskDraft = Schema.Struct({
  title: Schema.String,
  dueDate: Schema.Option(Schema.String),
  priority: TaskPriority,
  projectId: Schema.Option(Schema.String),
})

type TaskDraft = typeof TaskDraft.Type

const HabitDraft = Schema.Struct({
  title: Schema.String,
  description: Schema.String,
  mode: HabitFrequencyMode,
  weekdays: Schema.Array(Schema.Int),
  timesPerWeek: Schema.Int,
  hasReminder: Schema.Boolean,
  reminderTime: Schema.Option(Schema.String),
  icon: Schema.String,
  color: Schema.String,
})

type HabitDraft = typeof HabitDraft.Type

const EventDraft = Schema.Struct({
  title: Schema.String,
  date: Schema.Option(Schema.String),
  allDay: Schema.Boolean,
  startTime: Schema.Option(Schema.String),
  endTime: Schema.Option(Schema.String),
})

type EventDraft = typeof EventDraft.Type

const OccasionDraft = Schema.Struct({
  title: Schema.String,
  originDate: Schema.Option(Schema.String),
  advance: Schema.String,
  yearly: Schema.Boolean,
})

type OccasionDraft = typeof OccasionDraft.Type

const NoteDraft = Schema.Struct({
  title: Schema.String,
  text: Schema.String,
})

type NoteDraft = typeof NoteDraft.Type

const UndoState = Schema.Struct({
  taskId: Schema.String,
  title: Schema.String,
  startedAt: Schema.Option(Schema.String),
})

type UndoState = typeof UndoState.Type

/** The fields a row edit may touch; absent means "leave it alone". */
type TaskPatchDraft = {
  priority?: TaskPriority
  dueDate?: string | null
}

const TodayModel = Schema.Struct({
  now: Schema.Finite,
  isMenuOpen: Schema.Boolean,
  maybeKind: Schema.Option(CreateKind),
  maybeBusyHabitId: Schema.Option(Schema.String),
  habitWindow: HabitWindow,
  isSaving: Schema.Boolean,
  maybeError: Schema.Option(Schema.String),
  announcement: Schema.String,
  maybePicker: Schema.Option(PickerState),
  maybeOpenSelect: Schema.Option(SelectName),
  /** The day the dashboard shows; `none` follows today across midnight. */
  maybeSelectedDay: Schema.Option(Schema.String),
  /** The day view's groups, collapsed until the user opens them. */
  isLateOpen: Schema.Boolean,
  isDoneOpen: Schema.Boolean,
  maybeEditTask: Schema.Option(Schema.String),
  maybeFocusedTask: Schema.Option(Schema.String),
  maybeHabitMenu: Schema.Option(Schema.String),
  maybeUndo: Schema.Option(UndoState),
  quickKind: CreateKind,
  quickText: Schema.String,
  quickDue: Schema.Option(Schema.String),
  task: TaskDraft,
  habit: HabitDraft,
  event: EventDraft,
  occasion: OccasionDraft,
  note: NoteDraft,
})

export type TodayModel = typeof TodayModel.Type

const initialTaskDraft = (): TaskDraft => ({
  title: '',
  dueDate: Option.none(),
  priority: 'medium',
  projectId: Option.none(),
})

const initialHabitDraft = (): HabitDraft => ({
  title: '',
  description: '',
  mode: 'daily',
  weekdays: [6, 1, 3],
  timesPerWeek: 3,
  hasReminder: false,
  reminderTime: Option.none(),
  icon: DEFAULT_HABIT_ICON,
  color: DEFAULT_HABIT_COLOR,
})

const initialEventDraft = (): EventDraft => ({
  title: '',
  date: Option.none(),
  allDay: false,
  startTime: Option.some('09:00'),
  endTime: Option.some('10:00'),
})

const initialOccasionDraft = (): OccasionDraft => ({
  title: '',
  originDate: Option.none(),
  advance: '',
  yearly: true,
})

const initialNoteDraft = (): NoteDraft => ({ title: '', text: '' })

// ── Messages and commands ─────────────────────────────────────────────────

export const TodayMessage = UiSchema.TaggedEnum({
  TickedClock: { now: Schema.Finite },
  ChangedReads: {},
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  PickedCreateKind: { kind: CreateKind },
  RequestedCloseCreate: {},
  RequestedOpenPicker: { field: PickerField, value: Schema.String },
  RequestedClosePicker: {},
  PickedPickerValue: { value: Schema.String },
  ClearedPickerValue: {},
  RequestedOpenSelect: { select: SelectName },
  RequestedCloseSelect: {},
  UpdatedTaskTitle: { value: Schema.String },
  PickedTaskPriority: { priority: TaskPriority },
  PickedTaskProject: { projectId: Schema.String },
  UpdatedHabitTitle: { value: Schema.String },
  UpdatedHabitDescription: { value: Schema.String },
  PickedHabitMode: { mode: HabitFrequencyMode },
  ToggledHabitWeekdays: { days: Schema.Array(Schema.Int) },
  PickedHabitTimes: { value: Schema.Int },
  ToggledHabitReminder: { enabled: Schema.Boolean },
  PickedHabitIcon: { icon: Schema.String },
  PickedHabitColor: { color: Schema.String },
  UpdatedEventTitle: { value: Schema.String },
  ToggledEventAllDay: { allDay: Schema.Boolean },
  UpdatedOccasionTitle: { value: Schema.String },
  PickedOccasionAdvance: { advance: Schema.String },
  ToggledOccasionYearly: { yearly: Schema.Boolean },
  UpdatedNoteTitle: { value: Schema.String },
  UpdatedNoteText: { value: Schema.String },
  SubmittedCreate: {},
  CompletedCreate: { kind: CreateKind, label: Schema.String },
  FailedCreate: { message: Schema.String },
  SelectedHabitWindow: { window: HabitWindow },
  SelectedDay: { date: Schema.String },
  ClickedToday: {},
  PressedShortcut: { key: Schema.String },
  FocusedTask: { taskId: Schema.String },
  UpdatedQuickText: { value: Schema.String },
  PickedQuickKind: { kind: CreateKind },
  ClickedQuickDue: { value: Schema.NullOr(Schema.String) },
  SubmittedQuickAdd: {},
  ToggledTaskEditor: { taskId: Schema.String },
  ClickedTaskDue: {
    taskId: Schema.String,
    dueDate: Schema.NullOr(Schema.String),
  },
  ClickedTaskPriority: { taskId: Schema.String, priority: TaskPriority },
  CompletedUpdateTask: {},
  FailedUpdateTask: { message: Schema.String },
  ToggledLateGroup: {},
  ToggledDoneGroup: {},
  RequestedOpenHabitMenu: { habitId: Schema.String },
  RequestedCloseHabitMenu: {},
  PickedHabitStatus: {
    habitId: Schema.String,
    title: Schema.String,
    status: Schema.Literals(['done', 'partial', 'missed']),
  },
  ClickedCompleteTask: {
    taskId: Schema.String,
    title: Schema.String,
    startedAt: Schema.Option(Schema.String),
  },
  CompletedCompleteTask: {
    taskId: Schema.String,
    title: Schema.String,
    startedAt: Schema.Option(Schema.String),
  },
  FailedCompleteTask: { message: Schema.String },
  ClickedUndoComplete: {
    taskId: Schema.String,
    title: Schema.String,
    startedAt: Schema.Option(Schema.String),
  },
  CompletedUndoComplete: { title: Schema.String },
  FailedUndoComplete: { message: Schema.String },
  DismissedUndo: {},
  ClickedMoveToTomorrow: { taskId: Schema.String, title: Schema.String },
  CompletedMoveToTomorrow: { taskId: Schema.String, title: Schema.String },
  FailedMoveToTomorrow: { message: Schema.String },
  ClickedHabit: { habitId: Schema.String, title: Schema.String },
  CompletedTapHabit: {
    habitId: Schema.String,
    title: Schema.String,
    status: Schema.Literals(['done', 'partial', 'missed']),
  },
  FailedTapHabit: { message: Schema.String },
})

export type TodayMessage = typeof TodayMessage.Type

export class CompleteTask extends Command.Service<CompleteTask>()(
  'today/CompleteTask',
  {
    args: {
      taskId: Schema.String,
      title: Schema.String,
      startedAt: Schema.Option(Schema.String),
    },
    success: TodayMessage,
    invalidates: () => [TodayServerQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        taskId,
        title,
        startedAt,
      }: {
        readonly taskId: string
        readonly title: string
        readonly startedAt: Option.Option<string>
      }) =>
        sync
          .write((store, now) => completeTaskInMirror(store, taskId, now))
          .pipe(
            Effect.match({
              onSuccess: () =>
                TodayMessage.CompletedCompleteTask({
                  taskId,
                  title,
                  startedAt,
                }),
              onFailure: error =>
                TodayMessage.FailedCompleteTask({ message: error.message }),
            }),
          )
    }),
  )
}

/** Put a completed task back, so a mis-tap never costs a task. */
export class UndoCompleteTask extends Command.Service<UndoCompleteTask>()(
  'today/UndoCompleteTask',
  {
    args: {
      taskId: Schema.String,
      title: Schema.String,
      startedAt: Schema.Option(Schema.String),
    },
    success: TodayMessage,
    invalidates: () => [TodayServerQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        taskId,
        title,
        startedAt,
      }: {
        readonly taskId: string
        readonly title: string
        readonly startedAt: Option.Option<string>
      }) =>
        sync
          .write((store, now) =>
            undoTaskInMirror(
              store,
              { id: taskId, startedAt: Option.getOrNull(startedAt) },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () => TodayMessage.CompletedUndoComplete({ title }),
              onFailure: error =>
                TodayMessage.FailedUndoComplete({ message: error.message }),
            }),
          )
    }),
  )
}

/** Edit one task from its expanded row (due date, priority). */
export class UpdateTaskDetails extends Command.Service<UpdateTaskDetails>()(
  'today/UpdateTaskDetails',
  {
    args: {
      taskId: Schema.String,
      priority: Schema.optional(TaskPriority),
      dueDate: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: TodayMessage,
    invalidates: () => [TodayServerQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly taskId: string
        readonly priority?: TaskPriority | undefined
        readonly dueDate?: string | null | undefined
      }) => {
        const patch: TaskPatchDraft = {}

        if (draft.priority !== undefined) {
          patch.priority = draft.priority
        }

        if (draft.dueDate !== undefined) {
          patch.dueDate = draft.dueDate
        }

        return sync
          .write((store, now) =>
            updateTaskInMirror(store, draft.taskId, patch, now),
          )
          .pipe(
            Effect.match({
              onSuccess: () => TodayMessage.CompletedUpdateTask(),
              onFailure: error =>
                TodayMessage.FailedUpdateTask({ message: error.message }),
            }),
          )
      }
    }),
  )
}

export class MoveToTomorrow extends Command.Service<MoveToTomorrow>()(
  'today/MoveToTomorrow',
  {
    args: {
      taskId: Schema.String,
      title: Schema.String,
      tomorrow: Schema.String,
      timeZone: Schema.String,
    },
    success: TodayMessage,
    invalidates: () => [TodayServerQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly taskId: string
        readonly title: string
        readonly tomorrow: string
        readonly timeZone: string
      }) =>
        sync
          .write((store, now) =>
            moveTaskInMirror(
              store,
              draft.taskId,
              draft.tomorrow,
              draft.timeZone,
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                TodayMessage.CompletedMoveToTomorrow({
                  taskId: draft.taskId,
                  title: draft.title,
                }),
              onFailure: error =>
                TodayMessage.FailedMoveToTomorrow({ message: error.message }),
            }),
          )
    }),
  )
}

export class TapHabit extends Command.Service<TapHabit>()('today/TapHabit', {
  args: {
    habitId: Schema.String,
    title: Schema.String,
    localDate: Schema.String,
    timeZone: Schema.String,
    status: Schema.Literals(['done', 'partial', 'missed']),
  },
  success: TodayMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly habitId: string
        readonly title: string
        readonly localDate: string
        readonly timeZone: string
        readonly status: HabitEntryStatus
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          const record = yield* sync.write((store, instant) =>
            tapHabitEntry(store, {
              habitId: draft.habitId,
              localDate: draft.localDate,
              timeZone: draft.timeZone,
              status: draft.status,
              id: uuidV7(now),
              now: instant,
            }),
          )

          const status = habitEntryStatusOf(record) ?? 'done'

          return TodayMessage.CompletedTapHabit({
            habitId: draft.habitId,
            title: draft.title,
            status,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              TodayMessage.FailedTapHabit({ message: error.message }),
          }),
        )
    }),
  )
}

export class CreateTask extends Command.Service<CreateTask>()(
  'today/CreateTask',
  {
    args: {
      title: Schema.String,
      dueDate: Schema.Option(Schema.String),
      priority: TaskPriority,
      projectId: Schema.Option(Schema.String),
      timeZone: Schema.String,
    },
    success: TodayMessage,
    invalidates: () => [TodayServerQuery],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly dueDate: Option.Option<string>
        readonly priority: TaskPriority
        readonly projectId: Option.Option<string>
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          yield* sync.write((store, instant) =>
            createTaskInMirror(
              store,
              {
                title: draft.title,
                dueDate: Option.getOrNull(draft.dueDate),
                priority: draft.priority,
                projectId: Option.getOrNull(draft.projectId),
                tagIds: [],
                timeZone: draft.timeZone,
              },
              uuidV7(now),
              instant,
            ),
          )

          return TodayMessage.CompletedCreate({
            kind: 'task',
            label: draft.title.trim(),
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              TodayMessage.FailedCreate({ message: error.message }),
          }),
        )
    }),
  )
}

export class CreateHabit extends Command.Service<CreateHabit>()(
  'today/CreateHabit',
  {
    args: {
      title: Schema.String,
      description: Schema.String,
      mode: HabitFrequencyMode,
      weekdays: Schema.Array(Schema.Int),
      timesPerWeek: Schema.Int,
      reminderTime: Schema.Option(Schema.String),
      icon: Schema.String,
      color: Schema.String,
      timeZone: Schema.String,
    },
    success: TodayMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly description: string
        readonly mode: HabitFrequencyMode
        readonly weekdays: ReadonlyArray<number>
        readonly timesPerWeek: number
        readonly reminderTime: Option.Option<string>
        readonly icon: string
        readonly color: string
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const description = draft.description.trim()

          yield* sync.write((store, instant) =>
            createHabitInMirror(
              store,
              {
                title: draft.title,
                description: description === '' ? null : description,
                icon: draft.icon,
                color: draft.color,
                frequency: habitFrequencyDraft(
                  draft.mode,
                  draft.weekdays,
                  draft.timesPerWeek,
                ),
                reminderTime: Option.getOrNull(draft.reminderTime),
                timeZone: draft.timeZone,
              },
              uuidV7(now),
              instant,
            ),
          )

          return TodayMessage.CompletedCreate({
            kind: 'habit',
            label: draft.title.trim(),
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              TodayMessage.FailedCreate({ message: error.message }),
          }),
        )
    }),
  )
}

export class CreateEvent extends Command.Service<CreateEvent>()(
  'today/CreateEvent',
  {
    args: {
      title: Schema.String,
      date: Schema.String,
      allDay: Schema.Boolean,
      startTime: Schema.String,
      endTime: Schema.String,
      timeZone: Schema.String,
    },
    success: TodayMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly date: string
        readonly allDay: boolean
        readonly startTime: string
        readonly endTime: string
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          yield* sync.write((store, instant) =>
            createEventInMirror(
              store,
              {
                title: draft.title,
                date: draft.date,
                allDay: draft.allDay,
                startTime: draft.startTime,
                endTime: draft.endTime,
                timeZone: draft.timeZone,
              },
              uuidV7(now),
              instant,
            ),
          )

          return TodayMessage.CompletedCreate({
            kind: 'event',
            label: draft.title.trim(),
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              TodayMessage.FailedCreate({ message: error.message }),
          }),
        )
    }),
  )
}

export class CreateOccasion extends Command.Service<CreateOccasion>()(
  'today/CreateOccasion',
  {
    args: {
      title: Schema.String,
      originDate: Schema.String,
      timeZone: Schema.String,
      yearly: Schema.Boolean,
      advanceReminderDays: Schema.Option(Schema.Int),
    },
    success: TodayMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly originDate: string
        readonly timeZone: string
        readonly yearly: boolean
        readonly advanceReminderDays: Option.Option<number>
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          yield* sync.write((store, instant) =>
            createOccasionInMirror(
              store,
              {
                title: draft.title,
                originDate: draft.originDate,
                timeZone: draft.timeZone,
                yearly: draft.yearly,
                advanceReminderDays: Option.getOrNull(
                  draft.advanceReminderDays,
                ),
              },
              uuidV7(now),
              instant,
            ),
          )

          return TodayMessage.CompletedCreate({
            kind: 'occasion',
            label: draft.title.trim(),
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              TodayMessage.FailedCreate({ message: error.message }),
          }),
        )
    }),
  )
}

export class CreateNote extends Command.Service<CreateNote>()(
  'today/CreateNote',
  {
    args: { title: Schema.String, text: Schema.String },
    success: TodayMessage,
    invalidates: () => [TodayServerQuery],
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
          const now = yield* Clock.currentTimeMillis
          const trimmedTitle = title.trim()

          yield* sync.write(async (store, instant) => {
            const noteId = uuidV7(now)

            await createNoteInMirror(store, noteId, instant)

            if (trimmedTitle !== '' || text.trim() !== '') {
              await saveNoteContentInMirror(
                store,
                noteId,
                { title: trimmedTitle, text },
                instant,
              )
            }

            return noteId
          })

          return TodayMessage.CompletedCreate({
            kind: 'note',
            label: trimmedTitle === '' ? 'یادداشت تازه' : trimmedTitle,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              TodayMessage.FailedCreate({ message: error.message }),
          }),
        )
    }),
  )
}

// ── Presentation constants and helpers ────────────────────────────────────

const CREATE_KINDS: ReadonlyArray<CreateKind> = [
  'task',
  'habit',
  'event',
  'occasion',
  'note',
]

const KIND_LABELS: Readonly<Record<CreateKind, string>> = {
  task: 'کار تازه',
  habit: 'عادت تازه',
  event: 'رویداد تازه',
  occasion: 'مناسبت تازه',
  note: 'یادداشت تازه',
}

const KIND_DESCRIPTIONS: Readonly<Record<CreateKind, string>> = {
  task: 'عنوان، موعد، اولویت، پروژه و برچسب‌ها را یک‌جا ثبت کنید.',
  habit: 'عادت را با بسامد، یادآور، نشان و رنگ بسازید.',
  event: 'رویداد امروز را با ساعت شروع و پایان اضافه کنید.',
  occasion: 'تولد یا سالگردی که هر سال در تقویم تکرار می‌شود.',
  note: 'یادداشت را همین‌جا بنویسید تا در دفتر یادداشت‌ها ذخیره شود.',
}

const isCreateKind = (value: string): value is CreateKind =>
  value === 'task' ||
  value === 'habit' ||
  value === 'event' ||
  value === 'occasion' ||
  value === 'note'

const asString = Schema.decodeUnknownOption(Schema.String)

const decodeFrequencyMode = Schema.decodeUnknownOption(HabitFrequencyMode)

const CREATE_ITEMS = CREATE_KINDS.map(kind => ({
  value: kind,
  label: KIND_LABELS[kind],
}))

const kindIcon = (h: Html.H<TodayMessage>, kind: CreateKind) => {
  if (kind === 'task') {
    return tasksIcon(h, 'size-4')
  }

  if (kind === 'habit') {
    return habitsIcon(h, 'size-4')
  }

  if (kind === 'event') {
    return calendarIcon(h, 'size-4')
  }

  if (kind === 'occasion') {
    return sparklesIcon(h, 'size-4')
  }

  return notesIcon(h, 'size-4')
}

const PICKER_MODES: Readonly<Record<PickerField, PickerMode>> = {
  taskDue: 'date',
  quickDue: 'date',
  taskDueEdit: 'date',
  habitReminder: 'time',
  eventDate: 'date',
  eventStart: 'time',
  eventEnd: 'time',
  occasionOrigin: 'date',
}

const PICKER_TITLES: Readonly<Record<PickerField, string>> = {
  taskDue: 'انتخاب تاریخ موعد',
  quickDue: 'انتخاب تاریخ',
  taskDueEdit: 'انتخاب تاریخ موعد',
  habitReminder: 'انتخاب ساعت یادآوری',
  eventDate: 'انتخاب تاریخ رویداد',
  eventStart: 'انتخاب ساعت شروع',
  eventEnd: 'انتخاب ساعت پایان',
  occasionOrigin: 'انتخاب تاریخ شروع',
}

const todayOf = (now: number, timeZone: string): string =>
  localDateIn(new Date(now).toISOString(), timeZone)

const displayOf = (preferences: Preferences): DisplayFields =>
  displayFieldsOf(preferences)

const sectionOrderFor = (
  preferences: Preferences,
): ReadonlyArray<DashboardSection> =>
  sectionOrderOf(preferences.dashboardSectionOrder)

const PICKER_WRITERS: Readonly<
  Record<PickerField, (model: TodayModel, value: string) => TodayModel>
> = {
  taskDue: (model, value) => ({
    ...model,
    task: {
      ...model.task,
      dueDate: value === '' ? Option.none() : Option.some(value),
    },
  }),
  quickDue: (model, value) => ({
    ...model,
    quickDue: value === '' ? Option.none() : Option.some(value),
  }),
  // The per-task due picker writes through a Command, not the draft.
  taskDueEdit: model => model,
  habitReminder: (model, value) => ({
    ...model,
    habit: {
      ...model.habit,
      reminderTime: value === '' ? Option.none() : Option.some(value),
    },
  }),
  eventDate: (model, value) => ({
    ...model,
    event: {
      ...model.event,
      date: value === '' ? Option.none() : Option.some(value),
    },
  }),
  eventStart: (model, value) => ({
    ...model,
    event: {
      ...model.event,
      startTime: value === '' ? Option.none() : Option.some(value),
    },
  }),
  eventEnd: (model, value) => ({
    ...model,
    event: {
      ...model.event,
      endTime: value === '' ? Option.none() : Option.some(value),
    },
  }),
  occasionOrigin: (model, value) => ({
    ...model,
    occasion: {
      ...model.occasion,
      originDate: value === '' ? Option.none() : Option.some(value),
    },
  }),
}

const RESET_DRAFTS: Readonly<
  Record<CreateKind, (model: TodayModel) => Partial<TodayModel>>
> = {
  task: () => ({ task: initialTaskDraft() }),
  habit: () => ({ habit: initialHabitDraft() }),
  event: () => ({ event: initialEventDraft() }),
  occasion: () => ({ occasion: initialOccasionDraft() }),
  note: () => ({ note: initialNoteDraft() }),
}

const canSubmit = (model: TodayModel): boolean =>
  Option.match(model.maybeKind, {
    onNone: () => false,
    onSome: kind => {
      if (kind === 'task') {
        return model.task.title.trim() !== ''
      }

      if (kind === 'habit') {
        return model.habit.title.trim() !== ''
      }

      if (kind === 'event') {
        return (
          model.event.title.trim() !== '' && Option.isSome(model.event.date)
        )
      }

      if (kind === 'occasion') {
        return (
          model.occasion.title.trim() !== '' &&
          Option.isSome(model.occasion.originDate)
        )
      }

      return model.note.title.trim() !== '' || model.note.text.trim() !== ''
    },
  })

const advanceDaysOf = (advance: string): Option.Option<number> => {
  if (advance === '') {
    return Option.none()
  }

  const days = Number(advance)

  return Number.isFinite(days) ? Option.some(Math.trunc(days)) : Option.none()
}

const advanceLabel = (advance: string): string =>
  Option.getOrElse(
    Array.findFirst(ADVANCE_OPTIONS, item => item.value === advance),
    () => ({ label: 'بدون یادآوری', value: '' }),
  ).label

/**
 * Refreshes `now` every minute, so the dashboard's day boundary moves without
 * a Model write on every render. `Stream.tick` emits once immediately, then on
 * the interval, so the first frame already has a clock.
 */
const clockSubscription = Subscription.make(
  'todayClock',
  Stream.tick('1 minutes').pipe(
    Stream.mapEffect(() => Clock.currentTimeMillis),
    Stream.map(now => TodayMessage.TickedClock({ now })),
  ),
)

// ── Keyboard, focus and the undo window ───────────────────────────────────

const QuickAddRef = Html.ref('TodayQuickAdd', 'input')

const TaskRowRef = Html.ref('TodayTaskRow', 'button')

const focusQuickAdd = () =>
  HtmlCommand.Focus.make({
    ref: QuickAddRef.at('quick'),
    options: { preventScroll: true },
  }).pipe(Command.asNoop)

const focusTaskRow = (taskId: string) =>
  HtmlCommand.Focus.make({
    ref: TaskRowRef.at(taskId),
    options: { preventScroll: true },
  }).pipe(Command.asNoop)

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false
  }

  const tag = target.tagName

  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  )
}

const documentKeyTarget: Stream.EventListener<KeyboardEvent> = {
  addEventListener: (event, listener) =>
    // SAFETY: this target is only asked for `keydown`, whose DOM events are
    // KeyboardEvent instances.
    document.addEventListener(event, listener as EventListener),
  removeEventListener: (event, listener) =>
    // SAFETY: the same listener identity is removed from the same event name.
    document.removeEventListener(event, listener as EventListener),
}

/**
 * Page shortcuts, live while the page is mounted: `c` focuses the quick-add
 * box, `j`/`k` walk the day's rows. Space and `x` are handled on each row so
 * they can prevent the page from scrolling.
 */
const shortcutSubscription = Subscription.make(
  'todayShortcuts',
  Stream.suspend(() =>
    typeof document === 'undefined'
      ? Stream.empty
      : Stream.fromEventListener<KeyboardEvent>(documentKeyTarget, 'keydown'),
  ).pipe(
    Stream.filter(
      event =>
        !event.defaultPrevented &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !isTypingTarget(event.target),
    ),
    Stream.filter(
      event => event.key === 'c' || event.key === 'j' || event.key === 'k',
    ),
    Stream.map(event => TodayMessage.PressedShortcut({ key: event.key })),
  ),
)

/** Clear the undo bar a few seconds after the last completion. */
const undoSubscription = (model: TodayModel) => {
  const undoId = Option.match(model.maybeUndo, {
    onNone: () => '',
    onSome: undo => undo.taskId,
  })

  return Subscription.make('todayUndo', undoId, (taskId: string) =>
    taskId === ''
      ? Stream.empty
      : Stream.fromEffect(
          Effect.sleep('8 seconds').pipe(
            Effect.as(TodayMessage.DismissedUndo()),
          ),
        ),
  )
}

// ── Small controls ───────────────────────────────────────────────────────

const CHIP_CLASS =
  'inline-flex min-h-8 items-center rounded-full border border-base-300 px-2.5 text-[0.8rem] transition-colors hover:border-primary hover:text-primary aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:font-semibold aria-pressed:text-primary'

const QUICK_PLACEHOLDER: Readonly<Record<CreateKind, string>> = {
  task: 'چه کاری داری؟ مثلاً خرید نان',
  habit: 'عادت تازه؛ مثلاً کتاب خواندن',
  event: 'رویداد تازه؛ مثلاً جلسهٔ تیم',
  occasion: 'تولد یا سالگرد…',
  note: 'یادداشت تازه…',
}

const HABIT_STATUS_ITEMS = [
  { value: 'done', label: 'انجام شد' },
  { value: 'partial', label: 'نیمه' },
  { value: 'missed', label: 'از دست رفت' },
]

const asPriority = Schema.decodeUnknownOption(TaskPriority)

const chipButton = (
  h: Html.H<TodayMessage>,
  config: {
    readonly label: string
    readonly pressed: boolean
    readonly onClick: TodayMessage
    readonly ariaLabel?: string
  },
) => {
  const button = h.button
    .attr('type', 'button')
    .attr('aria-pressed', config.pressed ? 'true' : 'false')
    .class(CHIP_CLASS)
    .on('click', config.onClick)
    .children(config.label)

  return config.ariaLabel === undefined
    ? button
    : button.attr('aria-label', config.ariaLabel)
}

// ── Shared field views ────────────────────────────────────────────────────

const selectField = (
  h: Html.H<TodayMessage>,
  config: {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly items: ReadonlyArray<{
      readonly value: string
      readonly label: string
    }>
    readonly open: boolean
    readonly disabled?: boolean
    readonly onOpen: TodayMessage
    readonly onClose: TodayMessage
    readonly onPick: (value: string) => TodayMessage
  },
) =>
  Select(h, {
    key: config.key,
    props: {
      open: config.open,
      value: config.value,
      items: config.items,
      disabled: config.disabled,
    },
    onEmit: {
      RequestedOpen: () => config.onOpen,
      RequestedClose: () => config.onClose,
      Picked: ({ value }) =>
        config.onPick(Option.getOrElse(asString(value), () => '')),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class('grid gap-1.5').children(
        select
          .label(h.div)
          .class('text-sm font-medium text-base-content/70')
          .children(config.label),
        select
          .trigger(
            h.button
              .attr('type', 'button')
              .class('btn btn-outline w-full justify-between'),
          )
          .children(
            select.value(h.span),
            select.icon(h.span).children(chevronDownIcon(h, 'size-4')),
          ),
        select.positioner(h.div).children(
          select
            .popup(h.div)
            .class('float-card w-full p-1')
            .children(
              config.items.map(item =>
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

type PickerTriggerDraft = {
  label: string
  onClick: TodayMessage
  value?: string
  disabled?: boolean
  id?: string
}

const pickerField = (
  h: Html.H<TodayMessage>,
  config: {
    readonly label: string
    readonly field: PickerField
    readonly value: Option.Option<string>
    readonly disabled?: boolean
    readonly id?: string
  },
) => {
  const mode = PICKER_MODES[config.field]
  const raw = Option.getOrElse(config.value, () => '')
  const display = pickerDisplayValue(mode, raw)

  const trigger: PickerTriggerDraft = {
    label: config.label,
    onClick: TodayMessage.RequestedOpenPicker({
      field: config.field,
      value: raw,
    }),
  }

  if (display !== undefined) {
    trigger.value = display
  }

  if (config.disabled !== undefined) {
    trigger.disabled = config.disabled
  }

  if (config.id !== undefined) {
    trigger.id = config.id
  }

  return pickerTrigger(h, trigger)
}

const SLIDER_SWITCH_CLASS =
  'inline-flex h-5 w-9 flex-none items-center justify-start rounded-full border border-base-300 bg-base-200 p-0.5 transition-colors data-[checked]:justify-end data-[checked]:border-primary data-[checked]:bg-primary data-[disabled]:opacity-55'

const SLIDER_THUMB_CLASS =
  'size-4 rounded-full bg-base-100 shadow-sm transition-colors data-[checked]:bg-primary-content'

const switchField = (
  h: Html.H<TodayMessage>,
  config: {
    readonly label: string
    readonly checked: boolean
    readonly disabled?: boolean
    readonly onToggle: (checked: boolean) => TodayMessage
  },
) =>
  Switch(h, {
    props: { checked: config.checked, disabled: config.disabled },
    onToggle: ({ checked }) => config.onToggle(checked),
    view: parts =>
      h.label
        .class(
          'flex w-fit cursor-pointer items-center gap-2 text-sm text-base-content/70',
        )
        .children(
          parts
            .root(h.button.class(SLIDER_SWITCH_CLASS))
            .children(parts.thumb(h.span.class(SLIDER_THUMB_CLASS))),
          config.label,
        ),
  })

const checkboxField = (
  h: Html.H<TodayMessage>,
  config: {
    readonly key: string
    readonly label: string
    readonly checked: boolean
    readonly disabled?: boolean
    readonly onToggle: (checked: boolean) => TodayMessage
  },
) =>
  Checkbox(h, {
    key: config.key,
    props: { checked: config.checked, disabled: config.disabled },
    onEmit: { Toggled: ({ checked }) => config.onToggle(checked) },
    view: checkbox =>
      h.label
        .class('flex w-fit items-center gap-2 text-sm text-base-content/70')
        .children(
          checkbox
            .root(h.button.class('form-check'))
            .children(checkbox.indicator(h.span)),
          config.label,
        ),
  })

const SEGMENTED_OPTION_CLASS =
  'segmented-option aria-checked:bg-base-100 aria-checked:font-semibold aria-checked:text-base-content aria-checked:shadow-panel'

type ChoiceItem = Readonly<{
  value: string
  /** The visible text or glyph; empty for a colour swatch. */
  label: string
  /** The accessible name when the visible content isn't one. */
  ariaLabel?: string
  style?: string
}>

const choiceField = (
  h: Html.H<TodayMessage>,
  config: {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly items: ReadonlyArray<ChoiceItem>
    readonly disabled?: boolean
    readonly rootClass: string
    readonly itemClass: string
    readonly onPick: (value: string) => TodayMessage | undefined
  },
) =>
  Field(h, {
    key: `${config.key}-field`,
    props: {
      disabled: config.disabled,
      filled: Array.some(config.items, item => item.value === config.value),
    },
    view: field =>
      field.root(h.fieldset.class('m-0 grid gap-1.5 border-0 p-0')).children(
        field
          .legend(
            h.legend.class('p-0 text-sm font-medium text-base-content/70'),
          )
          .children(config.label),
        RadioGroup(h, {
          key: config.key,
          props: {
            value: config.value,
            items: config.items.map(item => ({ value: item.value })),
            disabled: config.disabled,
          },
          onEmit: { Picked: ({ value }) => config.onPick(value) },
          view: group =>
            group.root(field.group(h.div.class(config.rootClass))).children(
              config.items.map(item =>
                group
                  .radio({
                    element: h.button
                      .class(config.itemClass)
                      .attr('aria-label', item.ariaLabel)
                      .attr('style', item.style),
                    value: item.value,
                  })
                  .children(item.label === '' ? undefined : item.label),
              ),
            ),
        }),
      ),
  })

// ── Create forms ──────────────────────────────────────────────────────────

const taskForm = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  snapshot: SyncSnapshot,
) => {
  const projectItems = [
    { value: '', label: 'بدون پروژه' },
    ...snapshot.mirror.projects.map(project => ({
      value: project.id,
      label: project.title,
    })),
  ]

  return h.div.class('grid gap-3').children(
    textField(h, {
      key: 'today-task-title',
      id: 'today-task-title',
      label: 'عنوان کار',
      value: model.task.title,
      placeholder: 'مثلاً خرید نان…',
      autoComplete: 'off',
      disabled: model.isSaving,
      onUpdate: value => TodayMessage.UpdatedTaskTitle({ value }),
    }),
    pickerField(h, {
      label: 'موعد',
      field: 'taskDue',
      value: model.task.dueDate,
      disabled: model.isSaving,
    }),
    h.div.class('grid gap-3 sm:grid-cols-2').children(
      selectField(h, {
        key: 'today-task-priority',
        label: 'اولویت',
        value: model.task.priority,
        items: PRIORITY_OPTIONS,
        open: Option.contains(model.maybeOpenSelect, 'priority'),
        disabled: model.isSaving,
        onOpen: TodayMessage.RequestedOpenSelect({ select: 'priority' }),
        onClose: TodayMessage.RequestedCloseSelect(),
        onPick: value =>
          TodayMessage.PickedTaskPriority({
            priority: value === 'high' || value === 'low' ? value : 'medium',
          }),
      }),
      selectField(h, {
        key: 'today-task-project',
        label: 'پروژه',
        value: Option.getOrElse(model.task.projectId, () => ''),
        items: projectItems,
        open: Option.contains(model.maybeOpenSelect, 'project'),
        disabled: model.isSaving,
        onOpen: TodayMessage.RequestedOpenSelect({ select: 'project' }),
        onClose: TodayMessage.RequestedCloseSelect(),
        onPick: value => TodayMessage.PickedTaskProject({ projectId: value }),
      }),
    ),
  )
}

const habitForm = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  display: DisplayFields,
) => {
  const draft = model.habit
  const isDisabled = model.isSaving

  const modeItems: ReadonlyArray<ChoiceItem> = [
    { value: 'daily', label: 'هر روز' },
    { value: 'weekdays', label: 'روزهای هفته' },
    {
      value: 'weekly',
      label: `${localizeDigits(draft.timesPerWeek, display.digits)} بار در هفته`,
    },
  ]

  const weekdayItems: ReadonlyArray<ChoiceItem> = [6, 7, 1, 2, 3, 4, 5].map(
    day => ({
      value: String(day),
      label: habitFrequencyLabel(
        HabitFrequency.weekdays({ days: [day] }),
        display.digits,
      ),
    }),
  )

  return h.div.class('grid gap-3').children(
    textField(h, {
      key: 'today-habit-title',
      id: 'today-habit-title',
      label: 'عنوان عادت',
      value: draft.title,
      placeholder: 'مثلاً کتاب خواندن',
      autoComplete: 'off',
      disabled: isDisabled,
      onUpdate: value => TodayMessage.UpdatedHabitTitle({ value }),
    }),
    textAreaField(h, {
      key: 'today-habit-description',
      id: 'today-habit-description',
      label: 'توضیح (اختیاری)',
      value: draft.description,
      rows: 2,
      disabled: isDisabled,
      onUpdate: value => TodayMessage.UpdatedHabitDescription({ value }),
    }),
    choiceField(h, {
      key: 'habit-mode',
      label: 'فراوانی',
      value: draft.mode,
      items: modeItems,
      disabled: isDisabled,
      rootClass: 'segmented',
      itemClass: SEGMENTED_OPTION_CLASS,
      onPick: value =>
        Option.match(decodeFrequencyMode(value), {
          onNone: () => undefined,
          onSome: mode => TodayMessage.PickedHabitMode({ mode }),
        }),
    }),
    draft.mode !== 'weekdays'
      ? undefined
      : Field(h, {
          key: 'habit-weekdays-field',
          props: { disabled: isDisabled, filled: draft.weekdays.length > 0 },
          view: field =>
            field
              .root(h.fieldset.class('m-0 grid gap-1.5 border-0 p-0'))
              .children(
                field
                  .legend(
                    h.legend.class(
                      'p-0 text-sm font-medium text-base-content/70',
                    ),
                  )
                  .children('روزها'),
                ToggleGroup(h, {
                  key: 'habit-weekdays',
                  props: {
                    value: draft.weekdays.map(String),
                    items: weekdayItems.map(item => ({ value: item.value })),
                    multiple: true,
                    disabled: isDisabled,
                  },
                  onEmit: ({ value }) =>
                    TodayMessage.ToggledHabitWeekdays({
                      days: Array.map(
                        Array.filter(weekdayItems, item =>
                          Array.contains(value, item.value),
                        ),
                        item => Number(item.value),
                      ),
                    }),
                  view: group =>
                    group
                      .root(field.group(h.div.class('flex flex-wrap gap-1')))
                      .children(
                        weekdayItems.map(item =>
                          group
                            .item({
                              element: h.button.class(
                                `${SEGMENTED_OPTION_CLASS} size-10 rounded-xl p-0 text-[0.8rem]`,
                              ),
                              value: item.value,
                            })
                            .children(item.label),
                        ),
                      ),
                }),
              ),
        }),
    draft.mode !== 'weekly'
      ? undefined
      : Field(h, {
          key: 'habit-times-field',
          props: { filled: true, disabled: isDisabled },
          view: field =>
            NumberField(h, {
              key: 'habit-times',
              props: {
                value: draft.timesPerWeek,
                min: 1,
                max: 7,
                step: 1,
                locale: 'fa-IR',
                format: {
                  numberingSystem:
                    display.digits === 'persian' ? 'arabext' : 'latn',
                },
                disabled: field.disabled,
              },
              onEmit: {
                Updated: ({ value }) =>
                  value === null
                    ? undefined
                    : TodayMessage.PickedHabitTimes({
                        value: Math.min(7, Math.max(1, Math.round(value))),
                      }),
                Committed: () => undefined,
              },
              view: numberField =>
                numberField
                  .root(field.root(h.div.class('grid gap-1.5')))
                  .children(
                    field
                      .label(
                        h.label.class(
                          'text-sm font-medium text-base-content/70',
                        ),
                      )
                      .children('تعداد در هفته'),
                    numberField
                      .group(h.div.class('flex items-center gap-2'))
                      .children(
                        numberField
                          .decrement({
                            element: h.button
                              .attr('aria-label', 'کاهش تعداد')
                              .class('btn btn-outline btn-sm btn-square'),
                          })
                          .children('−'),
                        numberField.input(
                          field.control(
                            h.input.class('field-input w-14 text-center'),
                          ),
                        ),
                        numberField
                          .increment({
                            element: h.button
                              .attr('aria-label', 'افزایش تعداد')
                              .class('btn btn-outline btn-sm btn-square'),
                          })
                          .children('+'),
                      ),
                  ),
            }),
        }),
    switchField(h, {
      label: 'یادآوری روزانه',
      checked: draft.hasReminder,
      disabled: isDisabled,
      onToggle: enabled => TodayMessage.ToggledHabitReminder({ enabled }),
    }),
    draft.hasReminder
      ? pickerField(h, {
          label: 'زمان یادآوری',
          field: 'habitReminder',
          value: draft.reminderTime,
          disabled: isDisabled,
        })
      : undefined,
    choiceField(h, {
      key: 'habit-icon',
      label: 'نشان',
      value: draft.icon,
      items: habitIconChoices(draft.icon).map(icon => ({
        value: icon,
        label: icon,
        ariaLabel: `نشان ${icon}`,
      })),
      disabled: isDisabled,
      rootClass: 'flex flex-wrap gap-1.5',
      itemClass: `${SEGMENTED_OPTION_CLASS} size-10 rounded-xl p-0 text-lg`,
      onPick: value => TodayMessage.PickedHabitIcon({ icon: value }),
    }),
    choiceField(h, {
      key: 'habit-color',
      label: 'رنگ',
      value: draft.color,
      items: HABIT_COLORS.map(entry => ({
        value: entry.value,
        label: '',
        ariaLabel: `رنگ ${entry.label}`,
        style: `background: ${entry.value}`,
      })),
      disabled: isDisabled,
      rootClass: 'flex flex-wrap gap-1.5',
      itemClass: `${SEGMENTED_OPTION_CLASS} size-9 rounded-full p-0 ring-1 ring-base-300 ring-inset data-[checked]:ring-2 data-[checked]:ring-primary`,
      onPick: value => TodayMessage.PickedHabitColor({ color: value }),
    }),
  )
}

const eventForm = (h: Html.H<TodayMessage>, model: TodayModel) => {
  const draft = model.event
  const isDisabled = model.isSaving

  return h.div.class('grid gap-3').children(
    textField(h, {
      key: 'today-event-title',
      id: 'today-event-title',
      label: 'عنوان رویداد',
      value: draft.title,
      placeholder: 'رویداد تازه…',
      autoComplete: 'off',
      disabled: isDisabled,
      onUpdate: value => TodayMessage.UpdatedEventTitle({ value }),
    }),
    pickerField(h, {
      label: 'تاریخ',
      field: 'eventDate',
      value: draft.date,
      disabled: isDisabled,
    }),
    checkboxField(h, {
      key: 'today-event-all-day',
      label: 'تمام روز',
      checked: draft.allDay,
      disabled: isDisabled,
      onToggle: allDay => TodayMessage.ToggledEventAllDay({ allDay }),
    }),
    draft.allDay
      ? h.p
          .class('m-0 text-[0.72rem] leading-6 text-base-content/70')
          .children('بدون ساعت')
      : h.div.class('grid gap-3 sm:grid-cols-2').children(
          pickerField(h, {
            label: 'از',
            field: 'eventStart',
            value: draft.startTime,
            disabled: isDisabled,
          }),
          pickerField(h, {
            label: 'تا',
            field: 'eventEnd',
            value: draft.endTime,
            disabled: isDisabled,
          }),
        ),
  )
}

const occasionForm = (h: Html.H<TodayMessage>, model: TodayModel) => {
  const draft = model.occasion
  const isDisabled = model.isSaving

  return h.div.class('grid gap-3').children(
    textField(h, {
      key: 'today-occasion-title',
      id: 'today-occasion-title',
      label: 'عنوان مناسبت',
      value: draft.title,
      placeholder: 'تولد، سالگرد…',
      autoComplete: 'off',
      disabled: isDisabled,
      onUpdate: value => TodayMessage.UpdatedOccasionTitle({ value }),
    }),
    pickerField(h, {
      label: 'تاریخ شروع',
      field: 'occasionOrigin',
      value: draft.originDate,
      disabled: isDisabled,
    }),
    selectField(h, {
      key: 'today-occasion-advance',
      label: 'یادآوری پیش از موعد',
      value: draft.advance,
      items: ADVANCE_OPTIONS,
      open: Option.contains(model.maybeOpenSelect, 'advance'),
      disabled: isDisabled,
      onOpen: TodayMessage.RequestedOpenSelect({ select: 'advance' }),
      onClose: TodayMessage.RequestedCloseSelect(),
      onPick: value => TodayMessage.PickedOccasionAdvance({ advance: value }),
    }),
    checkboxField(h, {
      key: 'today-occasion-yearly',
      label: 'هر سال تکرار شود',
      checked: draft.yearly,
      disabled: isDisabled,
      onToggle: yearly => TodayMessage.ToggledOccasionYearly({ yearly }),
    }),
    h.p
      .class('m-0 text-[0.72rem] leading-6 text-base-content/70')
      .children(advanceLabel(draft.advance)),
  )
}

const noteForm = (h: Html.H<TodayMessage>, model: TodayModel) => {
  const draft = model.note

  return h.div.class('grid gap-3').children(
    textField(h, {
      key: 'today-note-title',
      id: 'today-note-title',
      label: 'عنوان یادداشت',
      value: draft.title,
      placeholder: 'عنوان…',
      autoComplete: 'off',
      disabled: model.isSaving,
      onUpdate: value => TodayMessage.UpdatedNoteTitle({ value }),
    }),
    textAreaField(h, {
      key: 'today-note-body',
      id: 'today-note-body',
      label: 'متن یادداشت',
      value: draft.text,
      rows: 6,
      placeholder: 'چیزی بنویسید…',
      disabled: model.isSaving,
      onUpdate: value => TodayMessage.UpdatedNoteText({ value }),
    }),
  )
}

const createBody = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  display: DisplayFields,
  snapshot: SyncSnapshot,
  kind: CreateKind,
) => {
  if (kind === 'task') {
    return taskForm(h, model, snapshot)
  }

  if (kind === 'habit') {
    return habitForm(h, model, display)
  }

  if (kind === 'event') {
    return eventForm(h, model)
  }

  if (kind === 'occasion') {
    return occasionForm(h, model)
  }

  return noteForm(h, model)
}

const DIALOG_VIEWPORT_CLASS =
  'fixed inset-0 z-[80] grid place-items-end p-0 sm:place-items-center sm:p-4'

const DIALOG_POPUP_CLASS =
  'float-card grid max-h-[calc(100dvh-2rem)] w-full max-w-lg gap-4 overflow-y-auto rounded-b-none rounded-t-3xl p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5'

const createDialog = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  display: DisplayFields,
  snapshot: SyncSnapshot,
) =>
  Dialog(h, {
    key: 'today-create-dialog',
    props: { open: Option.isSome(model.maybeKind) },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => TodayMessage.RequestedCloseCreate(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.class('contents').children(
        dialog.portal(h.div)?.children(
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              h.div.class('flex items-start justify-between gap-3').children(
                h.div.class('grid min-w-0 gap-1').children(
                  dialog.title(h.h2.class('m-0 text-lg font-bold')).children(
                    Option.match(model.maybeKind, {
                      onNone: () => 'ساختن چیز تازه',
                      onSome: kind => KIND_LABELS[kind],
                    }),
                  ),
                  dialog
                    .description(
                      h.p.class(
                        'm-0 text-[0.78rem] leading-6 text-base-content/70',
                      ),
                    )
                    .children(
                      Option.match(model.maybeKind, {
                        onNone: () => '',
                        onSome: kind => KIND_DESCRIPTIONS[kind],
                      }),
                    ),
                ),
                dialog
                  .close(
                    actionButton(h, {
                      variant: 'ghost',
                      size: 'sm',
                      square: true,
                      ariaLabel: 'بستن',
                    }),
                  )
                  .children(closeIcon(h, 'size-4')),
              ),
              Form(h, {
                onEmit: () => TodayMessage.SubmittedCreate(),
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    Option.match(model.maybeKind, {
                      onNone: () => undefined,
                      onSome: kind =>
                        createBody(h, model, display, snapshot, kind),
                    }),
                    InlineAlert(h, Option.getOrUndefined(model.maybeError)),
                    h.div.class('flex justify-end gap-2').children(
                      dialog
                        .close(
                          actionButton(h, {
                            variant: 'ghost',
                          }),
                        )
                        .children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isSaving,
                        disabled: model.isSaving || !canSubmit(model),
                      }).children(model.isSaving ? 'در حال ساختن…' : 'ساختن'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })

const createMenu = (h: Html.H<TodayMessage>, model: TodayModel) =>
  h.div
    .class('pointer-events-auto fixed bottom-20 end-4 z-40 lg:bottom-6')
    .children(
      Menu(h, {
        key: 'today-create-menu',
        props: {
          open: model.isMenuOpen,
          items: CREATE_ITEMS,
          side: 'top',
          align: 'end',
          sideOffset: 8,
        },
        onEmit: {
          RequestedOpen: () => TodayMessage.RequestedOpenMenu(),
          RequestedClose: () => TodayMessage.RequestedCloseMenu(),
          Picked: ({ value }) =>
            isCreateKind(value)
              ? TodayMessage.PickedCreateKind({ kind: value })
              : undefined,
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
        },
        view: menu =>
          h.div.class('contents').children(
            menu
              .trigger({
                element: h.button
                  .attr('type', 'button')
                  .attr('aria-label', 'ساختن چیز تازه')
                  .class(
                    'grid size-14 cursor-pointer place-items-center rounded-2xl border border-primary/30 bg-primary text-primary-content shadow-lg transition hover:opacity-90 active:scale-95',
                  ),
              })
              .children(plusIcon(h, 'size-6')),
            menu.positioner(h.div).children(
              menu
                .popup(h.div)
                .class('float-card z-[60] grid w-52 gap-1 p-1.5')
                .children(
                  CREATE_ITEMS.map(item =>
                    menu
                      .item({ element: h.div, value: item.value })
                      .class('menu-option')
                      .children(
                        h.span
                          .class(
                            'grid size-7 flex-none place-items-center rounded-lg bg-primary/10 text-primary',
                          )
                          .children(kindIcon(h, item.value)),
                        h.span.class('truncate').children(item.label),
                      ),
                  ),
                ),
            ),
          ),
      }),
    )

const pickerDialog = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  display: DisplayFields,
) =>
  Option.match(model.maybePicker, {
    onNone: () => undefined,
    onSome: picker =>
      JalaliPicker(h, {
        key: `today-picker-${picker.field}`,
        props: {
          open: true,
          mode: PICKER_MODES[picker.field],
          value: picker.value,
          today: todayOf(model.now, display.timeZone),
          title: PICKER_TITLES[picker.field],
        },
        onEmit: {
          PickedValue: ({ value }) => TodayMessage.PickedPickerValue({ value }),
          ClearedValue: () => TodayMessage.ClearedPickerValue(),
          RequestedClose: () => TodayMessage.RequestedClosePicker(),
        },
      }),
  })

// ── Dashboard lanes ───────────────────────────────────────────────────────

type Task = SyncSnapshot['mirror']['tasks'][number]

type DayBoard = Readonly<{
  snapshot: SyncSnapshot
  view: ReturnType<typeof todayView>
  bounds: ReturnType<typeof boundsFor>
  display: DisplayFields
  selectedDay: string
  isToday: boolean
  week: ReadonlyArray<WeekDay>
  late: ReadonlyArray<Task>
  active: ReadonlyArray<Task>
  done: ReadonlyArray<Task>
  now: number
}>

const EMPTY_LANE_CLASS =
  'm-0 px-3 py-4 text-[0.85rem] leading-7 text-base-content/60'

const announcement = (h: Html.H<TodayMessage>, text: string) =>
  h.p
    .attr('role', 'status')
    .attr('aria-live', 'polite')
    .class('sr-only')
    .children(text)

const digitsOf = (board: DayBoard) => board.display.digits

const projectOf = (board: DayBoard, task: Task) =>
  Option.fromNullishOr(
    board.snapshot.mirror.projects.find(
      project => project.id === task.projectId,
    ),
  )

/** The completion ring: done ÷ (done + open) for the day on screen. */
const progressRing = (
  h: Html.H<TodayMessage>,
  board: DayBoard,
  done: number,
  total: number,
) => {
  const circumference = 2 * Math.PI * 15
  const ratio = total === 0 ? 0 : done / total

  return h.div
    .attr(
      'aria-label',
      `${localizeDigits(done, digitsOf(board))} از ${localizeDigits(
        total,
        digitsOf(board),
      )} کار انجام شده`,
    )
    .class('relative grid size-12 flex-none place-items-center')
    .children(
      h.svg
        .attr('viewBox', '0 0 36 36')
        .attr('aria-hidden', 'true')
        .class('absolute inset-0 -rotate-90')
        .children(
          h.circle
            .attr('cx', '18')
            .attr('cy', '18')
            .attr('r', '15')
            .attr('fill', 'none')
            .attr('stroke-width', '4')
            .class('stroke-base-300'),
          h.circle
            .attr('cx', '18')
            .attr('cy', '18')
            .attr('r', '15')
            .attr('fill', 'none')
            .attr('stroke-width', '4')
            .attr('stroke-linecap', 'round')
            .attr('stroke-dasharray', String(circumference))
            .attr('stroke-dashoffset', String(circumference * (1 - ratio)))
            .class('stroke-success transition-[stroke-dashoffset]'),
        ),
      h.span
        .class('text-[0.72rem] font-semibold tabular-nums')
        .children(
          `${localizeDigits(done, digitsOf(board))}/${localizeDigits(
            total,
            digitsOf(board),
          )}`,
        ),
    )
}

/** The week strip doubles as day navigation: one tap changes the board. */
const dayStrip = (h: Html.H<TodayMessage>, board: DayBoard) =>
  h.nav
    .attr('aria-label', 'روزهای این هفته')
    .class('grid grid-cols-7 gap-1')
    .children(
      board.week.map(cell => {
        const selected = cell.key === board.selectedDay

        const count = taskCountForDay(
          board.snapshot.mirror.tasks,
          cell.key,
          board.display.timeZone,
        )

        return h.button
          .key(cell.key)
          .attr('type', 'button')
          .attr(
            'aria-label',
            count === 0
              ? cell.label
              : `${cell.label}، ${localizeDigits(count, digitsOf(board))} کار`,
          )
          .attr('aria-pressed', selected ? 'true' : 'false')
          .attr('aria-current', cell.isToday ? 'date' : undefined)
          .attr('data-selected', selected ? 'true' : 'false')
          .attr('data-past', cell.key < board.bounds.today ? 'true' : 'false')
          .class(
            'relative grid justify-items-center gap-0.5 rounded-xl border border-transparent py-1.5 transition-colors hover:bg-base-200 data-[selected=true]:border-primary data-[selected=true]:bg-primary/10 data-[past=true]:opacity-50',
          )
          .on('click', TodayMessage.SelectedDay({ date: cell.key }))
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class('text-[0.72rem] leading-4 text-base-content/60')
              .children(cell.shortWeekday),
            h.span
              .class('text-[0.88rem] font-semibold leading-5 tabular-nums')
              .children(cell.day),
            h.span
              .attr('aria-hidden', 'true')
              .class(
                classNames(
                  'size-1 rounded-full',
                  count > 0 ? 'bg-primary/70' : 'bg-transparent',
                ),
              ),
          )
      }),
    )

const overview = (h: Html.H<TodayMessage>, board: DayBoard) =>
  h.section
    .attr('aria-label', 'این هفته')
    .class(
      'grid gap-2 rounded-2xl border border-base-300 bg-base-100 p-2.5 shadow-sm sm:p-3',
    )
    .children(
      dayStrip(h, board),
      board.isToday
        ? undefined
        : h.div.class('flex justify-end').children(
            actionButton(h, {
              variant: 'ghost',
              size: 'sm',
              onClick: TodayMessage.ClickedToday(),
            }).children('بازگشت به امروز'),
          ),
    )

/** The quick-add box: type, Enter, done. No dialog in the common case. */
const quickAdd = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  board: DayBoard,
) => {
  const kind = model.quickKind
  const due = Option.getOrElse(model.quickDue, () => board.selectedDay)

  const selectedDayLabel = board.isToday ? 'امروز' : 'این روز'

  const dayChips = [
    { label: selectedDayLabel, value: board.selectedDay },
    { label: 'فردا', value: board.bounds.tomorrow },
    { label: 'هفتهٔ بعد', value: shiftLocalDate(board.bounds.today, 7) },
  ]

  const maybeQuickDue = model.quickDue

  const openDuePicker = TodayMessage.RequestedOpenPicker({
    field: 'quickDue',
    value: Option.getOrElse(maybeQuickDue, () => ''),
  })

  const duePickerChip = Option.match(maybeQuickDue, {
    onNone: () =>
      chipButton(h, {
        label: 'تاریخ…',
        pressed: false,
        ariaLabel: 'انتخاب تاریخ موعد',
        onClick: openDuePicker,
      }),
    onSome: value =>
      chipButton(h, {
        label: pickerDisplayValue('date', value) ?? value,
        pressed: true,
        ariaLabel: 'تغییر تاریخ موعد',
        onClick: openDuePicker,
      }),
  })

  const clearDueChip = Option.isSome(maybeQuickDue)
    ? chipButton(h, {
        label: '×',
        pressed: false,
        ariaLabel: 'پاک کردن تاریخ',
        onClick: TodayMessage.ClickedQuickDue({ value: null }),
      })
    : undefined

  return h.section
    .attr('aria-label', 'افزودن سریع')
    .class(
      'grid gap-2.5 rounded-2xl border border-base-300 bg-base-100 p-3 shadow-sm',
    )
    .children(
      h.div
        .attr('role', 'group')
        .attr('aria-label', 'نوع')
        .class('flex flex-wrap items-center gap-1.5')
        .children(
          CREATE_KINDS.map(item =>
            h.button
              .attr('type', 'button')
              .attr('aria-pressed', item === kind ? 'true' : 'false')
              .class(CHIP_CLASS)
              .on('click', TodayMessage.PickedQuickKind({ kind: item }))
              .children(KIND_LABELS[item]),
          ),
        ),
      h.form
        .class('flex items-center gap-2')
        .on('submit', TodayMessage.SubmittedQuickAdd())
        .children(
          h.input
            .attr('type', 'text')
            .attr('aria-label', 'افزودن سریع')
            .attr('placeholder', QUICK_PLACEHOLDER[kind])
            .attr('autocomplete', 'off')
            .attr('disabled', model.isSaving ? '' : undefined)
            .class('field-input min-h-11 min-w-0 flex-1')
            .value(model.quickText)
            .on('input', ({ value }) =>
              TodayMessage.UpdatedQuickText({ value }),
            )
            .ref(QuickAddRef.at('quick')),
          actionButton(h, {
            type: 'submit',
            variant: 'primary',
            loading: model.isSaving,
            disabled: model.isSaving || model.quickText.trim() === '',
          }).children('افزودن'),
        ),
      kind === 'task'
        ? h.div.class('flex flex-wrap items-center gap-1.5').children(
            h.span
              .class('text-[0.78rem] font-medium text-base-content/60')
              .children('موعد'),
            dayChips.map(chip =>
              chipButton(h, {
                label: chip.label,
                pressed: due === chip.value,
                onClick: TodayMessage.ClickedQuickDue({
                  value: chip.value,
                }),
              }),
            ),
            duePickerChip,
            clearDueChip,
          )
        : undefined,
      h.p
        .class('m-0 text-[0.76rem] leading-5 text-base-content/50')
        .children(
          `${
            kind === 'task'
              ? `برای ${pickerDisplayValue('date', due) ?? due} ثبت می‌شود`
              : 'همین‌جا ثبت می‌شود؛ جزئیات را بعداً از صفحهٔ خودش کامل کنید'
          } · Enter می‌سازد · C پرش · J/K حرکت · Space انجام`,
        ),
    )
}

const nextUp = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  board: DayBoard,
) => {
  if (!board.isToday) {
    return undefined
  }

  const maybeNext = Option.fromNullishOr(
    nextTimedTask(board.view.tasks, board.view.timeZone, board.now),
  )

  return Option.match(maybeNext, {
    onNone: () => undefined,
    onSome: task =>
      h.section
        .attr('aria-label', 'کار بعدی')
        .class(
          'flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-primary/30 bg-primary/5 px-3 py-2.5',
        )
        .children(
          h.div
            .class('grid min-w-0 gap-px')
            .children(
              h.span
                .class('text-[0.76rem] font-semibold text-primary')
                .children(
                  `بعدی · ${timeLabel(
                    task.dueAt ?? '',
                    board.view.timeZone,
                    digitsOf(board),
                  )}`,
                ),
              h.span
                .class('truncate text-[0.95rem] font-bold leading-6')
                .children(task.title),
            ),
          h.div.class('flex flex-none gap-1.5').children(
            actionButton(h, {
              variant: 'primary',
              size: 'sm',
              onClick: TodayMessage.ClickedCompleteTask({
                taskId: task.id,
                title: task.title,
                startedAt: Option.fromNullishOr(task.startedAt),
              }),
            }).children('انجام دادن'),
            actionButton(h, {
              variant: 'outline',
              size: 'sm',
              class: 'rounded-full',
              onClick: TodayMessage.ClickedMoveToTomorrow({
                taskId: task.id,
                title: task.title,
              }),
            }).children('فردا'),
          ),
        ),
  })
}

const undoBar = (h: Html.H<TodayMessage>, model: TodayModel) =>
  Option.match(model.maybeUndo, {
    onNone: () => undefined,
    onSome: undo =>
      h.div
        .attr('role', 'status')
        .attr('aria-live', 'polite')
        .class(
          'flex flex-wrap items-center justify-between gap-2 rounded-xl border border-success/40 bg-success/10 px-3 py-1.5 text-[0.85rem]',
        )
        .children(
          h.span.class('min-w-0 truncate').children(`انجام شد: ${undo.title}`),
          actionButton(h, {
            variant: 'ghost',
            size: 'sm',
            onClick: TodayMessage.ClickedUndoComplete({
              taskId: undo.taskId,
              title: undo.title,
              startedAt: undo.startedAt,
            }),
          }).children('برگرداندن'),
        ),
  })

const taskEditor = (h: Html.H<TodayMessage>, board: DayBoard, task: Task) => {
  const dayChips = [
    { label: 'امروز', value: board.bounds.today },
    { label: 'فردا', value: board.bounds.tomorrow },
    { label: 'هفتهٔ بعد', value: shiftLocalDate(board.bounds.today, 7) },
  ]

  const hasDate = task.dueDate !== null || task.dueAt !== null

  return h.div
    .class(
      'ms-2 mt-1 grid gap-2 rounded-xl border border-base-300 bg-base-200/50 p-2.5',
    )
    .children(
      h.div.class('flex flex-wrap items-center gap-1.5').children(
        h.span
          .class('text-[0.78rem] font-medium text-base-content/60')
          .children('موعد'),
        dayChips.map(chip =>
          chipButton(h, {
            label: chip.label,
            pressed: task.dueDate === chip.value,
            onClick: TodayMessage.ClickedTaskDue({
              taskId: task.id,
              dueDate: chip.value,
            }),
          }),
        ),
        chipButton(h, {
          label: 'تاریخ…',
          pressed: false,
          ariaLabel: 'انتخاب تاریخ موعد',
          onClick: TodayMessage.RequestedOpenPicker({
            field: 'taskDueEdit',
            value: task.dueDate ?? '',
          }),
        }),
        hasDate
          ? chipButton(h, {
              label: 'بدون تاریخ',
              pressed: false,
              onClick: TodayMessage.ClickedTaskDue({
                taskId: task.id,
                dueDate: null,
              }),
            })
          : undefined,
      ),
      h.div.class('flex flex-wrap items-center gap-1.5').children(
        h.span
          .class('text-[0.78rem] font-medium text-base-content/60')
          .children('اولویت'),
        PRIORITY_OPTIONS.filter(option => option.value !== 'all').map(option =>
          chipButton(h, {
            label: option.label,
            pressed: task.priority === option.value,
            onClick: TodayMessage.ClickedTaskPriority({
              taskId: task.id,
              priority: Option.getOrElse(
                asPriority(option.value),
                () => 'medium',
              ),
            }),
          }),
        ),
      ),
      h.div.class('flex flex-wrap items-center justify-between gap-2').children(
        h.span
          .class('text-[0.76rem] leading-5 text-base-content/50')
          .children('تغییرها همان لحظه ذخیره می‌شوند.'),
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          onClick: TodayMessage.ClickedMoveToTomorrow({
            taskId: task.id,
            title: task.title,
          }),
        }).children('فردا کن'),
      ),
    )
}

const taskRow = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  board: DayBoard,
  task: Task,
  isLate: boolean,
) => {
  const expanded = Option.contains(model.maybeEditTask, task.id)

  const meta: Array<View.Content<TodayMessage>> = []

  if (task.priority === 'high') {
    meta.push(h.span.class('font-medium text-error').children('بالا'))
  }

  const maybeProject = projectOf(board, task)

  if (Option.isSome(maybeProject)) {
    const project = maybeProject.value

    meta.push(
      h.span.children(
        h.span
          .attr('aria-hidden', 'true')
          .attr(
            'style',
            project.color === null ? undefined : `background: ${project.color}`,
          )
          .class(
            'me-1 inline-block size-1.5 rounded-full bg-primary/60 align-middle',
          ),
        project.title,
      ),
    )
  }

  meta.push(
    h.span
      .class('tabular-nums')
      .children(
        task.dueAt === null
          ? dueLabel(task, board.bounds, digitsOf(board))
          : timeLabel(task.dueAt, board.view.timeZone, digitsOf(board)),
      ),
  )

  return h.li
    .key(task.id)
    .attr('data-overdue', isLate ? 'true' : 'false')
    .class(
      'border-t border-base-content/8 px-1.5 py-1 first:border-t-0 data-[overdue=true]:bg-warning/5',
    )
    .children(
      h.div.class('flex items-start gap-1').children(
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          circle: true,
          ariaLabel: `انجام ${task.title}`,
          title: 'انجام دادن',
          class:
            'mt-1 size-10 flex-none border-[1.5px] border-base-300 p-0 text-base-content/70',
          onClick: TodayMessage.ClickedCompleteTask({
            taskId: task.id,
            title: task.title,
            startedAt: Option.fromNullishOr(task.startedAt),
          }),
        }).children(checkIcon(h, 'size-4')),
        h.button
          .attr('type', 'button')
          .attr('aria-expanded', expanded ? 'true' : 'false')
          .attr('data-overdue', isLate ? 'true' : 'false')
          .class(
            'grid min-w-0 flex-1 gap-0.5 rounded-lg px-1.5 py-1 text-start transition-colors hover:bg-base-content/[0.04] data-[overdue=true]:hover:bg-warning/10',
          )
          .ref(TaskRowRef.at(task.id))
          .on('focus', TodayMessage.FocusedTask({ taskId: task.id }))
          .on('click', TodayMessage.ToggledTaskEditor({ taskId: task.id }))
          .on(
            'keydown',
            ({ key }) =>
              key === ' ' || key === 'x'
                ? TodayMessage.ClickedCompleteTask({
                    taskId: task.id,
                    title: task.title,
                    startedAt: Option.fromNullishOr(task.startedAt),
                  })
                : undefined,
            { preventDefault: true },
          )
          .children(
            h.span
              .attr('data-overdue', isLate ? 'true' : 'false')
              .class(
                'text-[0.95rem] font-semibold leading-6 break-words data-[overdue=true]:text-warning',
              )
              .children(task.title),
            h.span
              .class(
                'flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[0.8rem] leading-5 text-base-content/60',
              )
              .children(meta),
          ),
        h.span
          .attr('aria-hidden', 'true')
          .attr('data-expanded', expanded ? 'true' : 'false')
          .class(
            'mt-2.5 flex items-center gap-0.5 text-base-content/40 transition-transform data-[expanded=true]:rotate-180',
          )
          .children(chevronDownIcon(h, 'size-4')),
      ),
      expanded ? taskEditor(h, board, task) : undefined,
    )
}

const doneRow = (h: Html.H<TodayMessage>, board: DayBoard, task: Task) =>
  h.li
    .key(task.id)
    .class(
      'flex items-center gap-2 border-t border-base-content/8 px-2.5 py-1.5 first:border-t-0',
    )
    .children(
      h.span
        .attr('aria-hidden', 'true')
        .class(
          'grid size-8 flex-none place-items-center rounded-full bg-success/12 text-success',
        )
        .children(checkIcon(h, 'size-4')),
      h.div
        .class('grid min-w-0 flex-1 gap-px')
        .children(
          h.span
            .class(
              'text-[0.9rem] leading-6 break-words text-base-content/60 line-through',
            )
            .children(task.title),
          task.completedAt === null
            ? undefined
            : h.span
                .class(
                  'text-[0.76rem] leading-5 tabular-nums text-base-content/50',
                )
                .children(
                  timeLabel(
                    task.completedAt,
                    board.view.timeZone,
                    digitsOf(board),
                  ),
                ),
        ),
      actionButton(h, {
        variant: 'ghost',
        size: 'sm',
        class: 'text-[0.78rem]',
        onClick: TodayMessage.ClickedUndoComplete({
          taskId: task.id,
          title: task.title,
          startedAt: Option.fromNullishOr(task.startedAt),
        }),
      }).children('برگرداندن'),
    )

const tasksLane = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  board: DayBoard,
) =>
  h.div.class('grid gap-2 pb-1').children(
    undoBar(h, model),
    board.late.length === 0
      ? undefined
      : h.div
          .class('overflow-hidden rounded-xl border border-warning/30')
          .children(
            h.button
              .attr('type', 'button')
              .attr('aria-expanded', model.isLateOpen ? 'true' : 'false')
              .class(
                'flex w-full items-center gap-2 bg-warning/10 px-3 py-1.5 text-[0.82rem] font-semibold text-warning',
              )
              .on('click', TodayMessage.ToggledLateGroup())
              .children(
                `عقب‌افتاده (${localizeDigits(
                  board.late.length,
                  digitsOf(board),
                )})`,
                h.span
                  .attr('aria-hidden', 'true')
                  .attr('data-expanded', model.isLateOpen ? 'true' : 'false')
                  .class(
                    'ms-auto flex items-center transition-transform data-[expanded=true]:rotate-180',
                  )
                  .children(chevronDownIcon(h, 'size-4')),
              ),
            model.isLateOpen
              ? h.ul
                  .class('m-0 grid list-none p-0')
                  .children(
                    board.late.map(task =>
                      taskRow(h, model, board, task, true),
                    ),
                  )
              : undefined,
          ),
    board.active.length === 0
      ? h.p
          .class(EMPTY_LANE_CLASS)
          .children(
            board.done.length > 0
              ? 'همهٔ کارهای این روز انجام شده‌اند.'
              : board.isToday
                ? 'این روز خالی است. یک کار کوچک برای شروع کافی است.'
                : 'برای این روز کاری ثبت نشده است.',
          )
      : h.ul
          .class('m-0 grid list-none p-0')
          .children(
            board.active.map(task => taskRow(h, model, board, task, false)),
          ),
    board.done.length === 0
      ? undefined
      : h.div.class('border-t border-base-content/8').children(
          h.button
            .attr('type', 'button')
            .attr('aria-expanded', model.isDoneOpen ? 'true' : 'false')
            .class(
              'flex w-full items-center gap-2 px-3 py-1.5 text-[0.82rem] text-base-content/60 transition-colors hover:bg-base-content/[0.04]',
            )
            .on('click', TodayMessage.ToggledDoneGroup())
            .children(
              `انجام‌شده (${localizeDigits(
                board.done.length,
                digitsOf(board),
              )})`,
              h.span
                .attr('aria-hidden', 'true')
                .attr('data-expanded', model.isDoneOpen ? 'true' : 'false')
                .class(
                  'ms-auto flex items-center transition-transform data-[expanded=true]:rotate-180',
                )
                .children(chevronDownIcon(h, 'size-4')),
            ),
          model.isDoneOpen
            ? h.ul
                .class('m-0 grid list-none p-0')
                .children(board.done.map(task => doneRow(h, board, task)))
            : undefined,
        ),
  )

const notesLane = (h: Html.H<TodayMessage>, board: DayBoard) =>
  Array.match(board.view.notes, {
    onEmpty: () =>
      h.p.class(EMPTY_LANE_CLASS).children('یادداشتی پین نشده است.'),
    onNonEmpty: notes =>
      h.ul.class('m-0 grid list-none p-0').children(
        notes.map(note =>
          h.li.key(note.id).children(
            h.a
              .attr('href', AppRoute.Note.href({ params: { noteId: note.id } }))
              .class(
                'flex items-start gap-2.5 border-t border-base-content/8 px-3 py-2 no-underline transition-colors first:border-t-0 hover:bg-base-content/[0.04]',
              )
              .children(
                h.span
                  .attr('aria-hidden', 'true')
                  .class('mt-2 size-2 flex-none rounded-full bg-primary/60'),
                h.span
                  .class('grid min-w-0 gap-px')
                  .children(
                    h.span
                      .class(
                        'text-[0.9rem] font-semibold leading-6 break-words',
                      )
                      .children(note.title),
                    note.excerpt === ''
                      ? undefined
                      : h.span
                          .class(
                            'line-clamp-1 text-[0.78rem] leading-5 text-base-content/60',
                          )
                          .children(note.excerpt),
                  ),
                h.span
                  .attr('aria-hidden', 'true')
                  .class('ms-auto mt-1 text-base-content/35')
                  .children(chevronLeftIcon(h, 'size-4')),
              ),
          ),
        ),
      ),
  })

const HABIT_TOGGLE_CLASS =
  'grid size-10 flex-none place-items-center rounded-full border-[1.5px] p-0 text-lg transition-colors hover:border-primary data-[status=blank]:border-base-300 data-[status=blank]:text-base-content/70 data-[status=done]:border-success data-[status=done]:bg-success/15 data-[status=done]:text-success data-[status=partial]:border-warning data-[status=partial]:bg-warning/15 data-[status=partial]:text-warning data-[status=missed]:border-error/50 data-[status=missed]:bg-error/10 data-[status=missed]:text-error'

const dotClass = (status: HabitEntryStatus | null): string => {
  if (status === 'done') {
    return 'bg-success'
  }

  if (status === 'partial') {
    return 'bg-warning'
  }

  if (status === 'missed') {
    return 'bg-error/60'
  }

  return 'bg-base-300'
}

const habitDots = (
  h: Html.H<TodayMessage>,
  board: DayBoard,
  habit: SyncSnapshot['mirror']['habits'][number],
) => {
  const entries = board.snapshot.mirror.habitEntries

  const cells = Array.map(board.week, cell => ({
    cell,
    status: habitEntryOn(entries, habit.id, cell.key)?.status ?? null,
  }))

  const doneCount = Array.filter(cells, cell => cell.status === 'done').length

  return h.span
    .attr('role', 'img')
    .attr(
      'aria-label',
      `این هفته ${localizeDigits(doneCount, digitsOf(board))} روز انجام شده`,
    )
    .class('flex items-center gap-1')
    .children(
      cells.map(({ cell, status }) =>
        h.span
          .key(cell.key)
          .attr('aria-hidden', 'true')
          .attr('title', `${cell.label}: ${habitStatusLabel(status)}`)
          .class(
            classNames(
              'size-2.5 rounded-full',
              dotClass(status),
              cell.isToday
                ? 'ring-2 ring-primary/30 ring-offset-1 ring-offset-base-100'
                : undefined,
            ),
          ),
      ),
    )
}

const habitRow = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  board: DayBoard,
  habit: SyncSnapshot['mirror']['habits'][number],
) => {
  const entry = habitEntryOn(
    board.snapshot.mirror.habitEntries,
    habit.id,
    board.selectedDay,
  )

  const status = entry?.status ?? null

  const stats = habitStatsFor(
    habit,
    board.snapshot.mirror.habitEntries,
    board.selectedDay,
    model.habitWindow,
  )

  const isBusy = Option.contains(model.maybeBusyHabitId, habit.id)
  const isMenuOpen = Option.contains(model.maybeHabitMenu, habit.id)

  return h.li
    .key(habit.id)
    .class(
      'flex items-center gap-2.5 rounded-xl border border-base-300/70 bg-base-200/40 p-2.5',
    )
    .children(
      actionButton(h, {
        variant: 'ghost',
        size: 'sm',
        circle: true,
        ariaLabel: `انجام ${habit.title}`,
        title: 'ثبت انجام امروز',
        disabled: isBusy,
        class: HABIT_TOGGLE_CLASS,
        onClick: TodayMessage.ClickedHabit({
          habitId: habit.id,
          title: habit.title,
        }),
      })
        .attr('data-status', status ?? 'blank')
        .children(
          h.span
            .attr('aria-hidden', 'true')
            .children(
              status === null ? (habit.icon ?? '•') : habitStatusIcon(status),
            ),
        ),
      h.div
        .class('grid min-w-0 flex-1 gap-1')
        .children(
          h.div
            .class('flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5')
            .children(
              h.strong
                .class('text-[0.92rem] font-semibold leading-6 break-words')
                .children(habit.title),
              h.span
                .class('text-[0.76rem] leading-5 text-base-content/60')
                .children(
                  habitFrequencyLabel(habit.frequency, digitsOf(board)),
                ),
            ),
          habitDots(h, board, habit),
        ),
      h.div.class('flex flex-none items-center gap-1').children(
        h.span
          .class(
            'rounded-full bg-warning/12 px-2 py-0.5 text-[0.72rem] leading-5 tabular-nums text-warning',
          )
          .children(`🔥 ${habitBadgeLabel(stats, digitsOf(board))}`),
        Menu(h, {
          key: `today-habit-menu-${habit.id}`,
          props: {
            open: isMenuOpen,
            items: HABIT_STATUS_ITEMS,
            side: 'bottom',
            align: 'end',
            sideOffset: 4,
          },
          onEmit: {
            RequestedOpen: () =>
              TodayMessage.RequestedOpenHabitMenu({ habitId: habit.id }),
            RequestedClose: () => TodayMessage.RequestedCloseHabitMenu(),
            Picked: ({ value }) =>
              Option.match(
                Schema.decodeUnknownOption(
                  Schema.Literals(['done', 'partial', 'missed']),
                )(value),
                {
                  onNone: () => undefined,
                  onSome: picked =>
                    TodayMessage.PickedHabitStatus({
                      habitId: habit.id,
                      title: habit.title,
                      status: picked,
                    }),
                },
              ),
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
          },
          view: menu =>
            h.div.class('contents').children(
              menu
                .trigger({
                  element: h.button
                    .attr('type', 'button')
                    .attr('aria-label', `وضعیت ${habit.title}`)
                    .class(
                      'grid size-8 place-items-center rounded-lg text-base-content/50 transition-colors hover:bg-base-300/60 hover:text-base-content',
                    ),
                })
                .children(moreIcon(h, 'size-4')),
              menu.positioner(h.div).children(
                menu
                  .popup(h.div)
                  .class('float-card z-[60] grid w-40 gap-1 p-1')
                  .children(
                    HABIT_STATUS_ITEMS.map(item =>
                      menu
                        .item({ element: h.div, value: item.value })
                        .class('menu-option')
                        .children(
                          status === item.value
                            ? `${item.label} ✓`
                            : item.label,
                        ),
                    ),
                  ),
              ),
            ),
        }),
      ),
    )
}

const habitsLane = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  board: DayBoard,
) => {
  const habits = board.snapshot.mirror.habits

  return habits.length === 0
    ? h.p
        .class(EMPTY_LANE_CLASS)
        .children('هنوز عادتی نساخته‌اید. یک عادت کوچک برای امروز کافی است.')
    : h.ul
        .class('m-0 grid list-none gap-2 p-3 pt-2')
        .children(habits.map(habit => habitRow(h, model, board, habit)))
}

const sectionPanel = (
  h: Html.H<TodayMessage>,
  model: TodayModel,
  board: DayBoard,
  section: DashboardSection,
  count: number,
) => {
  let body: View.Content<TodayMessage> | undefined

  if (section === 'tasks') {
    body = tasksLane(h, model, board)
  } else if (section === 'habits') {
    body = board.isToday ? habitsLane(h, model, board) : undefined
  } else if (section === 'notes') {
    body = notesLane(h, board)
  }

  if (body === undefined) {
    return undefined
  }

  return h.section
    .key(section)
    .attr('data-section', section)
    .attr('aria-labelledby', `today-${section}`)
    .class(
      'overflow-hidden rounded-2xl border border-base-300 bg-base-100 shadow-sm',
    )
    .children(
      h.header
        .class(
          'flex items-center justify-between gap-3 border-b border-base-content/8 px-3.5 py-2.5',
        )
        .children(
          h.h2
            .attr('id', `today-${section}`)
            .class('m-0 text-[1rem] font-bold tracking-tight')
            .children(SECTION_TITLES[section]),
          h.span
            .class(
              'inline-flex min-w-7 items-center justify-center rounded-full bg-primary/10 px-2.5 py-0.5 text-[0.72rem] font-semibold tabular-nums text-primary',
            )
            .attr(
              'aria-label',
              `${localizeDigits(count, digitsOf(board))} مورد`,
            )
            .children(localizeDigits(count, digitsOf(board))),
        ),
      h.div.class('block min-w-0').children(body),
    )
}

const railSection = (
  h: Html.H<TodayMessage>,
  title: string,
  body: View.Content<TodayMessage>,
) =>
  h.section
    .class('rounded-2xl border border-base-300 bg-base-100 p-4 shadow-sm')
    .children(
      h.h2
        .class(
          'm-0 mb-2 text-[0.72rem] font-bold uppercase tracking-wide text-base-content/60',
        )
        .children(title),
      body,
    )

const futureOccasions = (board: DayBoard) =>
  Array.take(
    Array.filter(
      upcomingOccasions(board.snapshot.mirror.occasions, board.view.today),
      entry => entry.occurrence !== null,
    ),
    3,
  )

const rail = (h: Html.H<TodayMessage>, board: DayBoard) => {
  const lists = Array.take(
    listSummaries(board.snapshot.mirror.lists, board.snapshot.mirror.listItems),
    3,
  )

  const occasions = futureOccasions(board)

  return h.aside
    .attr('aria-label', 'خلاصه‌ی امروز')
    .class('grid gap-4 lg:sticky lg:top-4')
    .children(
      lists.length === 0
        ? undefined
        : railSection(
            h,
            'فهرست‌ها',
            h.ul.class('m-0 grid list-none gap-1 p-0').children(
              lists.map(entry =>
                h.li.key(entry.list.id).children(
                  h.a
                    .attr(
                      'href',
                      AppRoute.List.href({
                        params: { listId: entry.list.id },
                      }),
                    )
                    .class(
                      'flex min-h-8 items-center justify-between gap-2 rounded-lg px-1 text-[0.82rem] no-underline hover:bg-base-content/5',
                    )
                    .children(
                      h.span
                        .class('min-w-0 truncate')
                        .children(entry.list.title),
                      h.span
                        .class(
                          'flex-none text-[0.72rem] tabular-nums text-base-content/60',
                        )
                        .children(
                          `${localizeDigits(entry.open, digitsOf(board))} باز`,
                        ),
                    ),
                ),
              ),
            ),
          ),
      occasions.length === 0
        ? undefined
        : railSection(
            h,
            'مناسبت‌های پیش‌رو',
            h.ul.class('m-0 grid list-none gap-1.5 p-0').children(
              occasions.map(({ occasion, occurrence }) =>
                h.li
                  .key(occasion.id)
                  .class('grid gap-px text-[0.82rem] leading-6')
                  .children(
                    h.span
                      .class('font-medium break-words')
                      .children(occasion.title),
                    h.span
                      .class('text-[0.72rem] text-base-content/60')
                      .children(
                        occurrence === null
                          ? 'گذشته'
                          : formatOccasionDate(occurrence, digitsOf(board)),
                      ),
                  ),
              ),
            ),
          ),
    )
}

// ── Page component ────────────────────────────────────────────────────────

const TodayProps = Schema.Struct({
  /** The resolved preferences the root read once for every page. */
  preferences: Preferences,
})

const TodayPageDef = Html.component({
  name: 'TodayPage',
  props: TodayProps,
  model: TodayModel,
  message: TodayMessage,
  queries: {
    mirror: {
      query: MirrorQuery,
      args: () => ({}),
      onChange: result =>
        AsyncResult.isSuccess(result) ? TodayMessage.ChangedReads() : undefined,
    },
    server: {
      query: TodayServerQuery,
      args: () => ({}),
      onChange: result =>
        AsyncResult.isSuccess(result) ? TodayMessage.ChangedReads() : undefined,
    },
  },
})

/** The deps-less page, for Story tests. */
export const TodayPageNoDeps = TodayPageDef.make({
  init: () => ({
    now: 0,
    isMenuOpen: false,
    maybeKind: Option.none(),
    maybeBusyHabitId: Option.none(),
    habitWindow: 7,
    isSaving: false,
    maybeError: Option.none(),
    announcement: '',
    maybePicker: Option.none(),
    maybeOpenSelect: Option.none(),
    maybeSelectedDay: Option.none(),
    isLateOpen: true,
    isDoneOpen: false,
    maybeEditTask: Option.none(),
    maybeFocusedTask: Option.none(),
    maybeHabitMenu: Option.none(),
    maybeUndo: Option.none(),
    quickKind: 'task',
    quickText: '',
    quickDue: Option.none(),
    task: initialTaskDraft(),
    habit: initialHabitDraft(),
    event: initialEventDraft(),
    occasion: initialOccasionDraft(),
    note: initialNoteDraft(),
  }),

  update: {
    TickedClock: ($, { now }) => $.evolve({ now }),

    ChangedReads: $ =>
      isServerBehind($.queries.server, $.queries.mirror)
        ? $.run(RefreshTodayServer.make())
        : $.model,

    RequestedOpenMenu: $ => $.evolve({ isMenuOpen: true }),
    RequestedCloseMenu: $ => $.evolve({ isMenuOpen: false }),

    PickedCreateKind: ($, { kind }) =>
      $.set({
        ...$.model,
        ...RESET_DRAFTS[kind]($.model),
        isMenuOpen: false,
        maybeKind: Option.some(kind),
        isSaving: false,
        maybeError: Option.none(),
        maybePicker: Option.none(),
        maybeOpenSelect: Option.none(),
      }),

    RequestedCloseCreate: $ =>
      $.evolve({
        maybeKind: Option.none(),
        isSaving: false,
        maybeError: Option.none(),
        maybePicker: Option.none(),
        maybeOpenSelect: Option.none(),
      }),

    RequestedOpenPicker: ($, { field, value }) =>
      $.evolve({
        maybePicker: Option.some({ field, value }),
        maybeOpenSelect: Option.none(),
      }),

    RequestedClosePicker: $ => $.evolve({ maybePicker: Option.none() }),

    PickedPickerValue: ($, { value }) => {
      const maybePicker = $.model.maybePicker

      if (Option.isNone(maybePicker)) {
        return $.model
      }

      const picker = maybePicker.value

      if (picker.field === 'taskDueEdit') {
        const closing = $.evolve({ maybePicker: Option.none() })

        return Option.match($.model.maybeEditTask, {
          onNone: () => closing,
          onSome: taskId =>
            value === ''
              ? closing
              : closing.run(
                  UpdateTaskDetails.make({
                    taskId,
                    dueDate: value,
                  }),
                ),
        })
      }

      return $.set({
        ...PICKER_WRITERS[picker.field]($.model, value),
        maybePicker: Option.none(),
      })
    },

    ClearedPickerValue: $ => {
      const maybePicker = $.model.maybePicker

      if (Option.isNone(maybePicker)) {
        return $.model
      }

      const picker = maybePicker.value

      if (picker.field === 'taskDueEdit') {
        const closing = $.evolve({ maybePicker: Option.none() })

        return Option.match($.model.maybeEditTask, {
          onNone: () => closing,
          onSome: taskId =>
            closing.run(UpdateTaskDetails.make({ taskId, dueDate: null })),
        })
      }

      return $.set({
        ...PICKER_WRITERS[picker.field]($.model, ''),
        maybePicker: Option.none(),
      })
    },

    RequestedOpenSelect: ($, { select }) =>
      $.evolve({ maybeOpenSelect: Option.some(select) }),

    RequestedCloseSelect: $ => $.evolve({ maybeOpenSelect: Option.none() }),

    UpdatedTaskTitle: ($, { value }) =>
      $.set({
        ...$.model,
        task: { ...$.model.task, title: value },
        maybeError: Option.none(),
      }),

    PickedTaskPriority: ($, { priority }) =>
      $.set({
        ...$.model,
        task: { ...$.model.task, priority },
        maybeOpenSelect: Option.none(),
      }),

    PickedTaskProject: ($, { projectId }) =>
      $.set({
        ...$.model,
        task: {
          ...$.model.task,
          projectId: projectId === '' ? Option.none() : Option.some(projectId),
        },
        maybeOpenSelect: Option.none(),
      }),

    UpdatedHabitTitle: ($, { value }) =>
      $.set({
        ...$.model,
        habit: { ...$.model.habit, title: value },
        maybeError: Option.none(),
      }),

    UpdatedHabitDescription: ($, { value }) =>
      $.set({
        ...$.model,
        habit: { ...$.model.habit, description: value },
      }),

    PickedHabitMode: ($, { mode }) =>
      $.set({
        ...$.model,
        habit: { ...$.model.habit, mode },
      }),

    ToggledHabitWeekdays: ($, { days }) =>
      days.length === 0
        ? $.model
        : $.set({
            ...$.model,
            habit: { ...$.model.habit, weekdays: days },
          }),

    PickedHabitTimes: ($, { value }) =>
      $.set({
        ...$.model,
        habit: { ...$.model.habit, timesPerWeek: value },
      }),

    ToggledHabitReminder: ($, { enabled }) =>
      $.set({
        ...$.model,
        habit: {
          ...$.model.habit,
          hasReminder: enabled,
          reminderTime:
            enabled && Option.isNone($.model.habit.reminderTime)
              ? Option.some('09:00')
              : $.model.habit.reminderTime,
        },
      }),

    PickedHabitIcon: ($, { icon }) =>
      $.set({
        ...$.model,
        habit: { ...$.model.habit, icon },
      }),

    PickedHabitColor: ($, { color }) =>
      $.set({
        ...$.model,
        habit: { ...$.model.habit, color },
      }),

    UpdatedEventTitle: ($, { value }) =>
      $.set({
        ...$.model,
        event: { ...$.model.event, title: value },
        maybeError: Option.none(),
      }),

    ToggledEventAllDay: ($, { allDay }) =>
      $.set({
        ...$.model,
        event: { ...$.model.event, allDay },
      }),

    UpdatedOccasionTitle: ($, { value }) =>
      $.set({
        ...$.model,
        occasion: { ...$.model.occasion, title: value },
        maybeError: Option.none(),
      }),

    PickedOccasionAdvance: ($, { advance }) =>
      $.set({
        ...$.model,
        occasion: { ...$.model.occasion, advance },
        maybeOpenSelect: Option.none(),
      }),

    ToggledOccasionYearly: ($, { yearly }) =>
      $.set({
        ...$.model,
        occasion: { ...$.model.occasion, yearly },
      }),

    UpdatedNoteTitle: ($, { value }) =>
      $.set({
        ...$.model,
        note: { ...$.model.note, title: value },
        maybeError: Option.none(),
      }),

    UpdatedNoteText: ($, { value }) =>
      $.set({
        ...$.model,
        note: { ...$.model.note, text: value },
        maybeError: Option.none(),
      }),

    SubmittedCreate: $ => {
      if ($.model.isSaving || !canSubmit($.model)) {
        return $.model
      }

      const display = displayOf($.props.preferences)
      const kind = Option.getOrNull($.model.maybeKind)

      if (kind === null) {
        return $.model
      }

      const saving = $.set({
        ...$.model,
        isSaving: true,
        maybeError: Option.none(),
        maybeOpenSelect: Option.none(),
      })

      if (kind === 'task') {
        return saving.run(
          CreateTask.make({
            title: $.model.task.title,
            dueDate: $.model.task.dueDate,
            priority: $.model.task.priority,
            projectId: $.model.task.projectId,
            timeZone: display.timeZone,
          }),
        )
      }

      if (kind === 'habit') {
        return saving.run(
          CreateHabit.make({
            title: $.model.habit.title,
            description: $.model.habit.description,
            mode: $.model.habit.mode,
            weekdays: $.model.habit.weekdays,
            timesPerWeek: $.model.habit.timesPerWeek,
            reminderTime: $.model.habit.hasReminder
              ? $.model.habit.reminderTime
              : Option.none(),
            icon: $.model.habit.icon,
            color: $.model.habit.color,
            timeZone: display.timeZone,
          }),
        )
      }

      if (kind === 'event') {
        return saving.run(
          CreateEvent.make({
            title: $.model.event.title,
            date: Option.getOrElse($.model.event.date, () => ''),
            allDay: $.model.event.allDay,
            startTime: Option.getOrElse($.model.event.startTime, () => '09:00'),
            endTime: Option.getOrElse($.model.event.endTime, () => '10:00'),
            timeZone: display.timeZone,
          }),
        )
      }

      if (kind === 'occasion') {
        return saving.run(
          CreateOccasion.make({
            title: $.model.occasion.title,
            originDate: Option.getOrElse($.model.occasion.originDate, () => ''),
            timeZone: display.timeZone,
            yearly: $.model.occasion.yearly,
            advanceReminderDays: advanceDaysOf($.model.occasion.advance),
          }),
        )
      }

      return saving.run(
        CreateNote.make({
          title: $.model.note.title,
          text: $.model.note.text,
        }),
      )
    },

    CompletedCreate: ($, { kind, label }) =>
      $.set({
        ...$.model,
        ...RESET_DRAFTS[kind]($.model),
        maybeKind: Option.none(),
        isSaving: false,
        maybeError: Option.none(),
        maybePicker: Option.none(),
        maybeOpenSelect: Option.none(),
        quickText: '',
        quickDue: Option.none(),
        announcement: `ساخته شد: ${label}`,
      }),

    FailedCreate: ($, { message }) =>
      $.evolve({ isSaving: false, maybeError: Option.some(message) }),

    SelectedHabitWindow: ($, { window }) => $.evolve({ habitWindow: window }),

    SelectedDay: ($, { date }) =>
      $.evolve({
        maybeSelectedDay: Option.some(date),
        maybeEditTask: Option.none(),
        maybeFocusedTask: Option.none(),
      }),

    ClickedToday: $ =>
      $.evolve({
        maybeSelectedDay: Option.none(),
        maybeEditTask: Option.none(),
        maybeFocusedTask: Option.none(),
      }),

    ToggledLateGroup: $ => $.evolve({ isLateOpen: !$.model.isLateOpen }),

    ToggledDoneGroup: $ => $.evolve({ isDoneOpen: !$.model.isDoneOpen }),

    UpdatedQuickText: ($, { value }) => $.evolve({ quickText: value }),

    PickedQuickKind: ($, { kind }) => $.evolve({ quickKind: kind }),

    ClickedQuickDue: ($, { value }) =>
      $.evolve({ quickDue: Option.fromNullishOr(value) }),

    SubmittedQuickAdd: $ => {
      const title = $.model.quickText.trim()

      if ($.model.isSaving || title === '') {
        return $.model
      }

      const display = displayOf($.props.preferences)
      const bounds = boundsFor(display.timeZone, $.model.now)

      const day = Option.getOrElse($.model.quickDue, () =>
        Option.getOrElse($.model.maybeSelectedDay, () => bounds.today),
      )

      const saving = $.set({
        ...$.model,
        isSaving: true,
        maybeError: Option.none(),
      })

      const kind = $.model.quickKind

      if (kind === 'task') {
        return saving.run(
          CreateTask.make({
            title,
            dueDate: Option.some(day),
            priority: 'medium',
            projectId: Option.none(),
            timeZone: display.timeZone,
          }),
        )
      }

      if (kind === 'note') {
        return saving.run(CreateNote.make({ title, text: '' }))
      }

      if (kind === 'event') {
        return saving.run(
          CreateEvent.make({
            title,
            date: day,
            allDay: true,
            startTime: '09:00',
            endTime: '10:00',
            timeZone: display.timeZone,
          }),
        )
      }

      if (kind === 'occasion') {
        return saving.run(
          CreateOccasion.make({
            title,
            originDate: day,
            timeZone: display.timeZone,
            yearly: true,
            advanceReminderDays: Option.none(),
          }),
        )
      }

      return saving.run(
        CreateHabit.make({
          title,
          description: '',
          mode: 'daily',
          weekdays: [6, 1, 3],
          timesPerWeek: 3,
          reminderTime: Option.none(),
          icon: DEFAULT_HABIT_ICON,
          color: DEFAULT_HABIT_COLOR,
          timeZone: display.timeZone,
        }),
      )
    },

    ToggledTaskEditor: ($, { taskId }) =>
      $.evolve({
        maybeEditTask: Option.contains($.model.maybeEditTask, taskId)
          ? Option.none()
          : Option.some(taskId),
        maybePicker: Option.none(),
      }),

    FocusedTask: ($, { taskId }) =>
      $.evolve({ maybeFocusedTask: Option.some(taskId) }),

    ClickedTaskDue: ($, { taskId, dueDate }) =>
      $.evolve({ maybeError: Option.none() }).run(
        UpdateTaskDetails.make({ taskId, dueDate }),
      ),

    ClickedTaskPriority: ($, { taskId, priority }) =>
      $.evolve({ maybeError: Option.none() }).run(
        UpdateTaskDetails.make({ taskId, priority }),
      ),

    CompletedUpdateTask: $ => $.evolve({ announcement: 'کار به‌روز شد' }),

    FailedUpdateTask: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    PressedShortcut: ($, { key }) => {
      if (
        $.model.isMenuOpen ||
        Option.isSome($.model.maybeKind) ||
        Option.isSome($.model.maybePicker) ||
        Option.isSome($.model.maybeHabitMenu)
      ) {
        return $.model
      }

      if (key === 'c') {
        return $.run(focusQuickAdd())
      }

      const maybeSnapshot = AsyncResult.match($.queries.mirror, {
        onInitial: () => Option.none(),
        onFailure: () => Option.none(),
        onSuccess: ({ value }) =>
          value.status === 'ready' ? Option.some(value) : Option.none(),
      })

      if (Option.isNone(maybeSnapshot)) {
        return $.model
      }

      const snapshot = maybeSnapshot.value

      const display = displayOf($.props.preferences)
      const bounds = boundsFor(display.timeZone, $.model.now)

      const day = Option.getOrElse($.model.maybeSelectedDay, () => bounds.today)

      const dayTasks = tasksForDay(
        snapshot.mirror.tasks,
        day,
        display.timeZone,
        $.model.now,
      )

      const ids = [...dayTasks.late, ...dayTasks.active].map(task => task.id)

      if (ids.length === 0) {
        return $.model
      }

      const current = Option.match($.model.maybeFocusedTask, {
        onNone: () => -1,
        onSome: taskId => ids.indexOf(taskId),
      })

      const index =
        key === 'j'
          ? Math.min(ids.length - 1, current + 1)
          : Math.max(0, current === -1 ? ids.length - 1 : current - 1)

      return Option.match(Option.fromNullishOr(ids[index]), {
        onNone: () => $.model,
        onSome: taskId =>
          $.evolve({ maybeFocusedTask: Option.some(taskId) }).run(
            focusTaskRow(taskId),
          ),
      })
    },

    ClickedCompleteTask: ($, { taskId, title, startedAt }) =>
      $.evolve({
        maybeError: Option.none(),
        maybeEditTask: Option.none(),
      }).run(CompleteTask.make({ taskId, title, startedAt })),

    CompletedCompleteTask: ($, { taskId, title, startedAt }) =>
      $.evolve({
        announcement: `انجام شد: ${title}`,
        maybeUndo: Option.some({ taskId, title, startedAt }),
        maybeFocusedTask: Option.none(),
      }),

    FailedCompleteTask: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    ClickedUndoComplete: ($, { taskId, title, startedAt }) =>
      $.evolve({ maybeUndo: Option.none() }).run(
        UndoCompleteTask.make({ taskId, title, startedAt }),
      ),

    CompletedUndoComplete: ($, { title }) =>
      $.evolve({
        announcement: `برگشت: ${title}`,
        maybeUndo: Option.none(),
      }),

    FailedUndoComplete: ($, { message }) =>
      $.evolve({
        maybeError: Option.some(message),
        maybeUndo: Option.none(),
      }),

    DismissedUndo: $ => $.evolve({ maybeUndo: Option.none() }),

    RequestedOpenHabitMenu: ($, { habitId }) =>
      $.evolve({ maybeHabitMenu: Option.some(habitId) }),

    RequestedCloseHabitMenu: $ => $.evolve({ maybeHabitMenu: Option.none() }),

    ClickedMoveToTomorrow: ($, { taskId, title }) => {
      const display = displayOf($.props.preferences)
      const bounds = boundsFor(display.timeZone, $.model.now)

      return $.evolve({
        maybeError: Option.none(),
        maybeEditTask: Option.none(),
      }).run(
        MoveToTomorrow.make({
          taskId,
          title,
          tomorrow: bounds.tomorrow,
          timeZone: display.timeZone,
        }),
      )
    },

    CompletedMoveToTomorrow: ($, { title }) =>
      $.evolve({ announcement: `به فردا منتقل شد: ${title}` }),

    FailedMoveToTomorrow: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    ClickedHabit: ($, { habitId, title }) => {
      if (Option.isSome($.model.maybeBusyHabitId)) {
        return $.model
      }

      const display = displayOf($.props.preferences)

      return $.evolve({
        maybeBusyHabitId: Option.some(habitId),
        maybeError: Option.none(),
      }).run(
        TapHabit.make({
          habitId,
          title,
          localDate: todayOf($.model.now, display.timeZone),
          timeZone: display.timeZone,
          status: 'done',
        }),
      )
    },

    PickedHabitStatus: ($, { habitId, title, status }) => {
      if (Option.isSome($.model.maybeBusyHabitId)) {
        return $.model
      }

      const display = displayOf($.props.preferences)

      return $.evolve({
        maybeBusyHabitId: Option.some(habitId),
        maybeError: Option.none(),
      }).run(
        TapHabit.make({
          habitId,
          title,
          localDate: todayOf($.model.now, display.timeZone),
          timeZone: display.timeZone,
          status,
        }),
      )
    },

    CompletedTapHabit: ($, { title, status }) =>
      $.evolve({
        maybeBusyHabitId: Option.none(),
        maybeError: Option.none(),
        maybeHabitMenu: Option.none(),
        announcement: `${title}: ${habitStatusLabel(status)}`,
      }),

    FailedTapHabit: ($, { message }) =>
      $.evolve({
        maybeBusyHabitId: Option.none(),
        maybeError: Option.some(message),
      }),
  },

  subscriptions: ({ model }) => [
    clockSubscription,
    shortcutSubscription,
    undoSubscription(model),
  ],

  head: () => [Head.title('امروز | تالی')],

  view: (h, model) =>
    AsyncResult.match(h.queries.mirror, {
      onInitial: () =>
        h.div.class('page-wrap grid gap-5').children(
          PageHeader(h, {
            title: 'امروز',
            subtitle: 'نمای روز، از حافظهٔ محلی همین دستگاه.',
          }),
          h.p
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .children(
              h.span.class('spinner spinner-sm'),
              'در حال خواندن امروز…',
            ),
        ),
      onFailure: () =>
        h.div.class('page-wrap grid gap-5').children(
          PageHeader(h, {
            title: 'امروز',
            subtitle: 'نمای روز، از حافظهٔ محلی همین دستگاه.',
          }),
          EmptyState(h, 'حافظه‌ی محلی باز نشد.'),
        ),
      onSuccess: ({ value: snapshot }) => {
        const display = displayOf(h.props.preferences)
        const order = sectionOrderFor(h.props.preferences)
        const bounds = boundsFor(display.timeZone, model.now)

        const selectedDay = Option.getOrElse(
          model.maybeSelectedDay,
          () => bounds.today,
        )

        const isToday = selectedDay === bounds.today

        const week = weekDaysFor(
          bounds.today,
          display.weekStart,
          display.digits,
        )

        const maybeServer = currentServerRead(h.queries.server, snapshot)

        const view = todayView({
          maybeServer,
          mirror: snapshot.mirror,
          pendingKeys: snapshot.pendingKeys,
          dirtyKeys: [],
          isOnline: snapshot.isOnline,
          timeZone: display.timeZone,
          now: model.now,
        })

        const dayTasks = tasksForDay(
          snapshot.mirror.tasks,
          selectedDay,
          display.timeZone,
          model.now,
        )

        // Today merges the server read model with the mirror; another day is
        // mirror-only, so the strip works offline.
        const late = isToday
          ? Array.filter(
              view.tasks,
              task => task.status !== 'done' && isOverdue(task, bounds),
            )
          : []

        const active = orderedTasks(
          isToday
            ? Array.filter(
                view.tasks,
                task => task.status !== 'done' && !isOverdue(task, bounds),
              )
            : dayTasks.active,
          display.timeZone,
        )

        const done = dayTasks.done

        const board: DayBoard = {
          snapshot,
          view,
          bounds,
          display,
          selectedDay,
          isToday,
          week,
          late,
          active,
          done,
          now: model.now,
        }

        const total = late.length + active.length + done.length

        const counts: Readonly<Record<DashboardSection, number>> = {
          tasks: late.length + active.length,
          habits: snapshot.mirror.habits.length,
          notes: view.notes.length,
          events: 0,
          reminders: 0,
        }

        const hasRail =
          snapshot.mirror.lists.length > 0 || futureOccasions(board).length > 0

        return h.div.class('page-wrap grid gap-5').children(
          PageHeader(h, {
            title: isToday
              ? 'امروز'
              : formatTodayHeading(selectedDay, display.digits),
            subtitle: isToday
              ? formatTodayHeading(selectedDay, display.digits)
              : 'برنامهٔ این روز',
            actions: progressRing(h, board, done.length, total),
          }),
          snapshot.isOnline
            ? undefined
            : h.p
                .attr('role', 'status')
                .class('notice notice-warning m-0')
                .children(
                  'آفلاین هستید: نمایش از حافظهٔ محلی است و تغییرها بعداً همگام می‌شوند.',
                ),
          snapshot.pending > 0
            ? h.p
                .attr('role', 'status')
                .attr('aria-live', 'polite')
                .class('m-0 text-[0.78rem] leading-6 text-base-content/70')
                .children(
                  `${localizeDigits(snapshot.pending, display.digits)} تغییر در صف همگام‌سازی است.`,
                )
            : undefined,
          snapshot.status === 'failed'
            ? InlineAlert(
                h,
                Option.getOrUndefined(snapshot.maybeError) ??
                  'حافظه‌ی محلی باز نشد.',
              )
            : undefined,
          InlineAlert(h, Option.getOrUndefined(model.maybeError)),
          h.div
            .class(
              hasRail
                ? 'grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]'
                : 'grid items-start gap-5',
            )
            .children(
              h.div.class('grid min-w-0 gap-4').children(
                overview(h, board),
                quickAdd(h, model, board),
                nextUp(h, model, board),
                order.map(section =>
                  sectionPanel(h, model, board, section, counts[section]),
                ),
              ),
              hasRail ? rail(h, board) : undefined,
            ),
          announcement(h, model.announcement),
          createMenu(h, model),
          createDialog(h, model, display, snapshot),
          pickerDialog(h, model, display),
        )
      },
    }),
})

export const TodayPage = TodayPageNoDeps.pipe(
  Component.provide([
    MirrorQuery.layer,
    TodayServerQuery.layer,
    RefreshTodayServer.layer,
    CompleteTask.layer,
    UndoCompleteTask.layer,
    UpdateTaskDetails.layer,
    MoveToTomorrow.layer,
    TapHabit.layer,
    CreateTask.layer,
    CreateHabit.layer,
    CreateEvent.layer,
    CreateOccasion.layer,
    CreateNote.layer,
  ]),
)
