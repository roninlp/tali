import { Clock, Effect, Option, Predicate, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  Command,
  Component,
  Head,
  Subscription,
  UiSchema,
  type View,
} from 'effect/ui'
import {
  Html,
  HtmlCommand,
  HtmlKeyboard,
  HtmlSubscription,
} from 'effect/ui/html'
import { Collapsible, Menu } from 'effect/ui/kit'

import { localizeDigits, uuidV7, type EventOccurrence } from '@tali/domain'

import { type HabitRow, habitStatusLabel } from '../../habits-model'
import { tapHabitEntry, clearHabitEntryInMirror } from '../../lib/habit-log'
import {
  completeTaskInMirror,
  undoTaskInMirror,
  updateTaskInMirror,
  TaskEditPatch,
} from '../../lib/task-writes'
import type { TaskRow, MirrorSnapshot } from '../../mirror'
import {
  boundsFor,
  shiftLocalDate,
  PRIORITY_CHOICES,
} from '../../page/tasks-model'
import {
  agendaForDay,
  formatTodayHeading,
  taskDayOf,
  timeLabel,
  weekDaysFor,
  type DayAgenda,
} from '../../page/today-model'
import { Preferences } from '../../preferences-model'
import { MirrorQuery, Sync } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { InlineAlert } from '../ui/feedback'
import {
  calendarIcon,
  checkIcon,
  chevronLeftIcon,
  chevronRightIcon,
  chevronDownIcon,
  moreIcon,
} from '../ui/icons'
import { JalaliPicker } from '../ui/picker'
import { menuPlacement } from '../ui/popup'
import { QuickCapture } from '../ui/quick-capture'
import { dueShortcuts } from '../ui/quick-entry'

const Group = Schema.Literals(['dates', 'late', 'done', 'habits'])

export const TaskAction = Schema.TaggedStruct('task', {
  id: Schema.String,
  title: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  complete: Schema.Boolean,
})

export const HabitAction = Schema.TaggedStruct('habit', {
  id: Schema.String,
  title: Schema.String,
  date: Schema.String,
  timeZone: Schema.String,
  status: Schema.Literals(['done', 'partial', 'missed', 'clear']),
})

const Action = Schema.Union([TaskAction, HabitAction])

type Action = typeof Action.Type

const TodayModel = Schema.Struct({
  now: Schema.Finite,
  selected: Schema.NullOr(Schema.String),
  dates: Schema.Boolean,
  late: Schema.Boolean,
  done: Schema.Boolean,
  habits: Schema.Boolean,
  editor: Schema.NullOr(Schema.String),
  picker: Schema.NullOr(Schema.String),
  habitMenu: Schema.NullOr(Schema.String),
  undo: Schema.NullOr(Action),
  remaining: Schema.Int,
  paused: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  announcement: Schema.String,
  focused: Schema.NullOr(Schema.String),
})

type TodayModel = typeof TodayModel.Type

export const TodayMessage = UiSchema.TaggedEnum({
  TickedClock: { now: Schema.Finite },
  ToggledGroup: { group: Group, open: Schema.Boolean },
  SelectedDay: { date: Schema.NullOr(Schema.String) },
  ShiftedWeek: { days: Schema.Int },
  ToggledEditor: { id: Schema.String },
  RequestedPicker: { id: Schema.NullOr(Schema.String) },
  UpdatedTask: { id: Schema.String, patch: TaskEditPatch },
  CompletedEdit: {},
  RequestedHabitMenu: { id: Schema.NullOr(Schema.String) },
  ClickedAction: { action: Action },
  CompletedAction: { action: Action },
  FailedWrite: { message: Schema.String },
  TickedUndo: {},
  PausedUndo: { paused: Schema.Boolean },
  FocusedTask: { id: Schema.String },
  PressedShortcut: { step: Schema.Int },
})

type TodayMessage = typeof TodayMessage.Type

type H = Html.H<TodayMessage>

export class ApplyAction extends Command.Service<ApplyAction>()(
  'today/ApplyAction',
  { args: { action: Action }, success: TodayMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ action }) =>
        sync
          .write(async (store, now) => {
            if (Predicate.isTagged(action, 'task')) {
              if (action.complete)
                await completeTaskInMirror(store, action.id, now)
              else await undoTaskInMirror(store, action, now)

              return
            }

            const day = {
              habitId: action.id,
              localDate: action.date,
              timeZone: action.timeZone,
              now,
            }

            if (action.status === 'clear')
              await clearHabitEntryInMirror(store, day)
            else
              await tapHabitEntry(store, {
                ...day,
                id: uuidV7(Date.parse(now)),
                status: action.status,
              })
          })
          .pipe(
            Effect.match({
              onSuccess: () => TodayMessage.CompletedAction({ action }),
              onFailure: ({ message }) => TodayMessage.FailedWrite({ message }),
            }),
          )
    }),
  )
}

export class EditTask extends Command.Service<EditTask>()('today/EditTask', {
  args: { id: Schema.String, patch: TaskEditPatch },
  success: TodayMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ id, patch }) =>
        sync
          .write((store, now) => updateTaskInMirror(store, id, patch, now))
          .pipe(
            Effect.match({
              onSuccess: () => TodayMessage.CompletedEdit(),
              onFailure: ({ message }) => TodayMessage.FailedWrite({ message }),
            }),
          )
    }),
  )
}

const TaskRef = Html.ref('TodayTask', 'button')

const taskAction = (task: TaskRow) =>
  TodayMessage.ClickedAction({
    action: TaskAction.make({
      id: task.id,
      title: task.title,
      complete: task.status !== 'done',
      startedAt: task.startedAt,
    }),
  })

type Board = {
  model: TodayModel
  day: string
  today: string
  preferences: Preferences
  mirror: MirrorSnapshot
}

const disclosure = (
  h: H,
  board: Board,
  group: typeof Group.Type,
  label: string,
  content: () =>
    | View.Content<TodayMessage>
    | ReadonlyArray<View.Content<TodayMessage>>,
) =>
  Collapsible(h, {
    key: group,
    props: { open: board.model[group] },
    onEmit: {
      Toggled: ({ open }) => TodayMessage.ToggledGroup({ group, open }),
      Settled: () => undefined,
    },
    view: parts =>
      parts
        .root(h.div.class('min-w-0'))
        .children(
          parts
            .trigger(
              h.button.class(
                group === 'dates'
                  ? 'flex min-h-11 w-fit max-w-full cursor-pointer items-center gap-1 rounded-xl text-start text-sm font-semibold text-primary hover:underline sm:gap-2 sm:text-base'
                  : 'flex min-h-13 w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 text-start text-sm font-semibold text-base-content/80 hover:bg-primary/5',
              ),
            )
            .children(
              group === 'dates' ? calendarIcon(h, 'size-4') : undefined,
              h.span.class('min-w-0 wrap-anywhere').children(label),
              chevronDownIcon(
                h,
                board.model[group]
                  ? 'size-4 shrink-0 rotate-180'
                  : 'size-4 shrink-0',
              ),
            ),
          parts
            .panel(
              h.div.class(
                group === 'dates'
                  ? 'panel relative mt-5 grid min-w-0 gap-1 px-0.5 py-2 sm:px-2'
                  : 'grid min-w-0 gap-1',
              ),
            )
            ?.children(content()),
        ),
  })

const week = (h: H, { preferences, day, today }: Board) => {
  const cells = weekDaysFor(day, preferences.weekStart, preferences.digits)

  return h.nav
    .attr('aria-label', 'روزهای این هفته')
    .class('grid min-w-0 gap-1')
    .children(
      h.div
        .class(
          'grid grid-cols-7 gap-0.5 @max-[20rem]/agenda:grid-cols-4 sm:gap-1',
        )
        .children(
          cells.map(cell =>
            h.button
              .key(cell.key)
              .attr('type', 'button')
              .attr('aria-label', cell.label)
              .attr('aria-pressed', cell.key === day ? 'true' : 'false')
              .attr('aria-current', cell.key === today ? 'date' : undefined)
              .class(
                'group grid min-h-14 min-w-0 cursor-pointer content-center justify-items-center gap-0.5 rounded-xl py-1.5 text-base font-bold tabular-nums aria-[current=date]:ring-1 aria-[current=date]:ring-primary aria-pressed:bg-primary aria-pressed:text-primary-content hover:aria-[pressed=false]:bg-primary/10',
              )
              .on(
                'click',
                TodayMessage.SelectedDay({
                  date: cell.key === today ? null : cell.key,
                }),
              )
              .children(
                h.span
                  .attr('aria-hidden', 'true')
                  .class(
                    'text-xs font-medium text-base-content/75 group-aria-pressed:text-primary-content',
                  )
                  .children(cell.shortWeekday),
                cell.day,
              ),
          ),
        ),
      h.div.class('flex flex-wrap items-center justify-between').children(
        actionButton(h, {
          variant: 'ghost',
          square: true,
          ariaLabel: 'هفتهٔ قبل',
          onClick: TodayMessage.ShiftedWeek({ days: -7 }),
        }).children(chevronRightIcon(h, 'size-4')),
        actionButton(h, {
          variant: 'ghost',
          onClick: TodayMessage.SelectedDay({ date: null }),
        }).children('بازگشت به امروز'),
        actionButton(h, {
          variant: 'ghost',
          square: true,
          ariaLabel: 'هفتهٔ بعد',
          onClick: TodayMessage.ShiftedWeek({ days: 7 }),
        }).children(chevronLeftIcon(h, 'size-4')),
      ),
    )
}

const taskEditor = (h: H, board: Board, task: TaskRow) => {
  const id = task.id
  const due = taskDayOf(task, board.preferences.timeZone) ?? ''

  return h.div
    .class(
      'mb-2 grid min-w-0 gap-2 rounded-xl border border-base-300 bg-base-200/60 p-3 [&_.entry-dates>button]:min-h-11',
    )
    .children(
      dueShortcuts(h, {
        due,
        choices: [
          { label: 'امروز', value: board.today },
          { label: 'فردا', value: shiftLocalDate(board.today, 1) },
          { label: 'هفتهٔ بعد', value: shiftLocalDate(board.today, 7) },
          { label: 'بدون تاریخ', value: '' },
        ],
        onPick: date =>
          TodayMessage.UpdatedTask({ id, patch: { dueDate: date || null } }),
        onOpen: TodayMessage.RequestedPicker({ id }),
      }),
      h.div
        .attr('role', 'group')
        .attr('aria-label', 'اولویت')
        .class('entry-dates flex flex-wrap items-center gap-1.5 text-sm')
        .children(
          h.span
            .class('me-1 font-medium text-base-content/75')
            .children('اولویت'),
          PRIORITY_CHOICES.map(item =>
            h.button
              .attr('type', 'button')
              .attr(
                'aria-pressed',
                task.priority === item.value ? 'true' : 'false',
              )
              .on(
                'click',
                TodayMessage.UpdatedTask({
                  id,
                  patch: { priority: item.value },
                }),
              )
              .children(item.label),
          ),
        ),
      h.a
        .attr('href', AppRoute.Tasks.href())
        .class(
          'inline-flex min-h-11 w-fit items-center gap-1 text-sm font-medium text-primary hover:underline',
        )
        .children('باز کردن در کارها', chevronLeftIcon(h, 'size-4')),
      board.model.picker === id
        ? JalaliPicker(h, {
            key: 'edit-date',
            props: {
              open: true,
              mode: 'date',
              today: board.today,
              value: due,
              title: 'تاریخ موعد',
            },
            onEmit: {
              PickedValue: ({ value }) =>
                TodayMessage.UpdatedTask({ id, patch: { dueDate: value } }),
              ClearedValue: () =>
                TodayMessage.UpdatedTask({ id, patch: { dueDate: null } }),
              RequestedClose: () => TodayMessage.RequestedPicker({ id: null }),
            },
          })
        : undefined,
    )
}

const taskRow = (h: H, board: Board, task: TaskRow, late = false) => {
  const { model, preferences } = board
  const { id, title } = task
  const day = taskDayOf(task, preferences.timeZone)

  const project = task.projectId
    ? board.mirror.projects.find(row => row.id === task.projectId)
    : undefined

  const meta = [
    task.priority === 'high' ? 'اولویت بالا' : null,
    project?.title,
    task.visibility === 'private' ? 'خصوصی' : null,
    late && day ? formatTodayHeading(day, preferences.digits) : null,
    late && task.dueAt
      ? timeLabel(task.dueAt, preferences.timeZone, preferences.digits)
      : null,
    task.hasSyncError ? 'ارسال نشد' : null,
  ]
    .filter(Boolean)
    .join(' · ')

  const complete = taskAction(task)

  return h.div
    .key(id)
    .attr('data-task-id', id)
    .class('min-w-0 border-t border-base-300/70 first:border-0')
    .children(
      h.div.class('flex min-h-14 items-center gap-1 sm:gap-2').children(
        actionButton(h, {
          square: true,
          variant: 'ghost',
          disabled: model.busy,
          ariaLabel: 'انجام ' + title,
          onClick: complete,
          class: 'group size-11 shrink-0',
        }).children(
          h.span
            .class(
              'grid size-[21px] place-items-center rounded-full border-[1.5px] border-base-content/50 text-transparent group-hover:border-primary group-hover:text-primary group-focus-visible:text-primary',
            )
            .children(checkIcon(h, 'size-4')),
        ),
        h.button
          .attr('type', 'button')
          .ref(TaskRef.at(id))
          .attr('aria-expanded', model.editor === id ? 'true' : 'false')
          .attr('aria-keyshortcuts', 'Space X')
          .class(
            'flex min-h-11 min-w-0 flex-1 scroll-my-32 cursor-pointer items-center justify-between gap-2 rounded-lg py-1 pe-2 text-start hover:bg-base-content/5',
          )
          .on('focus', TodayMessage.FocusedTask({ id }))
          .on('click', TodayMessage.ToggledEditor({ id }))
          .on(
            'keydown',
            HtmlKeyboard.shortcuts([
              { key: ' ', message: complete },
              { key: 'x', message: complete },
            ]),
            { preventDefault: true },
          )
          .children(
            h.span
              .class('grid min-w-0 wrap-anywhere')
              .children(
                h.span
                  .class('text-start font-medium')
                  .children(h.bdi.children(title)),
                meta
                  ? h.span
                      .class('text-sm leading-6 text-base-content/75')
                      .children(meta)
                  : undefined,
              ),
            chevronDownIcon(
              h,
              model.editor === id
                ? 'size-4 shrink-0 rotate-180 text-primary'
                : 'size-4 shrink-0 text-base-content/60 @max-[14rem]/agenda:hidden',
            ),
          ),
      ),
      model.editor === id ? taskEditor(h, board, task) : undefined,
    )
}

const calendarLink = (day: string, kind: 'event' | 'occasion', id: string) =>
  AppRoute.Calendar.href() +
  '?date=' +
  encodeURIComponent(day) +
  '&' +
  kind +
  '=' +
  encodeURIComponent(id)

const eventRow = (h: H, board: Board, event: EventOccurrence) => {
  const detail = [event.location, event.recurring ? 'تکرارشونده' : null]
    .filter(Boolean)
    .join(' · ')

  return h.a
    .key(event.key)
    .attr('href', calendarLink(board.day, 'event', event.id))
    .attr('data-event-id', event.id)
    .class(
      'flex min-h-12 min-w-0 items-center gap-3 rounded-xl px-3 py-1 no-underline @max-[14rem]/agenda:gap-1 @max-[14rem]/agenda:px-0 hover:bg-base-content/5',
    )
    .children(
      calendarIcon(h, 'size-5 shrink-0 text-primary'),
      h.span
        .class('grid min-w-0 gap-0.5 wrap-anywhere')
        .children(
          h.strong.children(h.bdi.children(event.title)),
          detail
            ? h.span.class('text-sm text-base-content/75').children(detail)
            : undefined,
        ),
      chevronLeftIcon(h, 'ms-auto size-4 shrink-0 @max-[14rem]/agenda:hidden'),
    )
}

const habitRow = (h: H, board: Board, habit: HabitRow) => {
  const { id, title } = habit

  const items = [
    { value: 'partial', label: 'نیمه' },
    { value: 'missed', label: 'از دست رفت' },
  ]

  const log = (status: 'done' | 'partial' | 'missed') =>
    TodayMessage.ClickedAction({
      action: HabitAction.make({
        id,
        title,
        status,
        timeZone: board.preferences.timeZone,
        date: board.day,
      }),
    })

  return h.div
    .key(id)
    .class('flex min-w-0 items-center gap-1')
    .children(
      h.button
        .attr('type', 'button')
        .attr('aria-label', 'انجام ' + title)
        .disabled(board.model.busy)
        .on('click', log('done'))
        .class(
          'flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-3 text-start @max-[14rem]/agenda:gap-1 @max-[14rem]/agenda:px-0 hover:bg-base-content/5',
        )
        .children(
          h.span.class(
            'size-5 shrink-0 rounded-full border-[1.5px] border-base-content/50',
          ),
          h.span.class('min-w-0 wrap-anywhere').children(title),
        ),
      Menu(h, {
        key: 'habit-' + id,
        props: {
          open: board.model.habitMenu === id,
          items,
          ...menuPlacement,
        },
        onEmit: {
          RequestedOpen: () => TodayMessage.RequestedHabitMenu({ id }),
          RequestedClose: () => TodayMessage.RequestedHabitMenu({ id: null }),
          Picked: ({ value }) =>
            log(value === 'partial' ? 'partial' : 'missed'),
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
                  .attr('aria-label', 'وضعیت ' + title)
                  .class(
                    'btn btn-ghost btn-square size-11 text-base-content/70 aria-expanded:bg-base-200',
                  ),
              })
              .children(moreIcon(h, 'size-5')),
            menu.positioner(h.div).children(
              menu
                .popup(h.div)
                .class('menu-panel')
                .children(
                  items.map(item =>
                    menu
                      .item({ element: h.div, value: item.value })
                      .class('menu-option')
                      .children(item.label),
                  ),
                ),
            ),
          ),
      }),
    )
}

const undoBar = (h: H, model: TodayModel) => {
  const { undo, remaining } = model

  if (!undo) return undefined

  return h.div
    .attr('role', 'status')
    .class(
      'fixed start-3 end-20 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-50 max-w-sm rounded-xl border border-success/40 bg-base-100 px-2 py-1 text-sm shadow-lg lg:start-auto lg:bottom-6 lg:w-80',
    )
    .on('pointerenter', TodayMessage.PausedUndo({ paused: true }))
    .on('pointerleave', TodayMessage.PausedUndo({ paused: false }))
    .on('focusin', TodayMessage.PausedUndo({ paused: true }))
    .on('focusout', TodayMessage.PausedUndo({ paused: false }))
    .children(
      h.div.class('flex flex-wrap items-center justify-between gap-1').children(
        h.span.class('min-w-0 flex-1 truncate').children(model.announcement),
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          class: 'min-h-11',
          disabled: model.busy,
          onClick: TodayMessage.ClickedAction({ action: undo }),
        }).children('برگرداندن'),
      ),
      h.div
        .attr('aria-hidden', 'true')
        .class('h-0.5 rounded-full bg-success')
        .style({ width: (remaining / 8) * 100 + '%' }),
    )
}

const agendaView = (h: H, board: Board, agenda: DayAgenda) => {
  const { digits, timeZone } = board.preferences
  const count = (n: number) => localizeDigits(n, digits)
  const { late, untimed, done, habits, timed, next, allDay, occasions } = agenda

  if (
    !(
      late.length +
      untimed.length +
      done.length +
      habits.length +
      timed.length +
      allDay.length +
      occasions.length
    )
  )
    return h.section
      .attr('aria-label', 'برنامهٔ روز')
      .class('agenda grid justify-items-center gap-2 py-7 text-center sm:py-12')
      .children(
        calendarIcon(h, 'mb-2 size-8 text-primary'),
        h.h2
          .class('m-0 text-lg font-bold')
          .children('برای این روز برنامه‌ای ثبت نشده است.'),
        h.a
          .attr(
            'href',
            AppRoute.Calendar.href() + '?date=' + encodeURIComponent(board.day),
          )
          .class(
            'inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-primary hover:underline',
          )
          .children('برنامه‌ریزی در تقویم', chevronLeftIcon(h, 'size-4')),
      )

  return h.section
    .attr('aria-label', 'برنامهٔ روز')
    .class('agenda grid min-w-0 grid-cols-1 gap-2')
    .children(
      timed.map(group => {
        const promoted = group === next

        const time = timeLabel(
          new Date(group.start).toISOString(),
          timeZone,
          digits,
        )

        return h.div
          .key(String(group.start))
          .class(
            promoted
              ? 'panel grid min-w-0 items-start border-s-4 border-s-primary bg-primary/5 p-2 sm:grid-cols-[8rem_minmax(0,1fr)] sm:p-3'
              : 'panel grid min-w-0 items-start p-2 sm:grid-cols-[8rem_minmax(0,1fr)] sm:p-3',
          )
          .children(
            h.h2
              .class(
                'm-0 grid min-h-11 items-center gap-1 px-3 text-sm font-bold text-primary tabular-nums sm:min-h-14',
              )
              .children(
                promoted
                  ? h.span
                      .class('text-sm font-medium')
                      .children(
                        group.start <= board.model.now
                          ? 'در جریان'
                          : 'برنامهٔ بعدی',
                      )
                  : undefined,
                h.span
                  .attr('dir', 'ltr')
                  .class('w-fit text-base')
                  .children(time),
              ),
            h.div
              .class('min-w-0')
              .children(
                group.items.map(item =>
                  'task' in item
                    ? taskRow(h, board, item.task)
                    : eventRow(h, board, item.event),
                ),
              ),
          )
      }),
      allDay.length || occasions.length
        ? h.div.class('panel min-w-0 p-2 sm:p-3').children(
            h.h2
              .class('m-0 px-2 py-1 text-sm font-bold text-base-content/75')
              .children('تمام روز'),
            allDay.map(event => eventRow(h, board, event)),
            occasions.map(row =>
              h.a
                .key(row.id)
                .attr('href', calendarLink(board.day, 'occasion', row.id))
                .class(
                  'flex min-h-11 min-w-0 items-center gap-2 px-3 wrap-anywhere text-primary',
                )
                .children(row.title, chevronLeftIcon(h, 'size-4 shrink-0')),
            ),
          )
        : undefined,
      late.length
        ? disclosure(
            h,
            board,
            'late',
            'عقب‌افتاده · ' +
              count(late.length) +
              ' · از ' +
              count(agenda.oldestDays) +
              ' روز پیش',
            () => late.map(task => taskRow(h, board, task, true)),
          )
        : undefined,
      untimed.length
        ? h.section
            .attr(
              'aria-label',
              board.day === board.today ? 'کارهای امروز' : 'کارهای روز',
            )
            .class('min-w-0')
            .children(
              h.div
                .class('mb-3 flex items-center gap-2 px-1')
                .children(
                  h.h2
                    .class('m-0 text-lg font-bold sm:text-xl')
                    .children(
                      board.day === board.today ? 'کارهای امروز' : 'کارهای روز',
                    ),
                  h.span
                    .class(
                      'rounded-lg bg-primary/10 px-2 text-sm font-bold text-primary tabular-nums',
                    )
                    .children(count(untimed.length)),
                ),
              h.div
                .class('panel px-1.5 py-1 sm:px-4')
                .children(untimed.map(task => taskRow(h, board, task))),
            )
        : undefined,
      habits.length
        ? disclosure(
            h,
            board,
            'habits',
            'عادت‌های امروز · ' + count(habits.length),
            () => habits.map(habit => habitRow(h, board, habit)),
          )
        : undefined,
      done.length
        ? disclosure(h, board, 'done', 'انجام‌شده · ' + count(done.length), () =>
            done.map(task =>
              h.div
                .key(task.id)
                .class('flex min-w-0 items-center justify-between gap-2 px-2')
                .children(
                  checkIcon(h, 'size-4 shrink-0 text-success'),
                  h.span
                    .class('min-w-0 flex-1 wrap-anywhere line-through')
                    .children(task.title),
                  actionButton(h, {
                    variant: 'ghost',
                    size: 'sm',
                    class: 'min-h-11',
                    disabled: board.model.busy,
                    onClick: taskAction(task),
                  }).children('برگرداندن'),
                ),
            ),
          )
        : undefined,
    )
}

const clockSubscription = Subscription.make(
  'todayClock',
  Stream.tick('1 minute').pipe(
    Stream.mapEffect(() => Clock.currentTimeMillis),
    Stream.map(now => TodayMessage.TickedClock({ now })),
  ),
)

export const TodayPageNoDeps = Html.component({
  name: 'TodayPage',
  props: Schema.Struct({
    preferences: Preferences,
    householdId: Schema.optional(Schema.String),
    displayName: Schema.optionalKey(Schema.String),
  }),
  model: TodayModel,
  message: TodayMessage,
  queries: { mirror: { query: MirrorQuery, args: () => ({}) } },
}).make({
  init: () => ({
    now: 0,
    selected: null,
    dates: false,
    late: false,
    done: false,
    habits: false,
    editor: null,
    picker: null,
    habitMenu: null,
    undo: null,
    remaining: 0,
    paused: false,
    busy: false,
    error: null,
    announcement: '',
    focused: null,
  }),
  update: {
    TickedClock: ($, { now }) => $.evolve({ now }),
    ToggledGroup: ($, { group, open }) => $.set({ ...$.model, [group]: open }),
    SelectedDay: ($, { date }) =>
      $.evolve({
        selected: date,
        dates: false,
        editor: null,
        focused: null,
        done: false,
        late: false,
        habits: false,
      }),
    ShiftedWeek: ($, { days }) => {
      const { today } = boundsFor($.props.preferences.timeZone, $.model.now)
      const date = shiftLocalDate($.model.selected ?? today, days)

      return $.evolve({
        selected: date === today ? null : date,
        editor: null,
        focused: null,
        done: false,
        late: false,
        habits: false,
      })
    },
    ToggledEditor: ($, { id }) =>
      $.evolve({ editor: $.model.editor === id ? null : id }),
    RequestedPicker: ($, { id }) => $.evolve({ picker: id }),
    RequestedHabitMenu: ($, { id }) => $.evolve({ habitMenu: id }),
    UpdatedTask: ($, { id, patch }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true, error: null, picker: null }).run(
            EditTask.make({ id, patch }),
          ),
    CompletedEdit: $ =>
      $.evolve({ busy: false, editor: null, announcement: 'کار به‌روز شد' }),
    ClickedAction: ($, { action }) =>
      $.model.busy
        ? $.model
        : $.evolve({
            busy: true,
            error: null,
            editor: null,
            habitMenu: null,
          }).run(ApplyAction.make({ action })),
    CompletedAction: ($, { action }) => {
      const undo: Action | null = Predicate.isTagged(action, 'task')
        ? action.complete
          ? { ...action, complete: false }
          : null
        : action.status === 'clear'
          ? null
          : { ...action, status: 'clear' }

      const label = Predicate.isTagged(action, 'task')
        ? action.complete
          ? 'انجام شد'
          : 'برگشت'
        : action.status === 'clear'
          ? 'برگشت'
          : habitStatusLabel(action.status)

      return $.evolve({
        busy: false,
        undo,
        remaining: undo ? 8 : 0,
        paused: false,
        announcement: label + ' · ' + action.title,
        focused: null,
      })
    },
    FailedWrite: ($, { message }) => $.evolve({ busy: false, error: message }),
    TickedUndo: $ =>
      $.model.paused || !$.model.undo
        ? $.model
        : $.model.remaining <= 1
          ? $.evolve({ undo: null, remaining: 0 })
          : $.evolve({ remaining: $.model.remaining - 1 }),
    PausedUndo: ($, { paused }) => $.evolve({ paused }),
    FocusedTask: ($, { id }) => $.evolve({ focused: id }),
    PressedShortcut: ($, { step }) => {
      const { model, queries, props } = $

      if (
        !AsyncResult.isSuccess(queries.mirror) ||
        model.picker ||
        model.habitMenu
      )
        return model

      const { timeZone } = props.preferences
      const day = model.selected ?? boundsFor(timeZone, model.now).today

      const agenda = agendaForDay(
        queries.mirror.value.mirror,
        day,
        timeZone,
        model.now,
      )

      const rows = [
        ...agenda.timed.flatMap(group =>
          group.items.flatMap(item => ('task' in item ? [item.task] : [])),
        ),
        ...(model.late ? agenda.late : []),
        ...agenda.untimed,
      ]

      const index = rows.findIndex(task => task.id === model.focused)

      const item =
        rows[
          index < 0
            ? step === 1
              ? 0
              : rows.length - 1
            : Math.max(0, Math.min(index + step, rows.length - 1))
        ]

      if (!item) return model

      return $.evolve({ focused: item.id }).run(
        HtmlCommand.Focus.make({
          ref: TaskRef.at(item.id),
          options: { preventScroll: false },
        }).pipe(Command.asNoop),
      )
    },
  },
  subscriptions: ({ model }) => [
    clockSubscription,
    HtmlSubscription.shortcuts([
      { key: 'j', message: TodayMessage.PressedShortcut({ step: 1 }) },
      { key: 'k', message: TodayMessage.PressedShortcut({ step: -1 }) },
    ]),
    Subscription.make(
      'todayUndo',
      model.undo && !model.paused ? model.undo.id : '',
      (key: string) =>
        key
          ? Stream.tick('1 second').pipe(
              Stream.drop(1),
              Stream.map(() => TodayMessage.TickedUndo()),
            )
          : Stream.empty,
    ),
  ],
  head: () => [Head.title('امروز | تالی')],
  view: (h, model) => {
    const { preferences, householdId } = h.props
    const snapshot = h.queries.mirror

    const heading = h.h1
      .class('m-0 text-[1.85rem] leading-tight font-black sm:text-[2.4rem]')
      .children('امروز')

    const wrap =
      'page-wrap today-page @container/agenda grid min-w-0 grid-cols-1 max-w-[57rem] content-start gap-6 wrap-anywhere'

    if (
      !AsyncResult.isSuccess(snapshot) ||
      snapshot.value.status !== 'ready' ||
      !model.now
    ) {
      const failed =
        AsyncResult.isFailure(snapshot) ||
        (AsyncResult.isSuccess(snapshot) && snapshot.value.status === 'failed')

      return h.div
        .class(wrap)
        .children(
          heading,
          failed
            ? InlineAlert(h, 'حافظهٔ محلی باز نشد.')
            : h.p.attr('role', 'status').children('در حال خواندن امروز…'),
        )
    }

    const { mirror, maybeError } = snapshot.value
    const { timeZone, digits } = preferences
    const { today } = boundsFor(timeZone, model.now)
    const day = model.selected ?? today
    const board = { model, day, today, preferences, mirror }
    const agenda = agendaForDay(mirror, day, timeZone, model.now)

    return h.div.class(wrap).children(
      h.div.class('day-heading min-w-0 grid-cols-1').children(
        day === today
          ? heading
          : h.h1
              .class('m-0 text-2xl font-extrabold sm:text-3xl')
              .children('برنامهٔ روز'),
        disclosure(h, board, 'dates', formatTodayHeading(day, digits), () =>
          week(h, board),
        ),
      ),
      h.div.class('-mb-4 min-w-0').children(
        QuickCapture(h, {
          props: householdId
            ? { preferences, today, selectedDay: day, householdId }
            : { preferences, today, selectedDay: day },
        }),
      ),
      InlineAlert(h, model.error ?? Option.getOrUndefined(maybeError)),
      agendaView(h, board, agenda),
      model.undo
        ? undoBar(h, model)
        : h.span
            .attr('role', 'status')
            .class('sr-only')
            .children(model.announcement),
    )
  },
})

export const TodayPage = TodayPageNoDeps.pipe(
  Component.provide([MirrorQuery.layer, ApplyAction.layer, EditTask.layer]),
)
