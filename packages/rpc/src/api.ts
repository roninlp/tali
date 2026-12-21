import { Schema, SchemaGetter } from 'effect'
import { Rpc, RpcClient, RpcGroup } from 'effect/rpc'
import type { RpcClientError } from 'effect/rpc/RpcClientError'
import {
  BudgetServiceError,
  BudgetSettlementResult,
  Capture,
  CloseBudgetMonthInput,
  CommitCaptureInput,
  CaptureCommitResult,
  CaptureServiceError,
  MoveBudgetLeftoverInput,
  ReopenBudgetMonthInput,
  DeleteCaptureInput,
  DissectCaptureInput,
  ListCapturesInput,
  Event,
  EventCreateInput,
  EventId,
  EventListInput,
  EventMutationInput,
  EventOccurrence,
  EventOccurrenceChange,
  EventOccurrenceDeleteInput,
  EventOccurrenceEditInput,
  EventOccurrenceQuery,
  EventServiceError,
  EventUpdateInput,
  Habit,
  HabitCreateInput,
  HabitEntry,
  HabitEntryLogInput,
  HabitEntryRangeInput,
  HabitId,
  HabitMutationInput,
  HabitServiceError,
  HabitUpdateInput,
  List,
  ListCreateInput,
  ListId,
  ListItemCheckInput,
  ListItemCreateInput,
  ListItemMutationInput,
  ListItemUpdateInput,
  ListItemsAppendInput,
  ListItemsQuery,
  ListMutationInput,
  ListReorderInput,
  ListServiceError,
  ListUpdateInput,
  Note,
  NoteCreateInput,
  NoteFlagInput,
  NoteId,
  NoteListInput,
  NoteMutationInput,
  NoteSaveInput,
  NoteServiceError,
  NoteTagInput,
  NoteUpdateInput,
  Occasion,
  OccasionAdvanceReminder,
  OccasionCreateInput,
  OccasionDetail,
  OccasionId,
  OccasionMutationInput,
  OccasionOccurrence,
  OccasionOccurrenceQuery,
  OccasionPrepareInput,
  OccasionPreparation,
  OccasionServiceError,
  OccasionUpdateInput,
  ListItem,
  Project,
  ProjectCreateInput,
  Reminder,
  ReminderCreateInput,
  ReminderId,
  ReminderListInput,
  ReminderMutationInput,
  ReminderServiceError,
  ReminderUpdateInput,
  ProjectRenameInput,
  Tag,
  TagCreateInput,
  TagRenameInput,
  Task,
  TaskBuckets,
  TaskCreateInput,
  TaskId,
  TaskListInput,
  TaskMoveInput,
  TaskMutationInput,
  TaskServiceError,
  TaskUpdateInput,
  Unauthorized,
} from '@tali/domain'

/**
 * The single RPC contract shared by `apps/api` (serves it via
 * `RpcServer.layerHttp`) and `apps/web` (calls it via a derived
 * `RpcClient`).
 *
 * Adding a procedure here updates the handler type AND the client type in the
 * same edit — drift is a compile error, not a runtime concern.
 *
 * Task/project/tag procedures carry the full `TaskServiceError` union (plus
 * `Unauthorized`), so the client is forced to handle not-found, forbidden,
 * invalid-transition and validation outcomes by tag.
 */

// ── Lists / ListItems (ticket #39; FR-LIST-01/02/03) ─────────────────────

/**
 * The one defect payload that crosses the RPC boundary: a fixed marker, never
 * the server's error text, cause or stack. The default `Schema.Defect()` sends
 * all three to the browser, and a D1 failure's message can name tables and
 * values (`SQLITE …`). The client still gets a defect (the call fails); it just
 * cannot read the internals.
 */
const PublicDefect = Schema.Defect().pipe(
  Schema.decodeTo(Schema.Unknown, {
    decode: SchemaGetter.transform(() => 'Internal server error'),
    encode: SchemaGetter.transform((): unknown => ({
      message: 'Internal server error',
    })),
  }),
)

/**
 * The group's `Rpc.make`. Every procedure goes through this constructor so the
 * defect redaction is declared once instead of 73 times, and a new procedure
 * cannot opt back into leaking the default defect schema.
 *
 * The `Custom` interface keeps the success/error generics flowing into the
 * derived client; without it the custom constructor would widen both to
 * `Schema.Top`.
 */
interface RedactedRpc extends Rpc.Custom {
  readonly out: Rpc.Custom.Out<this['success'], this['error']>
}

const makeRpc = Rpc.custom<RedactedRpc>(schemas => ({
  success: schemas.success,
  error: schemas.error,
  defect: PublicDefect,
}))

const ListRpcError = Schema.Union([ListServiceError, Unauthorized])

class CreateList extends makeRpc('CreateList', {
  payload: ListCreateInput,
  success: List,
  error: ListRpcError,
}) {}

class GetList extends makeRpc('GetList', {
  payload: Schema.Struct({ id: ListId }),
  success: List,
  error: ListRpcError,
}) {}

class UpdateList extends makeRpc('UpdateList', {
  payload: ListUpdateInput,
  success: List,
  error: ListRpcError,
}) {}

class DeleteList extends makeRpc('DeleteList', {
  payload: ListMutationInput,
  success: List,
  error: ListRpcError,
}) {}

class ListLists extends makeRpc('ListLists', {
  success: Schema.Array(List),
  error: ListRpcError,
}) {}

class CreateListItem extends makeRpc('CreateListItem', {
  payload: ListItemCreateInput,
  success: ListItem,
  error: ListRpcError,
}) {}

class AppendListItems extends makeRpc('AppendListItems', {
  payload: ListItemsAppendInput,
  success: Schema.Array(ListItem),
  error: ListRpcError,
}) {}

class ListListItems extends makeRpc('ListListItems', {
  payload: ListItemsQuery,
  success: Schema.Array(ListItem),
  error: ListRpcError,
}) {}

class UpdateListItem extends makeRpc('UpdateListItem', {
  payload: ListItemUpdateInput,
  success: ListItem,
  error: ListRpcError,
}) {}

class SetListItemChecked extends makeRpc('SetListItemChecked', {
  payload: ListItemCheckInput,
  success: ListItem,
  error: ListRpcError,
}) {}

class DeleteListItem extends makeRpc('DeleteListItem', {
  payload: ListItemMutationInput,
  success: ListItem,
  error: ListRpcError,
}) {}

class ReorderListItems extends makeRpc('ReorderListItems', {
  payload: ListReorderInput,
  success: Schema.Array(ListItem),
  error: ListRpcError,
}) {}

const TaskRpcError = Schema.Union([TaskServiceError, Unauthorized])

class CreateTask extends makeRpc('CreateTask', {
  payload: TaskCreateInput,
  success: Task,
  error: TaskRpcError,
}) {}

class GetTask extends makeRpc('GetTask', {
  payload: Schema.Struct({ id: TaskId }),
  success: Task,
  error: TaskRpcError,
}) {}

class UpdateTask extends makeRpc('UpdateTask', {
  payload: TaskUpdateInput,
  success: Task,
  error: TaskRpcError,
}) {}

class MoveTask extends makeRpc('MoveTask', {
  payload: TaskMoveInput,
  success: Task,
  error: TaskRpcError,
}) {}

class StartTask extends makeRpc('StartTask', {
  payload: TaskMutationInput,
  success: Task,
  error: TaskRpcError,
}) {}

class CompleteTask extends makeRpc('CompleteTask', {
  payload: TaskMutationInput,
  success: Task,
  error: TaskRpcError,
}) {}

class UndoTask extends makeRpc('UndoTask', {
  payload: TaskMutationInput,
  success: Task,
  error: TaskRpcError,
}) {}

class ListTasks extends makeRpc('ListTasks', {
  payload: TaskListInput,
  success: Schema.Array(Task),
  error: TaskRpcError,
}) {}

class GetTaskBuckets extends makeRpc('GetTaskBuckets', {
  success: TaskBuckets,
  error: TaskRpcError,
}) {}

class CreateProject extends makeRpc('CreateProject', {
  payload: ProjectCreateInput,
  success: Project,
  error: TaskRpcError,
}) {}

class RenameProject extends makeRpc('RenameProject', {
  payload: ProjectRenameInput,
  success: Project,
  error: TaskRpcError,
}) {}

class ListProjects extends makeRpc('ListProjects', {
  success: Schema.Array(Project),
  error: TaskRpcError,
}) {}

class CreateTag extends makeRpc('CreateTag', {
  payload: TagCreateInput,
  success: Tag,
  error: TaskRpcError,
}) {}

class RenameTag extends makeRpc('RenameTag', {
  payload: TagRenameInput,
  success: Tag,
  error: TaskRpcError,
}) {}

class ListTags extends makeRpc('ListTags', {
  success: Schema.Array(Tag),
  error: TaskRpcError,
}) {}

// ── Notes (ticket #40; FR-NOTE-01/03) ────────────────────────────────────

const NoteRpcError = Schema.Union([NoteServiceError, Unauthorized])

class CreateNote extends makeRpc('CreateNote', {
  payload: NoteCreateInput,
  success: Note,
  error: NoteRpcError,
}) {}

class GetNote extends makeRpc('GetNote', {
  payload: Schema.Struct({ id: NoteId }),
  success: Note,
  error: NoteRpcError,
}) {}

/** Version-keyed autosave; identical text is a no-op, stale text conflicts. */
class SaveNote extends makeRpc('SaveNote', {
  payload: NoteSaveInput,
  success: Note,
  error: NoteRpcError,
}) {}

class UpdateNote extends makeRpc('UpdateNote', {
  payload: NoteUpdateInput,
  success: Note,
  error: NoteRpcError,
}) {}

class SetNotePinned extends makeRpc('SetNotePinned', {
  payload: NoteFlagInput,
  success: Note,
  error: NoteRpcError,
}) {}

class SetNoteArchived extends makeRpc('SetNoteArchived', {
  payload: NoteFlagInput,
  success: Note,
  error: NoteRpcError,
}) {}

class SetNoteTags extends makeRpc('SetNoteTags', {
  payload: NoteTagInput,
  success: Note,
  error: NoteRpcError,
}) {}

class TrashNote extends makeRpc('TrashNote', {
  payload: NoteMutationInput,
  success: Note,
  error: NoteRpcError,
}) {}

class RestoreNote extends makeRpc('RestoreNote', {
  payload: NoteMutationInput,
  success: Note,
  error: NoteRpcError,
}) {}

class ListNotes extends makeRpc('ListNotes', {
  payload: NoteListInput,
  success: Schema.Array(Note),
  error: NoteRpcError,
}) {}

/** The #42 dashboard seam: pinned, live, non-archived notes. */
class ListPinnedNotes extends makeRpc('ListPinnedNotes', {
  success: Schema.Array(Note),
  error: NoteRpcError,
}) {}

class ListTrashNotes extends makeRpc('ListTrashNotes', {
  success: Schema.Array(Note),
  error: NoteRpcError,
}) {}

// ── Events (tickets #57/#58; FR-CAL-01/03) ───────────────────────────────

const EventRpcError = Schema.Union([EventServiceError, Unauthorized])

class CreateEvent extends makeRpc('CreateEvent', {
  payload: EventCreateInput,
  success: Event,
  error: EventRpcError,
}) {}

class GetEvent extends makeRpc('GetEvent', {
  payload: Schema.Struct({ id: EventId }),
  success: Event,
  error: EventRpcError,
}) {}

class UpdateEvent extends makeRpc('UpdateEvent', {
  payload: EventUpdateInput,
  success: Event,
  error: EventRpcError,
}) {}

class DeleteEvent extends makeRpc('DeleteEvent', {
  payload: EventMutationInput,
  success: Event,
  error: EventRpcError,
}) {}

class ListEvents extends makeRpc('ListEvents', {
  payload: EventListInput,
  success: Schema.Array(Event),
  error: EventRpcError,
}) {}

/** Expand every visible series into a window (`before` exclusive). */
class ListEventOccurrences extends makeRpc('ListEventOccurrences', {
  payload: EventOccurrenceQuery,
  success: Schema.Array(EventOccurrence),
  error: EventRpcError,
}) {}

/** "This occurrence" / "this and following" edit. */
class EditEventOccurrence extends makeRpc('EditEventOccurrence', {
  payload: EventOccurrenceEditInput,
  success: EventOccurrenceChange,
  error: EventRpcError,
}) {}

/** "This occurrence" / "this and following" delete. */
class DeleteEventOccurrence extends makeRpc('DeleteEventOccurrence', {
  payload: EventOccurrenceDeleteInput,
  success: EventOccurrenceChange,
  error: EventRpcError,
}) {}

// ── Habits (ticket #63; FR-HAB-01) ───────────────────────────────────────

const HabitRpcError = Schema.Union([HabitServiceError, Unauthorized])

class CreateHabit extends makeRpc('CreateHabit', {
  payload: HabitCreateInput,
  success: Habit,
  error: HabitRpcError,
}) {}

class GetHabit extends makeRpc('GetHabit', {
  payload: Schema.Struct({ id: HabitId }),
  success: Habit,
  error: HabitRpcError,
}) {}

class UpdateHabit extends makeRpc('UpdateHabit', {
  payload: HabitUpdateInput,
  success: Habit,
  error: HabitRpcError,
}) {}

/** Soft delete — the row keeps its history for the undo toast. */
class DeleteHabit extends makeRpc('DeleteHabit', {
  payload: HabitMutationInput,
  success: Habit,
  error: HabitRpcError,
}) {}

/** Undo a soft delete: the same habit comes back, history intact. */
class RestoreHabit extends makeRpc('RestoreHabit', {
  payload: HabitMutationInput,
  success: Habit,
  error: HabitRpcError,
}) {}

class ListHabits extends makeRpc('ListHabits', {
  success: Schema.Array(Habit),
  error: HabitRpcError,
}) {}

/**
 * Log (or re-log) one habit day (#64). The server resolves the day's row —
 * live or tombstoned — and updates it in place, so the status cycles
 * Done → Partial → Missed without ever adding a second row. An old day is a
 * typed `HabitEntryOutOfWindow` failure.
 */
class LogHabitEntry extends makeRpc('LogHabitEntry', {
  payload: HabitEntryLogInput,
  success: HabitEntry,
  error: HabitRpcError,
}) {}

/** The `[from, before)` range read behind Today and the statistics (#66). */
class ListHabitEntries extends makeRpc('ListHabitEntries', {
  payload: HabitEntryRangeInput,
  success: Schema.Array(HabitEntry),
  error: HabitRpcError,
}) {}

// ── Reminders (ticket #60; FR-REM-01/03) ─────────────────────────────────

const ReminderRpcError = Schema.Union([ReminderServiceError, Unauthorized])

class CreateReminder extends makeRpc('CreateReminder', {
  payload: ReminderCreateInput,
  success: Reminder,
  error: ReminderRpcError,
}) {}

class GetReminder extends makeRpc('GetReminder', {
  payload: Schema.Struct({ id: ReminderId }),
  success: Reminder,
  error: ReminderRpcError,
}) {}

class UpdateReminder extends makeRpc('UpdateReminder', {
  payload: ReminderUpdateInput,
  success: Reminder,
  error: ReminderRpcError,
}) {}

class DeleteReminder extends makeRpc('DeleteReminder', {
  payload: ReminderMutationInput,
  success: Reminder,
  error: ReminderRpcError,
}) {}

class ListReminders extends makeRpc('ListReminders', {
  payload: ReminderListInput,
  success: Schema.Array(Reminder),
  error: ReminderRpcError,
}) {}

// ── Occasions (ticket #59; FR-CAL-02) ────────────────────────────────────

const OccasionRpcError = Schema.Union([OccasionServiceError, Unauthorized])

class CreateOccasion extends makeRpc('CreateOccasion', {
  payload: OccasionCreateInput,
  success: Occasion,
  error: OccasionRpcError,
}) {}

/** The occasion plus its next projected occurrence and advance reminder. */
class GetOccasion extends makeRpc('GetOccasion', {
  payload: Schema.Struct({ id: OccasionId }),
  success: OccasionDetail,
  error: OccasionRpcError,
}) {}

class UpdateOccasion extends makeRpc('UpdateOccasion', {
  payload: OccasionUpdateInput,
  success: Occasion,
  error: OccasionRpcError,
}) {}

class DeleteOccasion extends makeRpc('DeleteOccasion', {
  payload: OccasionMutationInput,
  success: Occasion,
  error: OccasionRpcError,
}) {}

class ListOccasions extends makeRpc('ListOccasions', {
  success: Schema.Array(Occasion),
  error: OccasionRpcError,
}) {}

/** The annual projection (`from`/`to` inclusive) for a month or agenda. */
class ListOccasionOccurrences extends makeRpc('ListOccasionOccurrences', {
  payload: OccasionOccurrenceQuery,
  success: Schema.Array(OccasionOccurrence),
  error: OccasionRpcError,
}) {}

/**
 * The offset-based advance reminders due inside the window, with a stable
 * `reminderKey` and an `occasion` ReminderLink. Materialising one into the
 * reminder table is `MaterialiseOccasionReminders` on the same group.
 */
class ListOccasionReminders extends makeRpc('ListOccasionReminders', {
  payload: OccasionOccurrenceQuery,
  success: Schema.Array(OccasionAdvanceReminder),
  error: OccasionRpcError,
}) {}

/**
 * Materialise the advance reminders due in the window into real `Reminder`
 * rows (#60). Idempotent per `(occasion, occurrence)`.
 */
const OccasionReminderRpcError = Schema.Union([
  OccasionServiceError,
  ReminderServiceError,
  Unauthorized,
])

class MaterialiseOccasionReminders extends makeRpc(
  'MaterialiseOccasionReminders',
  {
    payload: OccasionOccurrenceQuery,
    success: Schema.Array(Reminder),
    error: OccasionReminderRpcError,
  },
) {}

/** One-tap "prepare gift" task creation from an occasion. */
class PrepareOccasionTask extends makeRpc('PrepareOccasionTask', {
  payload: OccasionPrepareInput,
  success: OccasionPreparation,
  error: OccasionRpcError,
}) {}

// ── Budget settlement (household budgeting) ──────────────────────────────

const BudgetRpcError = Schema.Union([BudgetServiceError, Unauthorized])

class MoveBudgetLeftover extends makeRpc('MoveBudgetLeftover', {
  payload: MoveBudgetLeftoverInput,
  success: BudgetSettlementResult,
  error: BudgetRpcError,
}) {}

class CloseBudgetMonth extends makeRpc('CloseBudgetMonth', {
  payload: CloseBudgetMonthInput,
  success: BudgetSettlementResult,
  error: BudgetRpcError,
}) {}

class ReopenBudgetMonth extends makeRpc('ReopenBudgetMonth', {
  payload: ReopenBudgetMonthInput,
  success: BudgetSettlementResult,
  error: BudgetRpcError,
}) {}

// ── Capture (ticket #101; ADR-0012) ──────────────────────────────────────

const CaptureRpcError = Schema.Union([CaptureServiceError, Unauthorized])

/** Run the Dissect and return the stored Capture with its drafts. */
class DissectCapture extends makeRpc('DissectCapture', {
  payload: DissectCaptureInput,
  success: Capture,
  error: CaptureRpcError,
}) {}

/**
 * Validate every reviewed draft, then apply them through the create services.
 * A mid-way failure is a success result that reports what landed.
 */
class CommitCapture extends makeRpc('CommitCapture', {
  payload: CommitCaptureInput,
  success: CaptureCommitResult,
  error: CaptureRpcError,
}) {}

/** The history screen: one owner's captures, newest first. */
class ListCaptures extends makeRpc('ListCaptures', {
  payload: ListCapturesInput,
  success: Schema.Array(Capture),
  error: CaptureRpcError,
}) {}

/** Drop one owned history row; the deleted Capture is echoed back. */
class DeleteCapture extends makeRpc('DeleteCapture', {
  payload: DeleteCaptureInput,
  success: Capture,
  error: CaptureRpcError,
}) {}

export const ApiRpcs = RpcGroup.make(
  CreateList,
  GetList,
  UpdateList,
  DeleteList,
  ListLists,
  CreateListItem,
  AppendListItems,
  ListListItems,
  UpdateListItem,
  SetListItemChecked,
  DeleteListItem,
  ReorderListItems,
  CreateTask,
  GetTask,
  UpdateTask,
  MoveTask,
  StartTask,
  CompleteTask,
  UndoTask,
  ListTasks,
  GetTaskBuckets,
  CreateProject,
  RenameProject,
  ListProjects,
  CreateTag,
  RenameTag,
  ListTags,
  CreateNote,
  GetNote,
  SaveNote,
  UpdateNote,
  SetNotePinned,
  SetNoteArchived,
  SetNoteTags,
  TrashNote,
  RestoreNote,
  ListNotes,
  ListPinnedNotes,
  ListTrashNotes,
  CreateEvent,
  GetEvent,
  UpdateEvent,
  DeleteEvent,
  ListEvents,
  ListEventOccurrences,
  EditEventOccurrence,
  DeleteEventOccurrence,
  CreateHabit,
  GetHabit,
  UpdateHabit,
  DeleteHabit,
  RestoreHabit,
  ListHabits,
  LogHabitEntry,
  ListHabitEntries,
  CreateReminder,
  GetReminder,
  UpdateReminder,
  DeleteReminder,
  ListReminders,
  CreateOccasion,
  GetOccasion,
  UpdateOccasion,
  DeleteOccasion,
  ListOccasions,
  ListOccasionOccurrences,
  ListOccasionReminders,
  MaterialiseOccasionReminders,
  PrepareOccasionTask,
  MoveBudgetLeftover,
  CloseBudgetMonth,
  ReopenBudgetMonth,
  DissectCapture,
  CommitCapture,
  ListCaptures,
  DeleteCapture,
)

/** The derived, shared client type the web app imports. */
export type ApiClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof ApiRpcs>,
  RpcClientError
>
