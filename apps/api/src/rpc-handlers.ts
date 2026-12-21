import { Effect } from 'effect'
import { Cookies } from 'effect/http'
import type { Headers } from 'effect/http/Headers'
import type { Rpc } from 'effect/rpc'
import { ApiRpcs } from '@tali/rpc'
import {
  BudgetForbidden,
  CaptureForbidden,
  EventForbidden,
  type ForbiddenReason,
  HabitForbidden,
  ListForbidden,
  ReminderForbidden,
  NoteForbidden,
  OccasionForbidden,
  TaskForbidden,
  Unauthorized,
  type WeekStart,
} from '@tali/domain'
import type { AuthService } from './auth-service.js'
import { BudgetService } from './budget-service.js'
import { CaptureService } from './capture-service.js'
import { EventService } from './event-service.js'
import { HabitService } from './habit-service.js'
import { SESSION_COOKIE } from './http-envelope.js'
import { ListService } from './list-service.js'
import { NoteService } from './note-service.js'
import { OccasionService } from './occasion-service.js'
import {
  type NoHousehold,
  principalFromToken,
  requireHousehold,
} from './principal.js'
import { ReminderService } from './reminder-service.js'
import { TaskService, type TaskViewer } from './task-service.js'

/**
 * The RPC handler map (ticket #36).
 *
 * Auth rides the raw HTTP request headers: Effect's RPC server merges the
 * request headers into every handler's `options.headers`, so the session
 * cookie is available exactly as it is on the plain-HTTP routes. The viewer is
 * derived server-side — a payload can never choose its user or household — and
 * carries the preferences time zone (falling back to the profile's zone) so
 * buckets are computed in the user's wall clock.
 */

/**
 * The edge always resolves `weekStart` from the stored preferences, so it can
 * promise what the service-level `TaskViewer` leaves optional.
 */
type RpcViewer = TaskViewer & { readonly weekStart: WeekStart }

const viewerFromToken = (
  token: string,
): Effect.Effect<RpcViewer, Unauthorized | NoHousehold, AuthService> =>
  Effect.gen(function* () {
    const { context, preferences } = yield* principalFromToken(token)
    const householdId = yield* requireHousehold(context)
    return {
      userId: context.user.id,
      householdId,
      timeZone: preferences.timeZone,
      weekStart: preferences.weekStart,
      defaultCheckedPlacement: preferences.checkedItemPlacement,
    }
  })

/**
 * One viewer lookup per HTTP request, not per call. Over the HTTP protocol the
 * RPC server mints a fresh `ServerClient` for every request, so a batched
 * request's calls share it; keying by that object (and the token, should a
 * call carry its own cookie) bounds the cache to the request, and the weak
 * map lets it go with the request. A long-lived protocol (a socket) would
 * cache per connection instead; only HTTP is mounted (`RpcLayer`).
 */
const viewerCache = new WeakMap<
  Rpc.ServerClient,
  Map<string, Effect.Effect<RpcViewer, Unauthorized | NoHousehold, AuthService>>
>()

export const viewerFromHeaders = (
  client: Rpc.ServerClient,
  headers: Headers,
): Effect.Effect<RpcViewer, Unauthorized | NoHousehold, AuthService> => {
  // The parser behind `request.cookies` on the plain-HTTP routes.
  const token: string | undefined = Cookies.parseHeader(
    headers['cookie'] ?? '',
  )[SESSION_COOKIE]
  if (token === undefined) {
    return Effect.fail(new Unauthorized())
  }
  return Effect.cached(viewerFromToken(token)).pipe(
    Effect.flatMap(fresh => {
      let byToken = viewerCache.get(client)
      if (byToken === undefined) {
        byToken = new Map()
        viewerCache.set(client, byToken)
      }
      // Get-or-set in one synchronous step, so concurrent calls of a batch
      // all await the first lookup.
      const viewer = byToken.get(token) ?? fresh
      byToken.set(token, viewer)
      return viewer
    }),
  )
}

/**
 * Resolve the viewer, then run the handler.
 *
 * The guard is minted once (`requireHousehold` inside `viewerFromHeaders`),
 * and this is the single place its `NoHousehold` verdict becomes an RPC
 * failure: translated into the aggregate's own forbidden tag, so a task-named
 * error never leaks into another contract. A forbidden error raised by the
 * handler itself — a real scope denial — passes through untouched.
 */
const withViewer = <A, E, R, F>(
  options: {
    readonly client: Rpc.ServerClient
    readonly headers: Headers
  },
  forbidden: (reason: ForbiddenReason) => F,
  run: (viewer: RpcViewer) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | F | Unauthorized, AuthService | R> =>
  viewerFromHeaders(options.client, options.headers).pipe(
    Effect.catchTag('NoHousehold', () => Effect.fail(forbidden('noHousehold'))),
    Effect.flatMap(run),
  )

/**
 * The per-aggregate forbidden constructors the edge translates the one
 * `NoHousehold` verdict into. Capture's refusal addresses no row, so it is
 * the one forbidden error that carries no `id`.
 */
const taskForbidden = (reason: ForbiddenReason) =>
  new TaskForbidden({ id: null, reason })
const noteForbidden = (reason: ForbiddenReason) =>
  new NoteForbidden({ id: null, reason })
const listForbidden = (reason: ForbiddenReason) =>
  new ListForbidden({ id: null, reason })
const eventForbidden = (reason: ForbiddenReason) =>
  new EventForbidden({ id: null, reason })
const habitForbidden = (reason: ForbiddenReason) =>
  new HabitForbidden({ id: null, reason })
const reminderForbidden = (reason: ForbiddenReason) =>
  new ReminderForbidden({ id: null, reason })
const occasionForbidden = (reason: ForbiddenReason) =>
  new OccasionForbidden({ id: null, reason })
const budgetForbidden = (reason: ForbiddenReason) =>
  new BudgetForbidden({ id: null, reason })
const captureForbidden = (reason: ForbiddenReason) =>
  new CaptureForbidden({ reason })

export const RpcHandlers = ApiRpcs.toLayer({
  CreateList: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.create(viewer, input))),
    ),
  GetList: ({ id }, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.get(viewer, id))),
    ),
  UpdateList: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.update(viewer, input))),
    ),
  DeleteList: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.remove(viewer, input))),
    ),
  ListLists: (_input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.list(viewer))),
    ),

  CreateListItem: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.createItem(viewer, input))),
    ),
  AppendListItems: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.appendItems(viewer, input))),
    ),
  ListListItems: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.listItems(viewer, input))),
    ),
  UpdateListItem: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.updateItem(viewer, input))),
    ),
  SetListItemChecked: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(
        Effect.flatMap(svc => svc.setItemChecked(viewer, input)),
      ),
    ),
  DeleteListItem: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.deleteItem(viewer, input))),
    ),
  ReorderListItems: (input, options) =>
    withViewer(options, listForbidden, viewer =>
      ListService.pipe(Effect.flatMap(svc => svc.reorder(viewer, input))),
    ),

  CreateTask: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.create(viewer, input))),
    ),
  GetTask: ({ id }, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.get(viewer, id))),
    ),
  UpdateTask: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.update(viewer, input))),
    ),
  MoveTask: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.move(viewer, input))),
    ),
  StartTask: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.start(viewer, input))),
    ),
  CompleteTask: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.complete(viewer, input))),
    ),
  UndoTask: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.undo(viewer, input))),
    ),
  ListTasks: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.list(viewer, input))),
    ),
  GetTaskBuckets: (_input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.buckets(viewer))),
    ),

  CreateProject: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.createProject(viewer, input))),
    ),
  RenameProject: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.renameProject(viewer, input))),
    ),
  ListProjects: (_input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.listProjects(viewer))),
    ),

  CreateTag: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.createTag(viewer, input))),
    ),
  RenameTag: (input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.renameTag(viewer, input))),
    ),
  ListTags: (_input, options) =>
    withViewer(options, taskForbidden, viewer =>
      TaskService.pipe(Effect.flatMap(svc => svc.listTags(viewer))),
    ),

  // ── Notes ─────────────────────────────────────────────────────────────

  CreateNote: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.create(viewer, input))),
    ),
  GetNote: ({ id }, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.get(viewer, id))),
    ),
  SaveNote: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.save(viewer, input))),
    ),
  UpdateNote: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.update(viewer, input))),
    ),
  SetNotePinned: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.setPinned(viewer, input))),
    ),
  SetNoteArchived: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.setArchived(viewer, input))),
    ),
  SetNoteTags: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.setTags(viewer, input))),
    ),
  TrashNote: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.trash(viewer, input))),
    ),
  RestoreNote: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.restore(viewer, input))),
    ),
  ListNotes: (input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.list(viewer, input))),
    ),
  ListPinnedNotes: (_input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.listPinned(viewer))),
    ),
  ListTrashNotes: (_input, options) =>
    withViewer(options, noteForbidden, viewer =>
      NoteService.pipe(Effect.flatMap(svc => svc.listTrash(viewer))),
    ),

  // ── Events ────────────────────────────────────────────────────────────

  CreateEvent: (input, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(Effect.flatMap(svc => svc.create(viewer, input))),
    ),
  GetEvent: ({ id }, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(Effect.flatMap(svc => svc.get(viewer, id))),
    ),
  UpdateEvent: (input, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(Effect.flatMap(svc => svc.update(viewer, input))),
    ),
  DeleteEvent: (input, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(Effect.flatMap(svc => svc.delete(viewer, input))),
    ),
  ListEvents: (input, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(Effect.flatMap(svc => svc.list(viewer, input))),
    ),
  ListEventOccurrences: (input, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(Effect.flatMap(svc => svc.occurrences(viewer, input))),
    ),
  EditEventOccurrence: (input, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(
        Effect.flatMap(svc => svc.editOccurrence(viewer, input)),
      ),
    ),
  DeleteEventOccurrence: (input, options) =>
    withViewer(options, eventForbidden, viewer =>
      EventService.pipe(
        Effect.flatMap(svc => svc.deleteOccurrence(viewer, input)),
      ),
    ),

  // ── Habits ────────────────────────────────────────────────────────────

  CreateHabit: (input, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.create(viewer, input))),
    ),
  GetHabit: ({ id }, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.get(viewer, id))),
    ),
  UpdateHabit: (input, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.update(viewer, input))),
    ),
  DeleteHabit: (input, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.delete(viewer, input))),
    ),
  RestoreHabit: (input, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.restore(viewer, input))),
    ),
  ListHabits: (_input, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.list(viewer))),
    ),
  LogHabitEntry: (input, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.logEntry(viewer, input))),
    ),
  ListHabitEntries: (input, options) =>
    withViewer(options, habitForbidden, viewer =>
      HabitService.pipe(Effect.flatMap(svc => svc.entries(viewer, input))),
    ),

  // ── Reminders ──────────────────────────────────────────────────────────
  CreateReminder: (input, options) =>
    withViewer(options, reminderForbidden, viewer =>
      ReminderService.pipe(Effect.flatMap(svc => svc.create(viewer, input))),
    ),
  GetReminder: ({ id }, options) =>
    withViewer(options, reminderForbidden, viewer =>
      ReminderService.pipe(Effect.flatMap(svc => svc.get(viewer, id))),
    ),
  UpdateReminder: (input, options) =>
    withViewer(options, reminderForbidden, viewer =>
      ReminderService.pipe(Effect.flatMap(svc => svc.update(viewer, input))),
    ),
  DeleteReminder: (input, options) =>
    withViewer(options, reminderForbidden, viewer =>
      ReminderService.pipe(Effect.flatMap(svc => svc.delete(viewer, input))),
    ),
  ListReminders: (input, options) =>
    withViewer(options, reminderForbidden, viewer =>
      ReminderService.pipe(Effect.flatMap(svc => svc.list(viewer, input))),
    ),

  // ── Occasions ─────────────────────────────────────────────────────────

  CreateOccasion: (input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(Effect.flatMap(svc => svc.create(viewer, input))),
    ),
  GetOccasion: ({ id }, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(Effect.flatMap(svc => svc.get(viewer, id))),
    ),
  UpdateOccasion: (input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(Effect.flatMap(svc => svc.update(viewer, input))),
    ),
  DeleteOccasion: (input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(Effect.flatMap(svc => svc.delete(viewer, input))),
    ),
  ListOccasions: (_input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(Effect.flatMap(svc => svc.list(viewer))),
    ),
  ListOccasionOccurrences: (input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(
        Effect.flatMap(svc => svc.occurrences(viewer, input)),
      ),
    ),
  ListOccasionReminders: (input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(
        Effect.flatMap(svc => svc.advanceReminders(viewer, input)),
      ),
    ),
  MaterialiseOccasionReminders: (input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(
        Effect.flatMap(svc => svc.materialiseReminders(viewer, input)),
      ),
    ),
  PrepareOccasionTask: (input, options) =>
    withViewer(options, occasionForbidden, viewer =>
      OccasionService.pipe(
        Effect.flatMap(svc => svc.prepareTask(viewer, input)),
      ),
    ),

  // ── Budget settlement ─────────────────────────────────────────────────

  MoveBudgetLeftover: (input, options) =>
    withViewer(options, budgetForbidden, viewer =>
      BudgetService.pipe(
        Effect.flatMap(svc => svc.moveLeftover(viewer, input)),
      ),
    ),
  CloseBudgetMonth: (input, options) =>
    withViewer(options, budgetForbidden, viewer =>
      BudgetService.pipe(Effect.flatMap(svc => svc.closeMonth(viewer, input))),
    ),
  ReopenBudgetMonth: (input, options) =>
    withViewer(options, budgetForbidden, viewer =>
      BudgetService.pipe(Effect.flatMap(svc => svc.reopenMonth(viewer, input))),
    ),

  // ── Capture ───────────────────────────────────────────────────────────

  DissectCapture: (input, options) =>
    withViewer(options, captureForbidden, viewer =>
      CaptureService.pipe(Effect.flatMap(svc => svc.dissect(viewer, input))),
    ),
  CommitCapture: (input, options) =>
    withViewer(options, captureForbidden, viewer =>
      CaptureService.pipe(Effect.flatMap(svc => svc.commit(viewer, input))),
    ),
  ListCaptures: (input, options) =>
    withViewer(options, captureForbidden, viewer =>
      CaptureService.pipe(Effect.flatMap(svc => svc.list(viewer, input))),
    ),
  DeleteCapture: (input, options) =>
    withViewer(options, captureForbidden, viewer =>
      CaptureService.pipe(Effect.flatMap(svc => svc.remove(viewer, input))),
    ),
})
