import { Schema } from 'effect'
import { Model } from 'effect/schema'
import { Visibility } from '../common.js'
import { RecurrenceRule, TaskRecurrenceMode } from '../recurrence.js'
import {
  commonItemFields,
  isInstant,
  isRealLocalDate,
  LocalDate,
  NonEmptyString,
  Priority,
  ProjectId,
  TagIds,
  TaskId,
  TaskStatus,
  TimeZone,
  TimestampUtc,
  type ValidationIssue,
} from './common.js'

/**
 * `Task` aggregate (FR-TASK-01/02, docs/domain-model-draft.md §3.5).
 *
 * A task can be created with a title alone; every other field is nullable or
 * has a benign default, so the quick-add path never needs a second round-trip.
 * `status` is the per-entity common-item status: the server stamps
 * `startedAt` when a task enters `doing` and `completedAt` when it reaches
 * `done` (the timestamps are part of the row, not client input).
 *
 * Recurrence is a structured rule (never an RRULE string) stored as JSON:
 * `recurrenceMode` chooses whether the series advances on the fixed due-date
 * schedule (`onDueDate`) or restarts when the work is completed
 * (`onCompletion`). Both are null together, or set together. The server — never
 * a client — generates the next instance on completion (#38); the completed
 * row stays as `done` history.
 */
export class Task extends Model.Class<Task>('Task')({
  ...commonItemFields('task', TaskId),
  /** Resolved from the task's `shareable` policy (ADR-0011), never client-invented. */
  visibility: Visibility,
  title: NonEmptyString,
  description: Schema.NullOr(Schema.String),
  status: TaskStatus,
  priority: Priority,
  /** Timed due instant (UTC). Mutually exclusive with `dueDate` in the UI. */
  dueAt: Schema.NullOr(TimestampUtc),
  /**
   * All-day due date (`YYYY-MM-DD`) in `timeZone`; denormalized so the server
   * can bucket overdue/today/tomorrow/week without re-deriving the local date.
   */
  dueDate: Schema.NullOr(LocalDate),
  timeZone: TimeZone,
  projectId: Schema.NullOr(ProjectId),
  /** Denormalized tag ids; `item_tags` remains the source of truth. */
  tagIds: TagIds,
  /** Structured recurrence rule; `null` for a one-off task. */
  recurrence: Schema.NullOr(RecurrenceRule),
  /** Only meaningful with `recurrence`; both are cleared together. */
  recurrenceMode: Schema.NullOr(TaskRecurrenceMode),
  /** Server timestamp for the `todo → doing` transition. */
  startedAt: Schema.NullOr(TimestampUtc),
  /** Server timestamp for the `→ done` transition. */
  completedAt: Schema.NullOr(TimestampUtc),
}) {}

/**
 * The task invariants every write path enforces — the RPC service and the
 * sync push call this one function, so the rules cannot drift. Returns the
 * first violation, or `undefined`. `dueAt` is checked in its stored
 * (normalized) form.
 */
export const validateTask = (
  task: Pick<Task, 'dueAt' | 'dueDate'>,
): ValidationIssue | undefined => {
  if (task.dueAt !== null && task.dueDate !== null)
    return {
      field: 'dueAt',
      message: 'a task has either a due instant or an all-day due date',
    }
  if (task.dueAt !== null && !isInstant(task.dueAt))
    return {
      field: 'dueAt',
      message: 'due instant must be an ISO-8601 UTC timestamp',
    }
  if (task.dueDate !== null && !isRealLocalDate(task.dueDate))
    return {
      field: 'dueDate',
      message: 'due date must be a real calendar date',
    }
  return undefined
}
