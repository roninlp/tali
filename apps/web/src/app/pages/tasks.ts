import {
  Array,
  Clock,
  Duration,
  Effect,
  Match,
  Option,
  Schema,
  Stream,
} from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import {
  Button,
  Checkbox,
  CheckboxGroup,
  Collapsible,
  Dialog,
  Field,
  Form,
  Menu,
  RadioGroup,
  Select,
} from 'effect/ui/kit'

import { localizeDigits, resolveTimeZone, uuidV7 } from '@tali/domain'
import type { TaskBucketBounds } from '@tali/domain'

import {
  completeTaskInMirror,
  createTaskInMirror,
  moveTaskInMirror,
  undoTaskInMirror,
  updateTaskInMirror,
} from '../../lib/task-writes'
import type { ProjectRow, TagRow, TaskRow } from '../../mirror'
import { pendingIdSetOf } from '../../mirror'
import {
  BOARD_COPY,
  DATE_OPTIONS,
  DEFAULT_TASK_VIEW,
  GROUP_TITLES,
  PRIORITY_CHOICES,
  PRIORITY_OPTIONS,
  ProjectFilter,
  SORT_FIELD_LABELS,
  STATUS_LABELS,
  STATUS_OPTIONS,
  TASK_SORT_FIELDS,
  TaskFilters,
  TaskPriority,
  TaskSort,
  TaskSortField,
  TaskStatusOption,
  activeFilterCount,
  boundsFor,
  buildTaskView,
  dateFilterOf,
  dueLabel,
  formatCompletionTime,
  liveTasks,
  priorityFilterOf,
  priorityLabel,
  priorityOf,
  projectCountsOf,
  projectOf,
  recentCompletions,
  shiftLocalDate,
  sortFieldOf,
  statusFilterOf,
  tagColor,
  tagsOfTask,
  validTimeZone,
} from '../../page/tasks-model'
import type { TaskBoard, TaskView } from '../../page/tasks-model'
import {
  cacheTaskViewSettings,
  readTaskViewSettings,
} from '../../page/tasks-view-cache'
import { DEFAULT_DIGITS, Digits, Preferences } from '../../preferences-model'
import { MirrorQuery, Sync } from '../data/sync'
import type { SyncSnapshot } from '../data/sync'
import { actionButton } from '../ui/button'
import { ConfirmDialog } from '../ui/confirm'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { textAreaField, textField } from '../ui/field'
import {
  calendarIcon,
  tasksIcon,
  todayIcon,
  checkIcon,
  chevronDownIcon,
  moreIcon,
  plusIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import { JalaliPicker, pickerDisplayValue, pickerTrigger } from '../ui/picker'
import { dueShortcuts, focusEntry, quickEntry } from '../ui/quick-entry'

/**
 * `/tasks`, the mirror-first board, ported from the Foldkit
 * `src/page/tasks{, -view, -model}.ts` screen.
 *
 * `MirrorQuery` is the one read: rows, counts, pending keys and connectivity
 * all come from the live snapshot, so the board is correct offline and redraws
 * the moment a local write commits. Every write is a page-local
 * `Command.Service` over `Sync.write` and `lib/task-writes.ts`; nothing here
 * calls RPC.
 *
 * The board keeps the legacy shape: three day-bucket columns (today/overdue,
 * upcoming, no date) under the shared filter and sort controls. Filters and
 * the sort are a device preference, so they are read from and written back to
 * `tasks-view-cache` under the signed-in user's id.
 *
 * Differences from the Foldkit screen, all deliberate: the inline row editor
 * and the quick-add form are now one create dialog and one edit dialog (with
 * the house Jalali picker); the private/shared toggle waits for the edit
 * dialog's save instead of writing on its own; and completing a task shows an
 * inline undo row rather than a toast.
 */

// -- Props, message kinds and events --

const TasksProps = Schema.Struct({
  /** The signed-in account; the saved-view cache is keyed by it. */
  userId: Schema.String,
  /** The resolved display preferences the root read once for every page. */
  preferences: Preferences,
})

export type TasksProps = typeof TasksProps.Type

const TaskSelectKey = Schema.Literals([
  'filter-project',
  'filter-priority',
  'filter-status',
  'filter-date',
  'filter-sort',
  'create-project',
  'edit-project',
])

type TaskSelectKey = typeof TaskSelectKey.Type

const TaskDateTarget = Schema.Literals(['create', 'edit', 'quick'])

type TaskDateTarget = typeof TaskDateTarget.Type

const TaskMenuAction = Schema.Literals([
  'edit',
  'start',
  'stop',
  'today',
  'tomorrow',
  'nextWeek',
  'undated',
  'delete',
])

type TaskMenuAction = typeof TaskMenuAction.Type

const CompletedTask = Schema.Struct({
  taskId: Schema.String,
  title: Schema.String,
  maybeStartedAt: Schema.Option(Schema.String),
})

type CompletedTask = typeof CompletedTask.Type

const PendingDelete = Schema.Struct({
  taskId: Schema.String,
  title: Schema.String,
})

type PendingDelete = typeof PendingDelete.Type

export const TasksMessage = UiSchema.TaggedEnum({
  TickedClock: { now: Schema.Int },

  OpenedSelect: { key: TaskSelectKey },
  ClosedSelect: {},
  SelectedProjectFilter: { value: Schema.String },
  SelectedPriorityFilter: { value: Schema.String },
  SelectedStatusFilter: { value: Schema.String },
  SelectedDateFilter: { value: Schema.String },
  SelectedSortField: { value: Schema.String },
  ToggledSortDirection: {},
  ToggledFilterTags: { tagIds: Schema.Array(Schema.String) },
  ClickedClearFilters: {},

  RequestedOpenCreate: {},
  RequestedCloseCreate: {},
  UpdatedQuickTitle: { value: Schema.String },
  ClickedAddToBoard: { due: Schema.String },
  SubmittedQuickTask: {},
  UpdatedCreateTitle: { value: Schema.String },
  SelectedCreatePriority: { value: Schema.String },
  SelectedCreateProject: { value: Schema.String },
  ToggledCreateTags: { tagIds: Schema.Array(Schema.String) },
  RequestedQuickDate: {},
  RequestedCreateDate: {},
  RequestedEditDate: {},
  RequestedCloseTaskDate: {},
  PickedTaskDate: { target: TaskDateTarget, value: Schema.String },
  ClearedTaskDate: { target: TaskDateTarget },
  SubmittedCreateTask: {},
  CompletedCreateTask: { taskId: Schema.String, title: Schema.String },
  FailedCreateTask: { message: Schema.String },

  RequestedOpenEdit: {
    taskId: Schema.String,
    title: Schema.String,
    description: Schema.String,
    dueDate: Schema.String,
    status: TaskStatusOption,
    priority: TaskPriority,
    maybeProjectId: Schema.Option(Schema.String),
    tagIds: Schema.Array(Schema.String),
  },
  RequestedCloseEdit: {},
  UpdatedEditTitle: { value: Schema.String },
  UpdatedEditDescription: { value: Schema.String },
  SelectedEditPriority: { value: Schema.String },
  SelectedEditStatus: { value: Schema.String },
  SelectedEditProject: { value: Schema.String },
  ToggledEditTags: { tagIds: Schema.Array(Schema.String) },
  SubmittedSaveTask: {},
  CompletedSaveTask: { title: Schema.String },
  FailedSaveTask: { message: Schema.String },

  ClickedCompleteTask: {
    taskId: Schema.String,
    title: Schema.String,
    maybeStartedAt: Schema.Option(Schema.String),
  },
  CompletedCompleteTask: {
    taskId: Schema.String,
    title: Schema.String,
    maybeStartedAt: Schema.Option(Schema.String),
  },
  FailedCompleteTask: { message: Schema.String },

  ClickedUndoTask: {
    taskId: Schema.String,
    title: Schema.String,
    maybeStartedAt: Schema.Option(Schema.String),
  },
  CompletedUndoTask: { title: Schema.String },
  FailedUndoTask: { message: Schema.String },

  ClickedMoveTask: {
    taskId: Schema.String,
    title: Schema.String,
    maybeDueDate: Schema.Option(Schema.String),
  },
  CompletedMoveTask: { title: Schema.String },
  FailedMoveTask: { message: Schema.String },

  ClickedStartTask: { taskId: Schema.String, title: Schema.String },
  ClickedStopTask: { taskId: Schema.String, title: Schema.String },
  CompletedSetTaskStatus: { title: Schema.String, status: TaskStatusOption },
  FailedSetTaskStatus: { message: Schema.String },

  RequestedOpenTaskMenu: { taskId: Schema.String },
  RequestedCloseTaskMenu: {},

  ClickedDeleteTask: { taskId: Schema.String, title: Schema.String },
  RequestedCloseDelete: {},
  ConfirmedDeleteTask: {},
  CompletedDeleteTask: { title: Schema.String },
  FailedDeleteTask: { message: Schema.String },

  ToggledFilters: {},
  ToggledHistory: { open: Schema.Boolean },

  CompletedSaveTaskView: {},
  FailedSaveTaskView: { message: Schema.String },
})

export type TasksMessage = typeof TasksMessage.Type

// -- Commands --

/** Mint the row offline and commit the mirror row plus its outbox entry. */
export class CreateTask extends Command.Service<CreateTask>()(
  'tasks/CreateTask',
  {
    args: {
      title: Schema.String,
      maybeDueDate: Schema.Option(Schema.String),
      priority: TaskPriority,
      maybeProjectId: Schema.Option(Schema.String),
      tagIds: Schema.Array(Schema.String),
      timeZone: Schema.String,
    },
    success: TasksMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly title: string
        readonly maybeDueDate: Option.Option<string>
        readonly priority: TaskPriority
        readonly maybeProjectId: Option.Option<string>
        readonly tagIds: ReadonlyArray<string>
        readonly timeZone: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          const taskId = yield* sync.write((store, instant) =>
            createTaskInMirror(
              store,
              {
                title: draft.title,
                dueDate: Option.getOrNull(draft.maybeDueDate),
                priority: draft.priority,
                projectId: Option.getOrNull(draft.maybeProjectId),
                tagIds: draft.tagIds,
                timeZone: validTimeZone(draft.timeZone),
              },
              uuidV7(now),
              instant,
            ),
          )

          return taskId
        }).pipe(
          Effect.match({
            onSuccess: taskId =>
              TasksMessage.CompletedCreateTask({
                taskId,
                title: draft.title.trim(),
              }),
            onFailure: error =>
              TasksMessage.FailedCreateTask({ message: error.message }),
          }),
        )
    }),
  )
}

/** Complete locally; the sync registry's done-wins merge stamps the server time. */
export class CompleteTask extends Command.Service<CompleteTask>()(
  'tasks/CompleteTask',
  {
    args: {
      taskId: Schema.String,
      title: Schema.String,
      maybeStartedAt: Schema.Option(Schema.String),
    },
    success: TasksMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (task: {
        readonly taskId: string
        readonly title: string
        readonly maybeStartedAt: Option.Option<string>
      }) =>
        sync
          .write((store, now) => completeTaskInMirror(store, task.taskId, now))
          .pipe(
            Effect.match({
              onSuccess: () =>
                TasksMessage.CompletedCompleteTask({
                  taskId: task.taskId,
                  title: task.title,
                  maybeStartedAt: task.maybeStartedAt,
                }),
              onFailure: error =>
                TasksMessage.FailedCompleteTask({ message: error.message }),
            }),
          )
    }),
  )
}

/** Undo a completion: a started task returns to doing, everything else to todo. */
export class UndoTask extends Command.Service<UndoTask>()('tasks/UndoTask', {
  args: {
    taskId: Schema.String,
    title: Schema.String,
    maybeStartedAt: Schema.Option(Schema.String),
  },
  success: TasksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (task: {
        readonly taskId: string
        readonly title: string
        readonly maybeStartedAt: Option.Option<string>
      }) =>
        sync
          .write((store, now) =>
            undoTaskInMirror(
              store,
              {
                id: task.taskId,
                startedAt: Option.getOrNull(task.maybeStartedAt),
              },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                TasksMessage.CompletedUndoTask({ title: task.title }),
              onFailure: error =>
                TasksMessage.FailedUndoTask({ message: error.message }),
            }),
          )
    }),
  )
}

/** Move a task to a wall date, or to the no-date inbox with `None`. */
export class MoveTask extends Command.Service<MoveTask>()('tasks/MoveTask', {
  args: {
    taskId: Schema.String,
    title: Schema.String,
    maybeDueDate: Schema.Option(Schema.String),
    timeZone: Schema.String,
  },
  success: TasksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (move: {
        readonly taskId: string
        readonly title: string
        readonly maybeDueDate: Option.Option<string>
        readonly timeZone: string
      }) =>
        sync
          .write((store, now) =>
            moveTaskInMirror(
              store,
              move.taskId,
              Option.getOrNull(move.maybeDueDate),
              validTimeZone(move.timeZone),
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                TasksMessage.CompletedMoveTask({ title: move.title }),
              onFailure: error =>
                TasksMessage.FailedMoveTask({ message: error.message }),
            }),
          )
    }),
  )
}

/** Start (`doing`) or stop (`todo`) a task from its row menu. */
export class SetTaskStatus extends Command.Service<SetTaskStatus>()(
  'tasks/SetTaskStatus',
  {
    args: {
      taskId: Schema.String,
      title: Schema.String,
      status: TaskStatusOption,
    },
    success: TasksMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly taskId: string
        readonly title: string
        readonly status: TaskStatusOption
      }) =>
        sync
          .write((store, now) =>
            updateTaskInMirror(
              store,
              change.taskId,
              { status: change.status },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                TasksMessage.CompletedSetTaskStatus({
                  title: change.title,
                  status: change.status,
                }),
              onFailure: error =>
                TasksMessage.FailedSetTaskStatus({ message: error.message }),
            }),
          )
    }),
  )
}

/** Save every field the edit dialog accumulated in one write. */
export class SaveTask extends Command.Service<SaveTask>()('tasks/SaveTask', {
  args: {
    taskId: Schema.String,
    title: Schema.String,
    maybeDescription: Schema.Option(Schema.String),
    maybeDueDate: Schema.Option(Schema.String),
    status: TaskStatusOption,
    priority: TaskPriority,
    maybeProjectId: Schema.Option(Schema.String),
    tagIds: Schema.Array(Schema.String),
  },
  success: TasksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (edit: {
        readonly taskId: string
        readonly title: string
        readonly maybeDescription: Option.Option<string>
        readonly maybeDueDate: Option.Option<string>
        readonly status: TaskStatusOption
        readonly priority: TaskPriority
        readonly maybeProjectId: Option.Option<string>
        readonly tagIds: ReadonlyArray<string>
      }) =>
        sync
          .write((store, now) =>
            updateTaskInMirror(
              store,
              edit.taskId,
              {
                title: edit.title,
                description: Option.getOrNull(edit.maybeDescription),
                dueDate: Option.getOrNull(edit.maybeDueDate),
                status: edit.status,
                priority: edit.priority,
                projectId: Option.getOrNull(edit.maybeProjectId),
                tagIds: edit.tagIds,
              },
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                TasksMessage.CompletedSaveTask({ title: edit.title }),
              onFailure: error =>
                TasksMessage.FailedSaveTask({ message: error.message }),
            }),
          )
    }),
  )
}

/** Soft-delete the row and its outbox entry together. */
export class DeleteTask extends Command.Service<DeleteTask>()(
  'tasks/DeleteTask',
  {
    args: { taskId: Schema.String, title: Schema.String },
    success: TasksMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (task: { readonly taskId: string; readonly title: string }) =>
        sync
          .write((store, now) =>
            store
              .writeLocal({
                entityType: 'task',
                entityId: task.taskId,
                op: 'delete',
                patch: {},
                now,
              })
              .then(() => undefined),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                TasksMessage.CompletedDeleteTask({ title: task.title }),
              onFailure: error =>
                TasksMessage.FailedDeleteTask({ message: error.message }),
            }),
          )
    }),
  )
}

/** Persist the board view as this device's preference for one account. */
export class SaveTaskView extends Command.Service<SaveTaskView>()(
  'tasks/SaveTaskView',
  {
    args: {
      userId: Schema.String,
      filters: TaskFilters,
      sort: TaskSort,
    },
    success: TasksMessage,
  },
) {
  static readonly layer = this.toLayer(
    (view: {
      readonly userId: string
      readonly filters: TaskFilters
      readonly sort: TaskSort
    }) =>
      Effect.sync(() => {
        cacheTaskViewSettings(view.userId, {
          filters: view.filters,
          sort: view.sort,
        })

        return TasksMessage.CompletedSaveTaskView()
      }),
  )
}

// -- Model --

const TasksModel = Schema.Struct({
  maybeNow: Schema.Option(Schema.Int),
  timeZone: Schema.String,
  digits: Digits,
  filters: TaskFilters,
  sort: TaskSort,
  maybeOpenSelect: Schema.Option(TaskSelectKey),
  quickTitle: Schema.String,
  // None follows today across midnight. An empty picker value means no date.
  quickDue: Schema.Option(Schema.String),
  isQuickCreating: Schema.Boolean,
  maybeCreatedId: Schema.Option(Schema.String),
  isCreateOpen: Schema.Boolean,
  createTitle: Schema.String,
  createDueDate: Schema.String,
  createPriority: TaskPriority,
  maybeCreateProjectId: Schema.Option(Schema.String),
  createTagIds: Schema.Array(Schema.String),
  isCreating: Schema.Boolean,
  maybeCreateError: Schema.Option(Schema.String),
  maybeEditingId: Schema.Option(Schema.String),
  editTitle: Schema.String,
  editDescription: Schema.String,
  editDueDate: Schema.String,
  editPriority: TaskPriority,
  editStatus: TaskStatusOption,
  maybeEditProjectId: Schema.Option(Schema.String),
  editTagIds: Schema.Array(Schema.String),
  isSavingEdit: Schema.Boolean,
  maybeEditError: Schema.Option(Schema.String),
  maybeOpenTaskMenu: Schema.Option(Schema.String),
  maybeTaskDateTarget: Schema.Option(TaskDateTarget),
  maybePendingDelete: Schema.Option(PendingDelete),
  maybeLastCompleted: Schema.Option(CompletedTask),
  filtersOpen: Schema.Boolean,
  isHistoryOpen: Schema.Boolean,
  maybeError: Schema.Option(Schema.String),
  announcement: Schema.String,
})

type TasksModel = typeof TasksModel.Type

const STATUS_EDITOR_ITEMS: ReadonlyArray<{
  readonly value: TaskStatusOption
  readonly label: string
}> = [
  { value: 'todo', label: STATUS_LABELS.todo },
  { value: 'doing', label: STATUS_LABELS.doing },
]

const SORT_ITEMS: ReadonlyArray<{
  readonly value: TaskSortField
  readonly label: string
}> = TASK_SORT_FIELDS.map(field => ({
  value: field,
  label: SORT_FIELD_LABELS[field],
}))

const TASK_MENU_LABELS: Readonly<Record<TaskMenuAction, string>> = {
  edit: 'ویرایش',
  start: 'شروع',
  stop: 'توقف',
  today: 'انتقال به امروز',
  tomorrow: 'انتقال به فردا',
  nextWeek: 'انتقال به هفتهٔ بعد',
  undated: 'حذف موعد',
  delete: 'حذف',
}

const decodeDigits = Schema.decodeUnknownOption(Digits)
const decodeMenuAction = Schema.decodeUnknownOption(TaskMenuAction)
const decodeStatusOption = Schema.decodeUnknownOption(TaskStatusOption)
const asSelectValue = Schema.decodeUnknownOption(Schema.String)

const digitsOf = (value: string): Digits =>
  Option.getOrElse(decodeDigits(value), () => DEFAULT_DIGITS)

const statusOptionOf = (value: string): TaskStatusOption =>
  Option.getOrElse(decodeStatusOption(value), () => 'todo')

const projectFilterOf = (value: string): ProjectFilter =>
  Match.value(value).pipe(
    Match.when('all', () => ProjectFilter.All()),
    Match.when('none', () => ProjectFilter.None()),
    Match.orElse(projectId => ProjectFilter.Project({ projectId })),
  )

const projectFilterValue = (filter: ProjectFilter): string =>
  ProjectFilter.match(filter, {
    All: () => 'all',
    None: () => 'none',
    Project: ({ projectId }) => projectId,
  })

const projectCountLabel = (count: number, digits: Digits): string =>
  count === 0 ? '' : ` (${localizeDigits(count, digits)})`

const filterProjectItems = (
  projects: ReadonlyArray<ProjectRow>,
  counts: ReadonlyMap<string, number>,
  digits: Digits,
): ReadonlyArray<{ readonly value: string; readonly label: string }> => [
  { value: 'all', label: 'همه‌ی کارها' },
  ...projects.map(project => ({
    value: project.id,
    label: `${project.title}${projectCountLabel(counts.get(project.id) ?? 0, digits)}`,
  })),
  { value: 'none', label: 'بدون پروژه' },
]

const projectChoices = (
  projects: ReadonlyArray<ProjectRow>,
): ReadonlyArray<{ readonly value: string; readonly label: string }> => [
  { value: '', label: 'بدون پروژه' },
  ...projects.map(project => ({ value: project.id, label: project.title })),
]

const todayOf = (model: TasksModel): string =>
  Option.match(model.maybeNow, {
    onNone: () => '',
    onSome: now => boundsFor(model.timeZone, now).today,
  })

const dateChange = (
  model: TasksModel,
  target: TaskDateTarget,
  value: string,
) => {
  const maybeTaskDateTarget = Option.none<TaskDateTarget>()

  if (target === 'quick') {
    return {
      maybeTaskDateTarget,
      quickDue:
        value === todayOf(model) ? Option.none<string>() : Option.some(value),
    }
  }

  return target === 'create'
    ? { maybeTaskDateTarget, createDueDate: value }
    : { maybeTaskDateTarget, editDueDate: value }
}

const quickDueOf = (model: TasksModel) =>
  Option.getOrElse(model.quickDue, () => todayOf(model))

const scheduleActions = (bounds: TaskBucketBounds) =>
  [
    { value: 'today', date: bounds.today },
    { value: 'tomorrow', date: bounds.tomorrow },
    { value: 'nextWeek', date: shiftLocalDate(bounds.today, 7) },
    { value: 'undated', date: null },
  ] as const

const taskMenuItems = (
  task: TaskRow,
  bounds: TaskBucketBounds,
): ReadonlyArray<{
  readonly value: TaskMenuAction
  readonly label: string
}> => [
  { value: 'edit', label: TASK_MENU_LABELS.edit },
  task.status === 'doing'
    ? { value: 'stop', label: TASK_MENU_LABELS.stop }
    : { value: 'start', label: TASK_MENU_LABELS.start },
  ...scheduleActions(bounds)
    .filter(item => item.date !== task.dueDate)
    .map(({ value }) => ({ value, label: TASK_MENU_LABELS[value] })),
  { value: 'delete', label: TASK_MENU_LABELS.delete },
]

const taskActionMessage = (
  task: TaskRow,
  action: TaskMenuAction,
  bounds: TaskBucketBounds,
): TasksMessage => {
  if (action === 'edit') {
    return TasksMessage.RequestedOpenEdit({
      taskId: task.id,
      title: task.title,
      description: task.description ?? '',
      dueDate: task.dueDate ?? '',
      status: task.status === 'doing' ? 'doing' : 'todo',
      priority: task.priority,
      maybeProjectId: Option.fromNullishOr(task.projectId),
      tagIds: task.tagIds,
    })
  }

  if (action === 'start') {
    return TasksMessage.ClickedStartTask({
      taskId: task.id,
      title: task.title,
    })
  }

  if (action === 'stop') {
    return TasksMessage.ClickedStopTask({
      taskId: task.id,
      title: task.title,
    })
  }

  if (action === 'delete') {
    return TasksMessage.ClickedDeleteTask({
      taskId: task.id,
      title: task.title,
    })
  }

  const destination = scheduleActions(bounds).find(
    item => item.value === action,
  )

  return TasksMessage.ClickedMoveTask({
    taskId: task.id,
    title: task.title,
    maybeDueDate: Option.fromNullishOr(destination?.date),
  })
}

// -- View pieces --

const CHIP_CLASS: string = [
  'inline-flex max-w-full items-center gap-1 rounded-full border border-base-300 bg-base-200 px-2 py-0.5 text-[0.7rem] leading-6 text-base-content/70 wrap-anywhere',
  'data-[tone=overdue]:border-warning/35 data-[tone=overdue]:bg-warning/12 data-[tone=overdue]:text-warning',
  'data-[tone=high]:border-error/30 data-[tone=high]:bg-error/10 data-[tone=high]:text-error',
  'data-[tone=error]:border-error/35 data-[tone=error]:bg-error/12 data-[tone=error]:text-error',
].join(' ')

const TAG_CLASS: string = [
  'inline-flex max-w-full items-center rounded-full border px-2 py-0.5 text-[0.72rem] leading-6 font-normal wrap-anywhere transition-colors',
  'border-[color:color-mix(in_oklch,var(--tag-color)_45%,var(--color-base-300))]',
  'bg-[color:color-mix(in_oklch,var(--tag-color)_12%,var(--color-base-100))]',
  'text-[color:color-mix(in_oklch,var(--tag-color)_70%,var(--color-base-content))]',
  'data-[checked]:bg-[color:color-mix(in_oklch,var(--tag-color)_30%,var(--color-base-100))]',
  'data-[checked]:font-semibold',
].join(' ')

const QUIET_CLASS = 'm-0 text-[0.78rem] leading-7 text-base-content/70'
const FIELD_LABEL_CLASS = 'text-sm font-medium text-base-content/70'

const DIALOG_VIEWPORT_CLASS =
  'fixed inset-0 z-[70] grid place-items-end p-0 sm:place-items-center sm:p-4'

const DIALOG_POPUP_CLASS =
  'app-dialog-popup app-dialog-sheet panel grid max-h-[calc(100dvh-1rem)] w-full max-w-lg gap-3 overflow-y-auto rounded-b-none rounded-t-3xl p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-lift sm:rounded-2xl sm:p-5'

const SEGMENTED_OPTION_CLASS =
  'segmented-option aria-checked:bg-base-100 aria-checked:font-semibold aria-checked:text-base-content aria-checked:shadow-panel'

const chip = <M>(h: Html.H<M>, label: string, tone?: string, title?: string) =>
  h.span
    .class(CHIP_CLASS)
    .attr('data-tone', tone)
    .attr('title', title)
    .children(label)

const tagList = (
  h: Html.H<TasksMessage>,
  config: {
    readonly key: string
    readonly label: string
    readonly tags: ReadonlyArray<TagRow>
    readonly selectedIds: ReadonlyArray<string>
    readonly disabled?: boolean
    readonly onChange: (tagIds: ReadonlyArray<string>) => TasksMessage
  },
) =>
  Field(h, {
    key: `${config.key}-field`,
    props: { disabled: config.disabled },
    view: field =>
      field.root(h.div.class('grid min-w-0 grid-cols-1 gap-1.5')).children(
        field.legend(h.span.class(FIELD_LABEL_CLASS)).children(config.label),
        config.tags.length === 0
          ? h.p.class(QUIET_CLASS).children('هنوز برچسبی ندارید.')
          : CheckboxGroup(h, {
              key: config.key,
              props: {
                value: config.selectedIds,
                disabled: config.disabled,
              },
              onEmit: {
                Updated: ({ value }) => config.onChange(value),
              },
              view: group =>
                group
                  .root(
                    field.group(
                      h.div.class(
                        'flex min-w-0 flex-wrap items-center gap-1.5',
                      ),
                    ),
                  )
                  .children(
                    config.tags.map(tag =>
                      h.label
                        .key(tag.id)
                        .class('inline-flex max-w-full items-center gap-1')
                        .children(
                          Checkbox(h, {
                            key: tag.id,
                            props: {
                              value: tag.id,
                              disabled: config.disabled,
                            },
                            view: checkbox =>
                              checkbox
                                .root(
                                  field.member(
                                    h.button
                                      .class(TAG_CLASS)
                                      .attr(
                                        'style',
                                        `--tag-color: ${tagColor(tag)}`,
                                      ),
                                  ),
                                )
                                .children(checkbox.indicator(h.span)),
                          }),
                          tag.name,
                        ),
                    ),
                  ),
            }),
      ),
  })

const taskSelect = (
  h: Html.H<TasksMessage>,
  config: {
    readonly key: TaskSelectKey
    readonly label: string
    readonly value: string
    readonly items: ReadonlyArray<{
      readonly value: string
      readonly label: string
    }>
    readonly isOpen: boolean
    readonly disabled?: boolean
    readonly onPick: (value: string) => TasksMessage
  },
) =>
  Select(h, {
    key: config.key,
    props: {
      open: config.isOpen,
      value: config.value,
      items: config.items,
      disabled: config.disabled === true,
    },
    onEmit: {
      RequestedOpen: () => TasksMessage.OpenedSelect({ key: config.key }),
      RequestedClose: () => TasksMessage.ClosedSelect(),
      Picked: ({ value }) =>
        config.onPick(Option.getOrElse(asSelectValue(value), () => '')),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class('grid min-w-0 grid-cols-1 gap-1.5').children(
        select.label(h.div).class(FIELD_LABEL_CLASS).children(config.label),
        h.div.children(
          select
            .trigger(
              h.button.class(
                'btn btn-sm btn-outline min-h-10 w-full justify-between font-normal',
              ),
            )
            .children(
              select.value(h.span).class('truncate text-start text-[0.82rem]'),
              select
                .icon(h.span)
                .children(chevronDownIcon(h, 'size-4 shrink-0')),
            ),
          select.positioner(h.div).children(
            select
              .popup(h.div)
              .class('float-card max-h-64 w-56 overflow-y-auto p-1')
              .children(
                config.items.map(item =>
                  select
                    .item({ element: h.div, value: item.value })
                    .class('menu-option')
                    .children(
                      select.itemText(h.div).children(item.label),
                      select
                        .itemIndicator({
                          element: h.span,
                          value: item.value,
                        })
                        ?.children(checkIcon(h, 'size-4')),
                    ),
                ),
              ),
          ),
        ),
      ),
  })

const segmentedField = (
  h: Html.H<TasksMessage>,
  config: {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly items: ReadonlyArray<{
      readonly value: string
      readonly label: string
    }>
    readonly disabled?: boolean
    readonly onPick: (value: string) => TasksMessage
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
            items: config.items,
            disabled: config.disabled,
          },
          onEmit: { Picked: ({ value }) => config.onPick(value) },
          view: group =>
            group.root(field.group(h.div.class('segmented'))).children(
              config.items.map(item =>
                group
                  .radio({
                    element: h.button.class(SEGMENTED_OPTION_CLASS),
                    value: item.value,
                  })
                  .children(item.label),
              ),
            ),
        }),
      ),
  })

const dueChip = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  view: TaskView,
  task: TaskRow,
) => {
  const isOverdue = task.dueDate !== null && task.dueDate < view.bounds.today

  return chip(
    h,
    dueLabel(task, view.bounds, model.digits),
    isOverdue ? 'overdue' : undefined,
  )
}

const taskMeta = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  view: TaskView,
  task: TaskRow,
  projects: ReadonlyArray<ProjectRow>,
  tags: ReadonlyArray<TagRow>,
) => {
  const project = projectOf(projects, task.projectId)

  return h.div
    .class(
      'ms-11 me-3 flex min-w-0 flex-wrap items-center gap-1 pb-2 empty:hidden',
    )
    .children(
      task.dueAt !== null ||
        (task.dueDate !== null &&
          task.dueDate !== view.bounds.today &&
          task.dueDate !== view.bounds.tomorrow)
        ? dueChip(h, model, view, task)
        : undefined,
      task.priority === 'high'
        ? chip(h, `اولویت: ${priorityLabel(task.priority)}`, 'high')
        : undefined,
      task.status === 'doing' ? chip(h, 'در حال انجام') : undefined,
      project === undefined ? undefined : chip(h, project.title),
      tagsOfTask(tags, task.tagIds).map(tag =>
        h.span
          .key(tag.id)
          .class(TAG_CLASS)
          .attr('style', `--tag-color: ${tagColor(tag)}`)
          .children(tag.name),
      ),
      task.hasSyncError
        ? chip(h, 'خطای همگام‌سازی', 'error', 'ذخیره در سرور ناموفق بود')
        : undefined,
    )
}

const taskMenu = (
  h: Html.H<TasksMessage>,
  task: TaskRow,
  isOpen: boolean,
  bounds: TaskBucketBounds,
) => {
  const items = taskMenuItems(task, bounds)

  return Menu(h, {
    key: `${task.id}-actions`,
    props: { open: isOpen, items, modal: false },
    onEmit: {
      RequestedOpen: () =>
        TasksMessage.RequestedOpenTaskMenu({ taskId: task.id }),
      RequestedClose: () => TasksMessage.RequestedCloseTaskMenu(),
      Picked: ({ value }) =>
        Option.match(decodeMenuAction(value), {
          onNone: () => undefined,
          onSome: action => taskActionMessage(task, action, bounds),
        }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: menu =>
      h.div.class('flex-none').children(
        menu
          .trigger({
            element: h.button.class(
              'btn btn-ghost btn-square size-11 text-base-content/70 aria-expanded:bg-base-200',
            ),
          })
          .attr('aria-label', `دستورهای ${task.title}`)
          .children(moreIcon(h, 'size-5')),
        menu.positioner(h.div).children(
          menu.popup(h.div.class('float-card w-44 p-1')).children(
            items.map(item =>
              menu
                .item({
                  element: h.div.class('menu-option'),
                  value: item.value,
                })
                .children(item.label),
            ),
          ),
        ),
      ),
  })
}

const taskRow = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  view: TaskView,
  task: TaskRow,
  projects: ReadonlyArray<ProjectRow>,
  tags: ReadonlyArray<TagRow>,
  pendingIds: ReadonlySet<string>,
) =>
  h.li
    .key(task.id)
    .attr('id', `task-${task.id}`)
    .class(
      'grid min-w-0 scroll-mt-24 grid-cols-1 border-t border-base-300/75 px-1.5 py-1 transition-colors hover:bg-base-200/50 target:bg-primary/10 sm:px-2',
    )
    .children(
      h.div.class('flex min-w-0 items-start').children(
        actionButton(h, {
          variant: 'ghost',
          square: true,
          ariaLabel: `انجام دادن: ${task.title}`,
          title: 'انجام دادن',
          class: 'group size-11 rounded-full hover:bg-transparent',
          onClick: TasksMessage.ClickedCompleteTask({
            taskId: task.id,
            title: task.title,
            maybeStartedAt: Option.fromNullishOr(task.startedAt),
          }),
        }).children(
          h.span
            .attr('aria-hidden', 'true')
            .class(
              'size-[1.3125rem] rounded-full border-[1.5px] border-base-content/50 transition-colors group-hover:border-primary group-hover:bg-primary/10 group-focus-visible:border-primary',
            ),
        ),
        actionButton(h, {
          variant: 'ghost',
          class:
            'min-h-11 min-w-0 flex-1 justify-start px-0 py-2 text-start text-[0.95rem] leading-7 font-medium whitespace-normal text-base-content wrap-anywhere hover:bg-transparent hover:text-primary',
          onClick: TasksMessage.RequestedOpenEdit({
            taskId: task.id,
            title: task.title,
            description: task.description ?? '',
            dueDate: task.dueDate ?? '',
            status: task.status === 'doing' ? 'doing' : 'todo',
            priority: task.priority,
            maybeProjectId: Option.fromNullishOr(task.projectId),
            tagIds: task.tagIds,
          }),
        }).children(task.title),
        pendingIds.has(task.id)
          ? h.span
              .attr('role', 'img')
              .attr('aria-label', 'در انتظار همگام‌سازی')
              .attr('title', 'در انتظار همگام‌سازی')
              .class(
                'ms-1 mt-[1.1875rem] size-1.5 flex-none rounded-full bg-warning/75',
              )
          : undefined,
        taskMenu(
          h,
          task,
          Option.contains(model.maybeOpenTaskMenu, task.id),
          view.bounds,
        ),
      ),
      task.description === null || task.description === ''
        ? undefined
        : h.p
            .class(
              'm-0 ms-11 me-3 line-clamp-2 pb-2 text-sm leading-6 text-base-content/70 wrap-anywhere',
            )
            .children(task.description),
      taskMeta(h, model, view, task, projects, tags),
    )

const boardSection = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  view: TaskView,
  board: TaskBoard,
  projects: ReadonlyArray<ProjectRow>,
  tags: ReadonlyArray<TagRow>,
  pendingIds: ReadonlySet<string>,
) => {
  const boardIcon = {
    today: todayIcon,
    upcoming: calendarIcon,
    inbox: tasksIcon,
  }[board.key]

  const copy = BOARD_COPY[board.key]
  const headingId = `tasks-board-${board.key}`
  const groups = Array.filter(board.groups, group => group.tasks.length > 0)

  const appearance = {
    today: {
      tone: 'bg-primary/10 text-primary',
      due: view.bounds.today,
      add: 'افزودن برای امروز',
    },
    upcoming: {
      tone: 'bg-secondary/10 text-secondary',
      due: view.bounds.tomorrow,
      add: 'افزودن برای فردا',
    },
    inbox: {
      tone: 'bg-base-200 text-base-content/80',
      due: '',
      add: 'افزودن بدون تاریخ',
    },
  }[board.key]

  return h.section
    .key(board.key)
    .attr('aria-labelledby', headingId)
    .attr('data-empty', board.count === 0 ? '' : undefined)
    .class(
      'panel grid min-w-0 grid-cols-1 content-start @max-[54rem]/tasks:data-[empty]:order-last',
    )
    .children(
      h.div
        .class('flex items-center gap-2.5 px-4 py-3.5')
        .children(
          h.span
            .class(
              `grid size-9 place-items-center rounded-xl ${appearance.tone}`,
            )
            .children(boardIcon(h, 'size-5')),
          h.h2
            .attr('id', headingId)
            .class('m-0 text-[1.0625rem] font-bold')
            .children(copy.title),
          h.span
            .class(
              'ms-auto text-sm font-medium text-base-content/70 tabular-nums',
            )
            .children(`${localizeDigits(board.count, model.digits)} کار`),
        ),
      board.count === 0
        ? h.div
            .class(
              'flex flex-wrap items-center justify-between gap-1 border-t border-base-300/75 px-4 py-2 @min-[54rem]/tasks:grid @min-[54rem]/tasks:justify-stretch @min-[54rem]/tasks:justify-items-center @min-[54rem]/tasks:py-5',
            )
            .children(
              h.p
                .class(
                  'm-0 text-sm leading-7 text-base-content/75 @min-[54rem]/tasks:text-center',
                )
                .children(
                  activeFilterCount(model.filters) > 0
                    ? 'کاری با این فیلترها پیدا نشد.'
                    : board.key === 'today'
                      ? 'برنامهٔ امروز خالی است.'
                      : copy.empty,
                ),
              activeFilterCount(model.filters) > 0
                ? undefined
                : actionButton(h, {
                    variant: 'ghost',
                    class: 'min-h-11 px-1.5 text-primary',
                    onClick: TasksMessage.ClickedAddToBoard({
                      due: appearance.due,
                    }),
                  }).children(plusIcon(h, 'size-4'), appearance.add),
            )
        : h.div.class('grid min-w-0 grid-cols-1 pb-1').children(
            groups.map(group =>
              h.div
                .key(group.key)
                .class('grid min-w-0 grid-cols-1')
                .children(
                  (group.key === 'today' && groups.length === 1) ||
                    group.key === 'noDate'
                    ? undefined
                    : h.h3
                        .class(
                          'm-0 bg-base-200/70 px-4 py-1.5 text-[0.8125rem] font-semibold text-base-content/80',
                        )
                        .children(GROUP_TITLES[group.key]),
                  h.ul
                    .class('m-0 grid min-w-0 grid-cols-1 list-none p-0')
                    .children(
                      group.tasks.map(task =>
                        taskRow(
                          h,
                          model,
                          view,
                          task,
                          projects,
                          tags,
                          pendingIds,
                        ),
                      ),
                    ),
                ),
            ),
          ),
    )
}

// -- Filter panel --

const filterPanel = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  view: TaskView,
  snapshot: SyncSnapshot,
) => {
  const projects = snapshot.mirror.projects
  const counts = projectCountsOf(liveTasks(snapshot.mirror.tasks))
  const active = activeFilterCount(model.filters)

  const isOpen = (key: TaskSelectKey) =>
    Option.contains(model.maybeOpenSelect, key)

  return h.div
    .class('grid min-w-0 gap-4 sm:grid-cols-2 xl:grid-cols-3')
    .children(
      h.header
        .class('col-span-full grid gap-0.5')
        .children(
          h.h2
            .class('m-0 text-[0.95rem] font-bold')
            .children('فیلتر و مرتب‌سازی'),
          h.p
            .class(QUIET_CLASS)
            .children(
              `${localizeDigits(view.total, model.digits)} کار · امروز ${localizeDigits(
                view.counts.today,
                model.digits,
              )} · آینده ${localizeDigits(
                view.counts.upcoming,
                model.digits,
              )} · بدون تاریخ ${localizeDigits(view.counts.inbox, model.digits)}`,
            ),
        ),
      taskSelect(h, {
        key: 'filter-project',
        label: 'پروژه',
        value: projectFilterValue(model.filters.project),
        items: filterProjectItems(projects, counts, model.digits),
        isOpen: isOpen('filter-project'),
        onPick: value => TasksMessage.SelectedProjectFilter({ value }),
      }),
      taskSelect(h, {
        key: 'filter-priority',
        label: 'اولویت',
        value: model.filters.priority,
        items: PRIORITY_OPTIONS,
        isOpen: isOpen('filter-priority'),
        onPick: value => TasksMessage.SelectedPriorityFilter({ value }),
      }),
      segmentedField(h, {
        key: 'filter-status',
        label: 'وضعیت',
        value: model.filters.status,
        items: STATUS_OPTIONS,
        onPick: value => TasksMessage.SelectedStatusFilter({ value }),
      }),
      taskSelect(h, {
        key: 'filter-date',
        label: 'زمان',
        value: model.filters.date,
        items: DATE_OPTIONS,
        isOpen: isOpen('filter-date'),
        onPick: value => TasksMessage.SelectedDateFilter({ value }),
      }),
      tagList(h, {
        key: 'filter-tags',
        label:
          model.filters.tagIds.length > 0
            ? `برچسب‌ها (${localizeDigits(
                model.filters.tagIds.length,
                model.digits,
              )})`
            : 'برچسب‌ها',
        tags: snapshot.mirror.tags,
        selectedIds: model.filters.tagIds,
        onChange: tagIds => TasksMessage.ToggledFilterTags({ tagIds }),
      }),
      h.div
        .class('grid grid-cols-[minmax(0,1fr)_auto] items-end gap-1')
        .children(
          taskSelect(h, {
            key: 'filter-sort',
            label: 'مرتب‌سازی',
            value: model.sort.by,
            items: SORT_ITEMS,
            isOpen: isOpen('filter-sort'),
            onPick: value => TasksMessage.SelectedSortField({ value }),
          }),
          actionButton(h, {
            variant: 'outline',
            size: 'sm',
            ariaLabel:
              model.sort.direction === 'asc'
                ? 'مرتب‌سازی صعودی'
                : 'مرتب‌سازی نزولی',
            title: model.sort.direction === 'asc' ? 'صعودی' : 'نزولی',
            onClick: TasksMessage.ToggledSortDirection(),
          }).children(model.sort.direction === 'asc' ? '↑' : '↓'),
        ),
      active > 0
        ? actionButton(h, {
            variant: 'ghost',
            size: 'sm',
            onClick: TasksMessage.ClickedClearFilters(),
          }).children(
            `پاک کردن فیلترها (${localizeDigits(active, model.digits)})`,
          )
        : undefined,
      h.p
        .class('m-0 text-[0.72rem] leading-6 text-base-content/70')
        .children('فیلترها و مرتب‌سازی روی همین دستگاه ذخیره می‌شوند.'),
    )
}

// -- Dialogs --

const taskDateField = (
  h: Html.H<TasksMessage>,
  label: string,
  value: string,
  onClick: TasksMessage,
) =>
  pickerTrigger(h, {
    label,
    value: pickerDisplayValue('date', value) ?? '',
    onClick,
  })

const createTaskDialog = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  snapshot: SyncSnapshot,
) =>
  Dialog(h, {
    key: 'tasks-create-dialog',
    props: { open: model.isCreateOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => TasksMessage.RequestedCloseCreate(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children('کار تازه'),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children(
                  'عنوان را بنویسید؛ بقیه اختیاری است و بعد هم قابل ویرایش.',
                ),
              Form(h, {
                onEmit: () => TasksMessage.SubmittedCreateTask(),
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    textField(h, {
                      key: 'tasks-create-title',
                      id: 'tasks-create-title',
                      label: 'عنوان',
                      value: model.createTitle,
                      placeholder: 'یک کار تازه… (مثلاً خرید شیر)',
                      autoComplete: 'off',
                      disabled: model.isCreating,
                      required: true,
                      onUpdate: value =>
                        TasksMessage.UpdatedCreateTitle({ value }),
                    }),
                    taskDateField(
                      h,
                      'موعد',
                      model.createDueDate,
                      TasksMessage.RequestedCreateDate(),
                    ),
                    segmentedField(h, {
                      key: 'tasks-create-priority',
                      label: 'اولویت',
                      value: model.createPriority,
                      items: PRIORITY_CHOICES,
                      disabled: model.isCreating,
                      onPick: value =>
                        TasksMessage.SelectedCreatePriority({ value }),
                    }),
                    taskSelect(h, {
                      key: 'create-project',
                      label: 'پروژه',
                      value: Option.getOrElse(
                        model.maybeCreateProjectId,
                        () => '',
                      ),
                      items: projectChoices(snapshot.mirror.projects),
                      isOpen: Option.contains(
                        model.maybeOpenSelect,
                        'create-project',
                      ),
                      disabled: model.isCreating,
                      onPick: value =>
                        TasksMessage.SelectedCreateProject({ value }),
                    }),
                    tagList(h, {
                      key: 'create-tags',
                      label: 'برچسب‌ها',
                      tags: snapshot.mirror.tags,
                      selectedIds: model.createTagIds,
                      disabled: model.isCreating,
                      onChange: tagIds =>
                        TasksMessage.ToggledCreateTags({ tagIds }),
                    }),
                    InlineAlert(
                      h,
                      Option.getOrUndefined(model.maybeCreateError),
                    ),
                    h.div.class('flex justify-end gap-2').children(
                      Button(h, {
                        element: dialog.close(h.button.class('btn btn-ghost')),
                      }).children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isCreating,
                        disabled: model.createTitle.trim() === '',
                      }).children('افزودن کار'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })

const editTaskDialog = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  snapshot: SyncSnapshot,
) =>
  Dialog(h, {
    key: 'tasks-edit-dialog',
    props: { open: Option.isSome(model.maybeEditingId) },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => TasksMessage.RequestedCloseEdit(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children('ویرایش کار'),
              Form(h, {
                onEmit: () => TasksMessage.SubmittedSaveTask(),
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    textField(h, {
                      key: 'tasks-edit-title',
                      id: 'tasks-edit-title',
                      label: 'عنوان',
                      value: model.editTitle,
                      disabled: model.isSavingEdit,
                      required: true,
                      onUpdate: value =>
                        TasksMessage.UpdatedEditTitle({ value }),
                    }),
                    textAreaField(h, {
                      key: 'tasks-edit-description',
                      id: 'tasks-edit-description',
                      label: 'توضیح',
                      value: model.editDescription,
                      rows: 3,
                      disabled: model.isSavingEdit,
                      onUpdate: value =>
                        TasksMessage.UpdatedEditDescription({ value }),
                    }),
                    taskDateField(
                      h,
                      'موعد',
                      model.editDueDate,
                      TasksMessage.RequestedEditDate(),
                    ),
                    h.div.class('grid gap-3 sm:grid-cols-2').children(
                      segmentedField(h, {
                        key: 'tasks-edit-priority',
                        label: 'اولویت',
                        value: model.editPriority,
                        items: PRIORITY_CHOICES,
                        disabled: model.isSavingEdit,
                        onPick: value =>
                          TasksMessage.SelectedEditPriority({ value }),
                      }),
                      segmentedField(h, {
                        key: 'tasks-edit-status',
                        label: 'وضعیت',
                        value: model.editStatus,
                        items: STATUS_EDITOR_ITEMS,
                        disabled: model.isSavingEdit,
                        onPick: value =>
                          TasksMessage.SelectedEditStatus({ value }),
                      }),
                    ),
                    taskSelect(h, {
                      key: 'edit-project',
                      label: 'پروژه',
                      value: Option.getOrElse(
                        model.maybeEditProjectId,
                        () => '',
                      ),
                      items: projectChoices(snapshot.mirror.projects),
                      isOpen: Option.contains(
                        model.maybeOpenSelect,
                        'edit-project',
                      ),
                      disabled: model.isSavingEdit,
                      onPick: value =>
                        TasksMessage.SelectedEditProject({ value }),
                    }),
                    tagList(h, {
                      key: 'edit-tags',
                      label: 'برچسب‌ها',
                      tags: snapshot.mirror.tags,
                      selectedIds: model.editTagIds,
                      disabled: model.isSavingEdit,
                      onChange: tagIds =>
                        TasksMessage.ToggledEditTags({ tagIds }),
                    }),
                    InlineAlert(h, Option.getOrUndefined(model.maybeEditError)),
                    h.div.class('flex justify-end gap-2').children(
                      Button(h, {
                        element: dialog.close(h.button.class('btn btn-ghost')),
                      }).children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isSavingEdit,
                        disabled: model.editTitle.trim() === '',
                      }).children('ذخیره‌ی کار'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })

const deleteTaskDialog = (h: Html.H<TasksMessage>, model: TasksModel) =>
  ConfirmDialog(h, {
    key: 'tasks-delete-dialog',
    props: {
      open: Option.isSome(model.maybePendingDelete),
      title: 'حذف کار',
      body: Option.match(model.maybePendingDelete, {
        onNone: () => '',
        onSome: pending => `کار «${pending.title}» حذف شود؟`,
      }),
      confirmLabel: 'حذف',
      cancelLabel: 'انصراف',
      danger: true,
    },
    onEmit: {
      Confirmed: () => TasksMessage.ConfirmedDeleteTask(),
      Cancelled: () => TasksMessage.RequestedCloseDelete(),
    },
  })

const taskDatePicker = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  bounds: TaskBucketBounds,
) =>
  Option.match(model.maybeTaskDateTarget, {
    onNone: () => undefined,
    onSome: target =>
      JalaliPicker(h, {
        key: `tasks-picker-${target}`,
        props: {
          open: true,
          mode: 'date',
          value: {
            create: model.createDueDate,
            edit: model.editDueDate,
            quick: quickDueOf(model),
          }[target],
          today: bounds.today,
          title: 'انتخاب تاریخ',
        },
        onEmit: {
          PickedValue: ({ value }) =>
            TasksMessage.PickedTaskDate({ target, value }),
          ClearedValue: () => TasksMessage.ClearedTaskDate({ target }),
          RequestedClose: () => TasksMessage.RequestedCloseTaskDate(),
        },
      }),
  })

// -- Page view --

const completionHistory = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  snapshot: SyncSnapshot,
  now: number,
) => {
  const completions = recentCompletions(
    snapshot.mirror.tasks,
    new Date(now).toISOString(),
  )

  return Collapsible(h, {
    key: 'tasks-history',
    props: { open: model.isHistoryOpen, keepMounted: true },
    onEmit: {
      Toggled: ({ open }) => TasksMessage.ToggledHistory({ open }),
      Settled: () => undefined,
    },
    view: collapsible =>
      collapsible.root(h.section.class('panel min-w-0 px-3 py-1.5')).children(
        collapsible
          .trigger(
            h.button.class(
              'btn btn-ghost group min-h-11 w-full justify-start gap-2 px-2 text-sm',
            ),
          )
          .children(
            checkIcon(h, 'size-5 text-primary'),
            h.span.children('تاریخچهٔ انجام'),
            h.span
              .class(
                'inline-flex min-w-6 items-center justify-center rounded-full bg-primary/12 px-2 py-0.5 text-[0.72rem] font-semibold text-primary tabular-nums',
              )
              .children(localizeDigits(completions.length, model.digits)),
            h.span
              .class(
                'ms-auto text-base-content/70 transition-transform group-aria-expanded:rotate-180',
              )
              .children(chevronDownIcon(h, 'size-4')),
          ),
        collapsible.panel(h.div.class('grid gap-1 px-2 pb-2'))?.children(
          h.p
            .class('mt-1 mb-2 text-[0.76rem] leading-6 text-base-content/70')
            .children('تا هفت روز قابل بازگردانی است؛ پس از آن بایگانی می‌شود.'),
          completions.length === 0
            ? h.p
                .class(QUIET_CLASS)
                .children('هنوز کاری در این هفته انجام نشده است.')
            : h.ul.class('m-0 grid list-none gap-1 p-0').children(
                completions.map(task =>
                  h.li
                    .key(task.id)
                    .class(
                      'flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-base-300 py-2',
                    )
                    .children(
                      h.p
                        .class(
                          'm-0 min-w-0 flex-1 text-[0.85rem] text-base-content/70 line-through wrap-anywhere',
                        )
                        .children(task.title),
                      h.span
                        .class('text-[0.72rem] text-base-content/70')
                        .children(
                          task.completedAt === null
                            ? ''
                            : formatCompletionTime(
                                task.completedAt,
                                model.timeZone,
                                model.digits,
                              ),
                        ),
                      actionButton(h, {
                        variant: 'ghost',
                        size: 'sm',
                        ariaLabel: `بازگرداندن ${task.title}`,
                        onClick: TasksMessage.ClickedUndoTask({
                          taskId: task.id,
                          title: task.title,
                          maybeStartedAt: Option.fromNullishOr(task.startedAt),
                        }),
                      }).children('بازگرداندن'),
                    ),
                ),
              ),
        ),
      ),
  })
}

const boards = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  snapshot: SyncSnapshot,
  view: TaskView,
) => {
  const pendingIds = pendingIdSetOf('task', snapshot.pendingKeys)

  if (view.total === 0 && activeFilterCount(model.filters) > 0) {
    return EmptyState(h, {
      title: 'کاری با این فیلترها پیدا نشد',
      icon: tasksIcon(h, 'size-6'),
      action: actionButton(h, {
        variant: 'outline',
        onClick: TasksMessage.ClickedClearFilters(),
      }).children('پاک کردن فیلترها'),
    })
  }

  return h.div
    .class(
      'grid min-w-0 grid-cols-1 items-start gap-4 @min-[54rem]/tasks:grid-cols-3',
    )
    .children(
      [view.today, view.upcoming, view.inbox].map(board =>
        boardSection(
          h,
          model,
          view,
          board,
          snapshot.mirror.projects,
          snapshot.mirror.tags,
          pendingIds,
        ),
      ),
    )
}

const undoBanner = (h: Html.H<TasksMessage>, model: TasksModel) =>
  Option.match(model.maybeLastCompleted, {
    onNone: () => undefined,
    onSome: completed =>
      h.div
        .attr('role', 'status')
        .attr('aria-live', 'polite')
        .class(
          'panel flex flex-wrap items-center justify-between gap-2 px-4 py-2',
        )
        .children(
          h.p
            .class('m-0 text-[0.85rem] leading-7 wrap-anywhere')
            .children(`انجام شد: ${completed.title}`),
          actionButton(h, {
            variant: 'soft',
            size: 'sm',
            onClick: TasksMessage.ClickedUndoTask({
              taskId: completed.taskId,
              title: completed.title,
              maybeStartedAt: completed.maybeStartedAt,
            }),
          }).children('بازگرداندن'),
        ),
  })

const quickComposer = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  bounds: TaskBucketBounds,
) =>
  h.form
    .class('composer panel grid min-w-0 grid-cols-1 gap-2 p-3 sm:p-4')
    .on('submit', TasksMessage.SubmittedQuickTask())
    .children(
      quickEntry(h, {
        id: 'tasks-quick-title',
        label: 'عنوان کار تازه',
        placeholder: 'چه کاری باید انجام شود؟',
        value: model.quickTitle,
        busy: model.isQuickCreating,
        submitLabel: 'افزودن کار',
        onUpdate: value => TasksMessage.UpdatedQuickTitle({ value }),
      }),
      h.div.class('flex flex-wrap items-center justify-between gap-1').children(
        dueShortcuts(h, {
          due: quickDueOf(model),
          choices: [
            { label: 'امروز', value: bounds.today },
            { label: 'فردا', value: bounds.tomorrow },
            { label: 'بدون تاریخ', value: '' },
          ],
          onPick: value =>
            TasksMessage.PickedTaskDate({ target: 'quick', value }),
          onOpen: TasksMessage.RequestedQuickDate(),
        }),
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          disabled: model.isQuickCreating,
          onClick: TasksMessage.RequestedOpenCreate(),
          class: 'min-h-11 text-primary max-sm:px-1',
        }).children(
          'جزئیات',
          chevronDownIcon(h, 'size-4 @max-[19rem]/tasks:hidden'),
        ),
      ),
    )

const filteredCreation = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  snapshot: SyncSnapshot,
  view: TaskView,
) => {
  const id = Option.getOrUndefined(model.maybeCreatedId)

  if (id === undefined || view.visible.some(task => task.id === id)) {
    return undefined
  }

  const created = snapshot.mirror.tasks.find(
    task => task.id === id && task.status !== 'done',
  )

  if (created === undefined) {
    return undefined
  }

  return h.div
    .class('panel flex flex-wrap items-center justify-between gap-2 px-4 py-2')
    .children(
      h.p
        .attr('role', 'status')
        .class('m-0 text-sm wrap-anywhere')
        .children(
          `«${created.title}» ثبت شد و با فیلترهای فعلی نمایش داده نمی‌شود.`,
        ),
      actionButton(h, {
        variant: 'soft',
        size: 'sm',
        onClick: TasksMessage.ClickedClearFilters(),
      }).children('پاک کردن فیلترها'),
    )
}

const loadingBoard = (h: Html.H<TasksMessage>) =>
  h.p
    .attr('role', 'status')
    .class('m-0 flex items-center gap-2 text-sm text-base-content/70')
    .children(h.span.class('spinner spinner-sm'), 'در حال آماده‌سازی کارها…')

const tasksView = (
  h: Html.H<TasksMessage>,
  model: TasksModel,
  snapshot: SyncSnapshot,
) => {
  const maybeBoard = Option.map(model.maybeNow, now => ({
    now,
    view: buildTaskView(snapshot.mirror.tasks, {
      timeZone: model.timeZone,
      now: new Date(now).toISOString(),
      filters: model.filters,
      sort: model.sort,
    }),
  }))

  return h.div
    .class('page-wrap @container/tasks grid max-w-7xl grid-cols-1 gap-5')
    .children(
      PageHeader(h, {
        title: 'کارها',
        subtitle: (() => {
          const open = Array.length(
            Array.filter(snapshot.mirror.tasks, task => task.status !== 'done'),
          )

          if (snapshot.mirror.tasks.length === 0) return 'بدون کار باز'

          const label = `${localizeDigits(open, model.digits)} کار باز`

          return open === snapshot.mirror.tasks.length
            ? label
            : `${label} از ${localizeDigits(snapshot.mirror.tasks.length, model.digits)}`
        })(),
        actions: h.div.class('flex flex-wrap items-center gap-2').children(
          Option.isNone(maybeBoard) || snapshot.status !== 'ready'
            ? actionButton(h, {
                onClick: TasksMessage.RequestedOpenCreate(),
              }).children('کار تازه')
            : undefined,
          actionButton(h, {
            variant: activeFilterCount(model.filters) > 0 ? 'soft' : 'outline',
            class: 'min-h-11',
            onClick: TasksMessage.ToggledFilters(),
          })
            .attr('aria-expanded', model.filtersOpen ? 'true' : 'false')
            .attr('aria-controls', 'task-filters')
            .children(
              'فیلتر و مرتب‌سازی',
              activeFilterCount(model.filters) > 0
                ? localizeDigits(activeFilterCount(model.filters), model.digits)
                : undefined,
              chevronDownIcon(
                h,
                model.filtersOpen ? 'size-4 rotate-180' : 'size-4',
              ),
            ),
        ),
      }),
      snapshot.isOnline
        ? undefined
        : h.p
            .attr('role', 'status')
            .class('soft-note m-0')
            .children('آفلاین هستید. همگام‌سازی پس از اتصال.'),
      InlineAlert(h, Option.getOrUndefined(model.maybeError)),
      undoBanner(h, model),
      Option.match(maybeBoard, {
        onNone: () => loadingBoard(h),
        onSome: board =>
          snapshot.status === 'ready'
            ? h.div.class('grid min-w-0 gap-4').children(
                h.aside
                  .attr('id', 'task-filters')
                  .attr('hidden', model.filtersOpen ? undefined : '')
                  .attr('aria-label', 'فیلتر کارها')
                  .class('panel min-w-0 p-4')
                  .children(filterPanel(h, model, board.view, snapshot)),
                h.div
                  .class('grid min-w-0 gap-4')
                  .children(
                    quickComposer(h, model, board.view.bounds),
                    filteredCreation(h, model, snapshot, board.view),
                    boards(h, model, snapshot, board.view),
                    completionHistory(h, model, snapshot, board.now),
                  ),
              )
            : loadingBoard(h),
      }),
      createTaskDialog(h, model, snapshot),
      Option.match(maybeBoard, {
        onNone: () => undefined,
        onSome: board =>
          h.div
            .class('contents')
            .children(
              editTaskDialog(h, model, snapshot),
              taskDatePicker(h, model, boundsFor(model.timeZone, board.now)),
            ),
      }),
      deleteTaskDialog(h, model),
      h.p
        .class('sr-only')
        .attr('role', 'status')
        .attr('aria-live', 'polite')
        .children(model.announcement),
    )
}

// -- Component --

const TasksPageDef = Html.component({
  name: 'TasksPage',
  props: TasksProps,
  model: TasksModel,
  message: TasksMessage,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
  },
})

export const TasksPageNoDeps = TasksPageDef.make({
  init: $ => {
    const view = Option.getOrElse(
      readTaskViewSettings($.props.userId),
      () => DEFAULT_TASK_VIEW,
    )

    return {
      maybeNow: Option.none(),
      timeZone: resolveTimeZone($.props.preferences.timeZone),
      digits: digitsOf($.props.preferences.digits),
      filters: view.filters,
      sort: view.sort,
      maybeOpenSelect: Option.none(),
      quickTitle: '',
      quickDue: Option.none(),
      maybeCreatedId: Option.none(),
      isQuickCreating: false,
      isCreateOpen: false,
      createTitle: '',
      createDueDate: '',
      createPriority: 'medium',
      maybeCreateProjectId: Option.none(),
      createTagIds: [],
      isCreating: false,
      maybeCreateError: Option.none(),
      maybeEditingId: Option.none(),
      editTitle: '',
      editDescription: '',
      editDueDate: '',
      editPriority: 'medium',
      editStatus: 'todo',
      maybeEditProjectId: Option.none(),
      editTagIds: [],
      isSavingEdit: false,
      maybeEditError: Option.none(),
      maybeOpenTaskMenu: Option.none(),
      maybeTaskDateTarget: Option.none(),
      maybePendingDelete: Option.none(),
      maybeLastCompleted: Option.none(),
      filtersOpen: false,
      isHistoryOpen: false,
      maybeError: Option.none(),
      announcement: '',
    }
  },

  update: {
    TickedClock: ($, { now }) => $.evolve({ maybeNow: Option.some(now) }),

    OpenedSelect: ($, { key }) =>
      $.evolve({ maybeOpenSelect: Option.some(key) }),
    ClosedSelect: $ => $.evolve({ maybeOpenSelect: Option.none() }),

    SelectedProjectFilter: ($, { value }) => {
      const filters = TaskFilters.make({
        ...$.model.filters,
        project: projectFilterOf(value),
      })

      return $.evolve({ filters, maybeCreatedId: Option.none() }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters,
          sort: $.model.sort,
        }),
      )
    },

    SelectedPriorityFilter: ($, { value }) => {
      const filters = TaskFilters.make({
        ...$.model.filters,
        priority: priorityFilterOf(value),
      })

      return $.evolve({ filters, maybeCreatedId: Option.none() }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters,
          sort: $.model.sort,
        }),
      )
    },

    SelectedStatusFilter: ($, { value }) => {
      const filters = TaskFilters.make({
        ...$.model.filters,
        status: statusFilterOf(value),
      })

      return $.evolve({ filters, maybeCreatedId: Option.none() }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters,
          sort: $.model.sort,
        }),
      )
    },

    SelectedDateFilter: ($, { value }) => {
      const filters = TaskFilters.make({
        ...$.model.filters,
        date: dateFilterOf(value),
      })

      return $.evolve({ filters, maybeCreatedId: Option.none() }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters,
          sort: $.model.sort,
        }),
      )
    },

    SelectedSortField: ($, { value }) => {
      const sort = TaskSort.make({
        by: sortFieldOf(value),
        direction: $.model.sort.direction,
      })

      return $.evolve({ sort }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters: $.model.filters,
          sort,
        }),
      )
    },

    ToggledSortDirection: $ => {
      const sort = TaskSort.make({
        by: $.model.sort.by,
        direction: $.model.sort.direction === 'asc' ? 'desc' : 'asc',
      })

      return $.evolve({ sort }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters: $.model.filters,
          sort,
        }),
      )
    },

    ToggledFilterTags: ($, { tagIds }) => {
      const filters = TaskFilters.make({ ...$.model.filters, tagIds })

      return $.evolve({ filters, maybeCreatedId: Option.none() }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters,
          sort: $.model.sort,
        }),
      )
    },

    ClickedClearFilters: $ => {
      const filters = DEFAULT_TASK_VIEW.filters

      return $.evolve({ filters, maybeCreatedId: Option.none() }).run(
        SaveTaskView.make({
          userId: $.props.userId,
          filters,
          sort: $.model.sort,
        }),
      )
    },

    UpdatedQuickTitle: ($, { value }) =>
      $.evolve({ quickTitle: value, maybeCreatedId: Option.none() }),

    SubmittedQuickTask: $ => {
      const title = $.model.quickTitle.trim()

      if ($.model.isQuickCreating || $.model.isCreating || title === '') {
        return $.model
      }

      const due = quickDueOf($.model)

      return $.evolve({
        isQuickCreating: true,
        maybeError: Option.none(),
      }).run(
        CreateTask.make({
          title,
          maybeDueDate: due === '' ? Option.none() : Option.some(due),
          priority: 'medium',
          maybeProjectId: Option.none(),
          tagIds: [],
          timeZone: $.model.timeZone,
        }),
      )
    },

    RequestedOpenCreate: $ =>
      $.evolve({
        isCreateOpen: true,
        createTitle: $.model.quickTitle,
        createDueDate: quickDueOf($.model),
        createPriority: 'medium',
        maybeCreateProjectId: Option.none(),
        createTagIds: [],
        maybeCreateError: Option.none(),
      }),

    RequestedCloseCreate: $ =>
      $.evolve({ isCreateOpen: false, maybeCreateError: Option.none() }),

    UpdatedCreateTitle: ($, { value }) => $.evolve({ createTitle: value }),

    SelectedCreatePriority: ($, { value }) =>
      $.evolve({ createPriority: priorityOf(value) }),

    SelectedCreateProject: ($, { value }) =>
      $.evolve({
        maybeCreateProjectId: value === '' ? Option.none() : Option.some(value),
      }),

    ToggledCreateTags: ($, { tagIds }) => $.evolve({ createTagIds: tagIds }),

    ClickedAddToBoard: ($, { due }) =>
      $.evolve(dateChange($.model, 'quick', due)).run(
        focusEntry('tasks-quick-title', false),
      ),

    RequestedQuickDate: $ =>
      $.evolve({ maybeTaskDateTarget: Option.some('quick') }),

    RequestedCreateDate: $ =>
      $.evolve({ maybeTaskDateTarget: Option.some('create') }),

    RequestedEditDate: $ =>
      $.evolve({ maybeTaskDateTarget: Option.some('edit') }),

    RequestedCloseTaskDate: $ =>
      $.evolve({ maybeTaskDateTarget: Option.none() }),

    PickedTaskDate: ($, { target, value }) =>
      $.evolve(dateChange($.model, target, value)),
    ClearedTaskDate: ($, { target }) =>
      $.evolve(dateChange($.model, target, '')),

    SubmittedCreateTask: $ => {
      const title = $.model.createTitle.trim()

      if ($.model.isCreating || $.model.isQuickCreating || title === '') {
        return $.model
      }

      return $.evolve({
        isCreating: true,
        maybeCreateError: Option.none(),
      }).run(
        CreateTask.make({
          title,
          maybeDueDate:
            $.model.createDueDate === ''
              ? Option.none()
              : Option.some($.model.createDueDate),
          priority: $.model.createPriority,
          maybeProjectId: $.model.maybeCreateProjectId,
          tagIds: $.model.createTagIds,
          timeZone: $.model.timeZone,
        }),
      )
    },

    CompletedCreateTask: ($, { taskId, title }) => {
      const maybeCreatedId =
        activeFilterCount($.model.filters) > 0
          ? Option.some(taskId)
          : Option.none<string>()

      if ($.model.isQuickCreating) {
        const unchanged = $.model.quickTitle.trim() === title

        const saved = $.evolve({
          isQuickCreating: false,
          maybeCreatedId,
          quickTitle: unchanged ? '' : $.model.quickTitle,
          announcement: `کار تازه: ${title}`,
        })

        return unchanged ? saved.run(focusEntry('tasks-quick-title')) : saved
      }

      return $.evolve({
        isCreating: false,
        maybeCreatedId,
        isQuickCreating: false,
        quickTitle: '',
        isCreateOpen: false,
        createTitle: '',
        createDueDate: '',
        createPriority: 'medium',
        maybeCreateProjectId: Option.none(),
        createTagIds: [],
        maybeCreateError: Option.none(),
        maybeTaskDateTarget: Option.none(),
        announcement: `کار تازه: ${title}`,
      })
    },

    FailedCreateTask: ($, { message }) =>
      $.evolve({
        isCreating: false,
        isQuickCreating: false,
        maybeCreateError: Option.some(message),
        maybeError: Option.some(message),
      }),

    RequestedOpenEdit: (
      $,
      {
        taskId,
        title,
        description,
        dueDate,
        status,
        priority,
        maybeProjectId,
        tagIds,
      },
    ) =>
      $.evolve({
        maybeOpenTaskMenu: Option.none(),
        maybeTaskDateTarget: Option.none(),
        maybeEditingId: Option.some(taskId),
        editTitle: title,
        editDescription: description,
        editDueDate: dueDate,
        editStatus: status,
        editPriority: priority,
        maybeEditProjectId: maybeProjectId,
        editTagIds: tagIds,
        maybeEditError: Option.none(),
      }),

    RequestedCloseEdit: $ =>
      $.evolve({
        maybeEditingId: Option.none(),
        maybeTaskDateTarget: Option.none(),
        maybeEditError: Option.none(),
      }),

    UpdatedEditTitle: ($, { value }) => $.evolve({ editTitle: value }),

    UpdatedEditDescription: ($, { value }) =>
      $.evolve({ editDescription: value }),

    SelectedEditPriority: ($, { value }) =>
      $.evolve({ editPriority: priorityOf(value) }),

    SelectedEditStatus: ($, { value }) =>
      $.evolve({ editStatus: statusOptionOf(value) }),

    SelectedEditProject: ($, { value }) =>
      $.evolve({
        maybeEditProjectId: value === '' ? Option.none() : Option.some(value),
      }),

    ToggledEditTags: ($, { tagIds }) => $.evolve({ editTagIds: tagIds }),

    SubmittedSaveTask: $ =>
      Option.match($.model.maybeEditingId, {
        onNone: () => $.model,
        onSome: taskId => {
          const title = $.model.editTitle.trim()

          if ($.model.isSavingEdit || title === '') {
            return $.model
          }

          return $.evolve({
            isSavingEdit: true,
            maybeEditError: Option.none(),
          }).run(
            SaveTask.make({
              taskId,
              title,
              maybeDescription:
                $.model.editDescription.trim() === ''
                  ? Option.none()
                  : Option.some($.model.editDescription),
              maybeDueDate:
                $.model.editDueDate === ''
                  ? Option.none()
                  : Option.some($.model.editDueDate),
              status: $.model.editStatus,
              priority: $.model.editPriority,
              maybeProjectId: $.model.maybeEditProjectId,
              tagIds: $.model.editTagIds,
            }),
          )
        },
      }),

    CompletedSaveTask: ($, { title }) =>
      $.evolve({
        isSavingEdit: false,
        maybeEditingId: Option.none(),
        maybeEditError: Option.none(),
        maybeTaskDateTarget: Option.none(),
        announcement: `ذخیره شد: ${title}`,
      }),

    FailedSaveTask: ($, { message }) =>
      $.evolve({
        isSavingEdit: false,
        maybeEditError: Option.some(message),
      }),

    ClickedCompleteTask: ($, { taskId, title, maybeStartedAt }) =>
      $.evolve({
        maybeLastCompleted: Option.none(),
        maybeError: Option.none(),
      }).run(CompleteTask.make({ taskId, title, maybeStartedAt })),

    CompletedCompleteTask: ($, { taskId, title, maybeStartedAt }) =>
      $.evolve({
        maybeLastCompleted: Option.some({ taskId, title, maybeStartedAt }),
        announcement: `انجام شد: ${title}`,
      }),

    FailedCompleteTask: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    ClickedUndoTask: ($, { taskId, title, maybeStartedAt }) =>
      $.evolve({
        maybeLastCompleted: Option.none(),
        maybeError: Option.none(),
      }).run(UndoTask.make({ taskId, title, maybeStartedAt })),

    CompletedUndoTask: ($, { title }) =>
      $.evolve({ announcement: `بازگردانده شد: ${title}` }),

    FailedUndoTask: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    ClickedMoveTask: ($, { taskId, title, maybeDueDate }) =>
      $.evolve({
        maybeOpenTaskMenu: Option.none(),
        maybeError: Option.none(),
      }).run(
        MoveTask.make({
          taskId,
          title,
          maybeDueDate,
          timeZone: $.model.timeZone,
        }),
      ),

    CompletedMoveTask: ($, { title }) =>
      $.evolve({ announcement: `جابه‌جا شد: ${title}` }),

    FailedMoveTask: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    ClickedStartTask: ($, { taskId, title }) =>
      $.evolve({
        maybeOpenTaskMenu: Option.none(),
        maybeError: Option.none(),
      }).run(SetTaskStatus.make({ taskId, title, status: 'doing' })),

    ClickedStopTask: ($, { taskId, title }) =>
      $.evolve({
        maybeOpenTaskMenu: Option.none(),
        maybeError: Option.none(),
      }).run(SetTaskStatus.make({ taskId, title, status: 'todo' })),

    CompletedSetTaskStatus: ($, { title }) =>
      $.evolve({ announcement: `وضعیت تغییر کرد: ${title}` }),

    FailedSetTaskStatus: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    RequestedOpenTaskMenu: ($, { taskId }) =>
      $.evolve({ maybeOpenTaskMenu: Option.some(taskId) }),

    RequestedCloseTaskMenu: $ => $.evolve({ maybeOpenTaskMenu: Option.none() }),

    ClickedDeleteTask: ($, { taskId, title }) =>
      $.evolve({
        maybeOpenTaskMenu: Option.none(),
        maybePendingDelete: Option.some({ taskId, title }),
      }),

    RequestedCloseDelete: $ => $.evolve({ maybePendingDelete: Option.none() }),

    ConfirmedDeleteTask: $ =>
      Option.match($.model.maybePendingDelete, {
        onNone: () => $.model,
        onSome: pending =>
          $.evolve({
            maybePendingDelete: Option.none(),
            maybeError: Option.none(),
          }).run(
            DeleteTask.make({
              taskId: pending.taskId,
              title: pending.title,
            }),
          ),
      }),

    CompletedDeleteTask: ($, { title }) =>
      $.evolve({ announcement: `حذف شد: ${title}` }),

    FailedDeleteTask: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),

    ToggledFilters: $ => $.evolve({ filtersOpen: !$.model.filtersOpen }),
    ToggledHistory: ($, { open }) => $.evolve({ isHistoryOpen: open }),

    CompletedSaveTaskView: $ => $.model,

    FailedSaveTaskView: ($, { message }) =>
      $.evolve({ maybeError: Option.some(message) }),
  },

  subscriptions: () => [
    Subscription.make(
      'tasks-clock',
      Stream.tick(Duration.minutes(1)).pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map(now => TasksMessage.TickedClock({ now })),
      ),
    ),
  ],

  head: () => [Head.title('کارها | تالی')],

  view: (h, model) =>
    AsyncResult.match(h.queries.mirror, {
      onInitial: () =>
        h.p
          .class(
            'page-wrap m-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
          )
          .attr('role', 'status')
          .children(
            h.span.attr('aria-hidden', 'true').class('spinner spinner-sm'),
            'در حال خواندن کارها…',
          ),
      onFailure: () =>
        h.div
          .class('page-wrap')
          .children(InlineAlert(h, 'بارگذاری کارهای روی دستگاه ممکن نشد.')),
      onSuccess: ({ value }) =>
        value.status === 'failed'
          ? h.div.class('page-wrap').children(
              InlineAlert(
                h,
                Option.getOrElse(
                  value.maybeError,
                  () => 'بارگذاری کارهای روی دستگاه ممکن نشد.',
                ),
              ),
            )
          : tasksView(h, model, value),
    }),
})

export const TasksPage = Component.provide(TasksPageNoDeps, [
  MirrorQuery.layer,
  CreateTask.layer,
  CompleteTask.layer,
  UndoTask.layer,
  MoveTask.layer,
  SetTaskStatus.layer,
  SaveTask.layer,
  DeleteTask.layer,
  SaveTaskView.layer,
])
