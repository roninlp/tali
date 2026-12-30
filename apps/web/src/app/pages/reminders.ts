import { Array, Effect, Option, Schema, Stream } from 'effect'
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
import { RadioGroup, Select, Switch } from 'effect/ui/kit'

import { localizeDigits } from '@tali/domain'

import {
  ReminderActionMessage,
  flushQueuedReminderActions,
  respondToDispatch,
} from '../../lib/push/notification-actions'
import {
  DispatchResponse,
  ReminderInboxItem,
  fetchReminderInbox,
  respondToReminder,
} from '../../lib/reminders/api'
import { setVisibilityInMirror } from '../../lib/visibility-writes'
import {
  DEFAULT_SNOOZE_MINUTES,
  SNOOZE_CHOICES,
  criticalBadge,
  formatReminderInstant,
  formatRespondedAt,
  optionalNote,
  reminderFailureCopy,
  reminderKindLabel,
  responseCopy,
} from '../../page/reminders-model'
import { Sync } from '../data/sync'
import { actionButton } from '../ui/button'
import { EmptyState, InlineAlert } from '../ui/feedback'
import {
  alarmIcon,
  checkIcon,
  chevronDownIcon,
  clockIcon,
  lockIcon,
  remindersIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import { selectPlacement } from '../ui/popup'

/**
 * The `/reminders` inbox, ported to Effect UI.
 *
 * The ledger read is a `Query`, so loading, failure and refetching after an
 * answer come from the runtime instead of a hand-rolled generation counter.
 * The fetcher drains the service worker's queued notification answers before
 * it reads, exactly as the Foldkit Submodel did.
 *
 * Each row keeps the legacy private/shared control: the kit `Switch` writes
 * through `setVisibilityInMirror` inside `Sync.write`, and the success message
 * overlays the row's visibility until the next read. A service worker
 * `message` claiming a Done/Snooze tap is a Subscription that issues a silent
 * refresh Command, whose invalidation re-reads the ledger.
 */

const ReminderVisibility = Schema.Literals(['private', 'shared'])

type ReminderVisibility = typeof ReminderVisibility.Type

const VisibilityOverride = Schema.Struct({
  reminderId: Schema.String,
  visibility: ReminderVisibility,
})

type VisibilityOverride = typeof VisibilityOverride.Type

export class ReminderInboxQuery extends Query.Service<ReminderInboxQuery>()(
  'reminders/Inbox',
  {
    args: { history: Schema.Boolean },
    success: Schema.Array(ReminderInboxItem),
    error: Schema.String,
    staleTime: 0,
  },
) {
  static readonly layer = this.toLayer(
    ({ history }: { readonly history: boolean }) =>
      Effect.gen(function* () {
        yield* flushQueuedReminderActions(respondToDispatch).pipe(Effect.ignore)

        const result = yield* fetchReminderInbox({ history })

        return result.ok
          ? result.value
          : yield* Effect.fail(reminderFailureCopy(result.error))
      }),
  )
}

export const RemindersMessage = UiSchema.TaggedEnum({
  ToggledView: { value: Schema.Array(Schema.String) },
  RequestedOpenSnooze: {},
  RequestedCloseSnooze: {},
  PickedSnoozeMinutes: { minutes: Schema.Int },
  ToggledReminderVisibility: {
    reminderId: Schema.String,
    visibility: ReminderVisibility,
  },
  CompletedSetVisibility: {
    reminderId: Schema.String,
    visibility: ReminderVisibility,
  },
  FailedSetVisibility: { reminderId: Schema.String, message: Schema.String },
  ReceivedReminderAction: {},
  ClickedRetryInbox: {},
  ClickedRespond: {
    dispatchId: Schema.String,
    response: DispatchResponse,
  },
  CompletedRespond: { dispatchId: Schema.String },
  FailedRespond: { message: Schema.String },
})

export type RemindersMessage = typeof RemindersMessage.Type

export class RespondToReminder extends Command.Service<RespondToReminder>()(
  'reminders/RespondToReminder',
  {
    args: {
      dispatchId: Schema.String,
      response: DispatchResponse,
      maybeSnoozeMinutes: Schema.Option(Schema.Int),
    },
    success: RemindersMessage,
    invalidates: () => [ReminderInboxQuery],
  },
) {
  static readonly layer = this.toLayer(
    ({
      dispatchId,
      response,
      maybeSnoozeMinutes,
    }: {
      readonly dispatchId: string
      readonly response: DispatchResponse
      readonly maybeSnoozeMinutes: Option.Option<number>
    }) =>
      respondToReminder(
        Option.match(maybeSnoozeMinutes, {
          onNone: () => ({ dispatchId, response }),
          onSome: snoozeMinutes => ({ dispatchId, response, snoozeMinutes }),
        }),
      ).pipe(
        Effect.map(result =>
          result.ok
            ? RemindersMessage.CompletedRespond({ dispatchId })
            : RemindersMessage.FailedRespond({
                message: reminderFailureCopy(result.error),
              }),
        ),
      ),
  )
}

/**
 * Commit the private/shared choice to the mirror, as the legacy screen did.
 * No invalidation: the server's ledger read can lag the outbox, so the
 * success message overlays the row instead of re-reading a stale value.
 */
export class SetReminderVisibility extends Command.Service<SetReminderVisibility>()(
  'reminders/SetReminderVisibility',
  {
    args: {
      reminderId: Schema.String,
      visibility: ReminderVisibility,
    },
    success: RemindersMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({
        reminderId,
        visibility,
      }: {
        readonly reminderId: string
        readonly visibility: ReminderVisibility
      }) =>
        sync
          .write((store, now) =>
            setVisibilityInMirror(
              store,
              'reminder',
              reminderId,
              visibility,
              now,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                RemindersMessage.CompletedSetVisibility({
                  reminderId,
                  visibility,
                }),
              onFailure: error =>
                RemindersMessage.FailedSetVisibility({
                  reminderId,
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

/** A silent re-read of the ledger after the service worker reports a tap. */
export class RefreshReminderInbox extends Command.Service<RefreshReminderInbox>()(
  'reminders/RefreshReminderInbox',
  { invalidates: () => [ReminderInboxQuery] },
) {
  static readonly layer = this.toLayer(() => Effect.void)
}

/**
 * The worker's `message` event, decoded to `ReceivedReminderAction`. The
 * target is a parameter so a test can supply its own listener list, and the
 * caller guards for a host without `navigator.serviceWorker`.
 */
export const reminderActionEvents = (
  target: Stream.EventListener<MessageEvent>,
): Stream.Stream<RemindersMessage> => {
  const decodeAction = Schema.decodeUnknownOption(ReminderActionMessage)

  return Stream.fromEventListener<MessageEvent>(target, 'message').pipe(
    Stream.filter(event => Option.isSome(decodeAction(event.data))),
    Stream.map(() => RemindersMessage.ReceivedReminderAction()),
  )
}

const serviceWorkerActionEvents = (
  container: ServiceWorkerContainer,
): Stream.Stream<RemindersMessage> =>
  reminderActionEvents({
    addEventListener: (event, listener) =>
      // SAFETY: a service worker's `message` event always carries MessageEvent,
      // and the listener is only registered for that event name.
      container.addEventListener(event, listener as EventListener),
    removeEventListener: (event, listener) =>
      // SAFETY: the same listener identity and event name are removed.
      container.removeEventListener(event, listener as EventListener),
  })

/**
 * A tap on a notification's Done/Snooze appends to the device-local queue and
 * messages the page, so the open inbox re-reads and drains it.
 */
export const remindersServiceWorkerSubscription = Subscription.make(
  'remindersServiceWorker',
  Stream.suspend(() =>
    typeof navigator === 'undefined' || !('serviceWorker' in navigator)
      ? Stream.empty
      : serviceWorkerActionEvents(navigator.serviceWorker),
  ),
)

const SNOOZE_ITEMS = SNOOZE_CHOICES.map(minutes => ({
  value: String(minutes),
  label: `${localizeDigits(minutes)} دقیقه`,
}))

const VIEW_ITEMS = [
  { value: 'inbox', label: 'صندوق' },
  { value: 'history', label: 'تاریخچه' },
]

const SEGMENTED_OPTION_CLASS =
  'segmented-option min-h-11 px-2.5 text-sm aria-checked:bg-base-100 aria-checked:font-semibold aria-checked:text-base-content aria-checked:shadow-panel'

const RemindersPageDef = Html.component({
  name: 'RemindersPage',
  model: Schema.Struct({
    isHistory: Schema.Boolean,
    snoozeMinutes: Schema.Int,
    isSnoozeOpen: Schema.Boolean,
    maybeBusyDispatchId: Schema.Option(Schema.String),
    maybeActionError: Schema.Option(Schema.String),
    maybeErrorTarget: Schema.Option(Schema.String),
    visibilityOverrides: Schema.Array(VisibilityOverride),
  }),
  message: RemindersMessage,
  queries: {
    inbox: {
      query: ReminderInboxQuery,
      args: ({ model }) => ({ history: model.isHistory }),
    },
  },
})

const snoozePicker = <M>(
  h: Html.H<M>,
  model: { readonly isSnoozeOpen: boolean; readonly snoozeMinutes: number },
  messages: {
    readonly onOpen: M
    readonly onClose: M
    readonly onPick: (minutes: number) => M
  },
) =>
  Select(h, {
    key: 'snooze-select',
    props: {
      open: model.isSnoozeOpen,
      value: String(model.snoozeMinutes),
      items: SNOOZE_ITEMS,
      ...selectPlacement,
    },
    onEmit: {
      RequestedOpen: () => messages.onOpen,
      RequestedClose: () => messages.onClose,
      Picked: ({ value }) => messages.onPick(Number(value)),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class('flex min-w-0 flex-wrap items-center gap-2').children(
        select
          .label(h.div.class('text-sm font-medium text-base-content/75'))
          .children('مدت تعویق'),
        h.div.children(
          select
            .trigger(
              h.button.attr('type', 'button').class('listbox-trigger min-h-11'),
            )
            .children(
              clockIcon(h, 'size-4 text-secondary'),
              select.value(h.span),
              select.icon(h.span).children(chevronDownIcon(h, 'size-4')),
            ),
          select.positioner(h.div).children(
            select
              .popup(h.div)
              .class('select-panel')
              .children(
                SNOOZE_ITEMS.map(item =>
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
      ),
  })

const withVisibilityOverride = (
  overrides: ReadonlyArray<VisibilityOverride>,
  override: VisibilityOverride,
): ReadonlyArray<VisibilityOverride> => [
  ...Array.filter(
    overrides,
    current => current.reminderId !== override.reminderId,
  ),
  override,
]

const visibilityOf = (
  overrides: ReadonlyArray<VisibilityOverride>,
  item: ReminderInboxItem,
): ReminderVisibility =>
  Option.match(
    Array.findFirst(
      overrides,
      override => override.reminderId === item.reminderId,
    ),
    {
      onNone: () => item.visibility,
      onSome: override => override.visibility,
    },
  )

const metadata = <M>(
  h: Html.H<M>,
  item: ReminderInboxItem,
  visibility: ReminderVisibility,
) => {
  const maybeBadge = criticalBadge(item.tier)
  const maybeNote = optionalNote(item.note)

  return h.div
    .class(
      'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[0.8125rem] text-base-content/75',
    )
    .children(
      Option.match(maybeBadge, {
        onNone: () =>
          h.span.class('font-medium').children(reminderKindLabel(item.kind)),
        onSome: badge =>
          h.span.class('badge badge-error badge-sm').children(`مهم · ${badge}`),
      }),
      h.span
        .class('inline-flex items-center gap-1')
        .children(
          visibility === 'shared' ? undefined : lockIcon(h, 'size-3.5'),
          visibility === 'shared' ? 'مشترک با خانه' : 'فقط خودم',
        ),
      Option.match(maybeNote, {
        onNone: () => undefined,
        onSome: note =>
          h.span
            .class(
              'mt-1 basis-full text-sm leading-7 whitespace-pre-line text-base-content/80 wrap-anywhere',
            )
            .children(note),
      }),
    )
}

const VISIBILITY_SWITCH_CLASS =
  'inline-flex h-6 w-[2.625rem] flex-none cursor-pointer items-center justify-start rounded-full border border-base-content/45 bg-base-content/55 p-0.5 transition-colors data-[checked]:justify-end data-[checked]:border-primary data-[checked]:bg-primary data-[disabled]:opacity-55'

const VISIBILITY_THUMB_CLASS =
  'size-[1.125rem] rounded-full bg-base-100 shadow-sm transition-colors data-[checked]:bg-primary-content'

const visibilityControl = <M>(
  h: Html.H<M>,
  visibility: ReminderVisibility,
  isBusy: boolean,
  onToggle: (visibility: ReminderVisibility) => M,
) =>
  Switch(h, {
    props: { checked: visibility === 'shared', disabled: isBusy },
    onToggle: ({ checked }) => onToggle(checked ? 'shared' : 'private'),
    view: parts =>
      h.label
        .class(
          'flex min-h-11 w-fit cursor-pointer items-center gap-2 text-[0.8125rem] font-medium text-base-content/80',
        )
        .children(
          parts
            .root(h.button.class(VISIBILITY_SWITCH_CLASS))
            .children(parts.thumb(h.span.class(VISIBILITY_THUMB_CLASS))),
          'اشتراک با خانه',
        ),
  })

const row = <M>(
  h: Html.H<M>,
  item: ReminderInboxItem,
  visibility: ReminderVisibility,
  isBusy: boolean,
  isHistory: boolean,
  isResponding: boolean,
  error: string | undefined,
  handlers: {
    readonly onRespond: (response: DispatchResponse) => M
    readonly onToggleVisibility: (visibility: ReminderVisibility) => M
  },
) =>
  h.li
    .key(item.dispatch.id)
    .class('panel grid min-w-0 grid-cols-1 gap-3 p-4 sm:p-5')
    .children(
      h.div.class('flex items-start gap-3').children(
        h.span
          .attr('aria-hidden', 'true')
          .class(
            item.tier === 'critical'
              ? 'grid size-10 flex-none place-items-center rounded-2xl bg-error/10 text-error'
              : 'grid size-10 flex-none place-items-center rounded-2xl bg-secondary/10 text-secondary',
          )
          .children(
            isBusy
              ? h.span.class('spinner spinner-sm')
              : alarmIcon(h, 'size-5'),
          ),
        h.div
          .class('grid min-w-0 flex-1 grid-cols-1 gap-1.5')
          .children(
            h.h2
              .class('m-0 text-[1.0625rem] leading-7 font-bold wrap-anywhere')
              .children(h.bdi.children(item.title)),
            h.time
              .attr('datetime', item.dispatch.scheduledFor)
              .class('text-sm font-medium text-base-content/75 tabular-nums')
              .children(formatReminderInstant(item.dispatch.scheduledFor)),
            metadata(h, item, visibility),
          ),
      ),
      h.div
        .class(
          'flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-base-300/75 pt-2',
        )
        .children(
          isHistory
            ? h.p
                .class(
                  'm-0 flex flex-wrap items-center gap-x-2 text-sm leading-7',
                )
                .children(
                  h.span
                    .class('font-semibold text-primary')
                    .children(responseCopy(item.dispatch.response)),
                  h.span
                    .class('text-base-content/75 tabular-nums')
                    .children(formatRespondedAt(item.dispatch.respondedAt)),
                )
            : h.div
                .class('flex w-full flex-wrap items-center gap-1.5 sm:w-auto')
                .children(
                  h.span
                    .attr('role', 'status')
                    .class('sr-only')
                    .children(isBusy ? 'در حال ثبت…' : ''),
                  actionButton(h, {
                    onClick: handlers.onRespond('done'),
                    class: 'min-h-11 px-2.5',
                    disabled: isResponding,
                  }).children('انجام شد'),
                  actionButton(h, {
                    onClick: handlers.onRespond('snooze'),
                    variant: 'outline',
                    class: 'min-h-11 px-2.5',
                    disabled: isResponding,
                  }).children('به تعویق'),
                  actionButton(h, {
                    onClick: handlers.onRespond('dismiss'),
                    variant: 'ghost',
                    class: 'min-h-11 px-2.5',
                    disabled: isResponding,
                  }).children('کنار گذاشتن'),
                ),
          visibilityControl(h, visibility, isBusy, handlers.onToggleVisibility),
        ),
      InlineAlert(h, error),
    )

export const RemindersPageNoDeps = RemindersPageDef.make({
  init: () => ({
    isHistory: false,
    snoozeMinutes: DEFAULT_SNOOZE_MINUTES,
    isSnoozeOpen: false,
    maybeBusyDispatchId: Option.none(),
    maybeActionError: Option.none(),
    maybeErrorTarget: Option.none(),
    visibilityOverrides: [],
  }),

  update: {
    ToggledView: ($, { value }) =>
      $.evolve({ isHistory: value.includes('history'), isSnoozeOpen: false }),

    RequestedOpenSnooze: $ => $.evolve({ isSnoozeOpen: true }),
    RequestedCloseSnooze: $ => $.evolve({ isSnoozeOpen: false }),

    PickedSnoozeMinutes: ($, { minutes }) =>
      $.evolve({ snoozeMinutes: minutes, isSnoozeOpen: false }),

    ToggledReminderVisibility: ($, { reminderId, visibility }) =>
      $.evolve({
        maybeActionError: Option.none(),
        visibilityOverrides: withVisibilityOverride(
          $.model.visibilityOverrides,
          { reminderId, visibility },
        ),
      }).run(SetReminderVisibility.make({ reminderId, visibility })),

    CompletedSetVisibility: ($, { reminderId, visibility }) =>
      $.evolve({
        visibilityOverrides: withVisibilityOverride(
          $.model.visibilityOverrides,
          { reminderId, visibility },
        ),
      }),

    FailedSetVisibility: ($, { message, reminderId }) =>
      $.evolve({
        maybeActionError: Option.some(message),
        maybeErrorTarget: Option.some(reminderId),
        visibilityOverrides: Array.filter(
          $.model.visibilityOverrides,
          override => override.reminderId !== reminderId,
        ),
      }),

    ClickedRetryInbox: $ => $.run(RefreshReminderInbox.make()),
    ReceivedReminderAction: $ => $.run(RefreshReminderInbox.make()),

    ClickedRespond: ($, { dispatchId, response }) => {
      if (Option.isSome($.model.maybeBusyDispatchId)) {
        return $.model
      }

      return $.evolve({
        maybeBusyDispatchId: Option.some(dispatchId),
        maybeActionError: Option.none(),
      }).run(
        RespondToReminder.make({
          dispatchId,
          response,
          maybeSnoozeMinutes:
            response === 'snooze'
              ? Option.some($.model.snoozeMinutes)
              : Option.none(),
        }),
      )
    },

    CompletedRespond: $ => $.evolve({ maybeBusyDispatchId: Option.none() }),

    FailedRespond: ($, { message }) =>
      $.evolve({
        maybeBusyDispatchId: Option.none(),
        maybeActionError: Option.some(message),
        maybeErrorTarget: $.model.maybeBusyDispatchId,
      }),
  },

  subscriptions: () => [remindersServiceWorkerSubscription],

  head: () => [Head.title('یادآورها | تالی')],

  view: (h, model) => {
    return h.div.class('page-wrap grid max-w-4xl grid-cols-1 gap-5').children(
      PageHeader(h, {
        title: model.isHistory ? 'تاریخچه‌ی یادآوری‌ها' : 'یادآورها',
        subtitle: model.isHistory ? 'پاسخ‌های پیشین شما' : 'در انتظار پاسخ شما',
        actions: RadioGroup(h, {
          key: 'reminders-view',
          props: {
            value: model.isHistory ? 'history' : 'inbox',
            items: VIEW_ITEMS,
          },
          onEmit: {
            Picked: ({ value }) =>
              RemindersMessage.ToggledView({ value: [value] }),
          },
          view: group =>
            group
              .root(h.div.class('segmented'))
              .attr('aria-label', 'نمای یادآوری‌ها')
              .children(
                VIEW_ITEMS.map(item =>
                  group
                    .radio({
                      element: h.button.class(SEGMENTED_OPTION_CLASS),
                      value: item.value,
                    })
                    .children(item.label),
                ),
              ),
        }),
      }),
      AsyncResult.match(h.queries.inbox, {
        onInitial: () =>
          h.p
            .class(
              'panel m-0 flex items-center justify-center gap-2 p-8 text-sm leading-7 text-base-content/75',
            )
            .attr('role', 'status')
            .children(
              h.span.class('spinner spinner-sm'),
              'در حال دریافت یادآورها…',
            ),
        onFailure: () =>
          h.div
            .class(
              'panel grid justify-items-center gap-3 px-5 py-10 text-center sm:py-14',
            )
            .children(
              InlineAlert(h, Option.getOrUndefined(model.maybeActionError)),
              h.span
                .attr('aria-hidden', 'true')
                .class(
                  'grid size-12 place-items-center rounded-2xl bg-warning/10 text-warning',
                )
                .children(remindersIcon(h, 'size-6')),
              h.p
                .attr('role', 'alert')
                .class('m-0 text-base font-semibold leading-7')
                .children(
                  model.isHistory
                    ? 'خواندن تاریخچهٔ یادآورها ممکن نشد.'
                    : 'فهرست یادآورهای بی‌پاسخ بارگیری نشد.',
                ),
              h.p
                .class('m-0 text-sm leading-7 text-base-content/75')
                .children('اتصال اینترنت را بررسی کنید و دوباره تلاش کنید.'),
              actionButton(h, {
                variant: 'outline',
                class: 'mt-1 min-h-11',
                onClick: RemindersMessage.ClickedRetryInbox(),
              }).children('تلاش دوباره'),
            ),
        onSuccess: ({ value }) => {
          const error = Option.getOrUndefined(model.maybeActionError)

          const errorTarget = value.find(
            item =>
              Option.contains(model.maybeErrorTarget, item.dispatch.id) ||
              Option.contains(model.maybeErrorTarget, item.reminderId),
          )

          if (value.length === 0) {
            return [
              InlineAlert(h, error),
              EmptyState(h, {
                title: model.isHistory
                  ? 'هنوز تاریخچه‌ای ندارید'
                  : 'یادآوری بی‌پاسخی نیست',
                description: model.isHistory
                  ? 'پاسخ‌های ثبت‌شده به یادآوری‌ها اینجا می‌آیند.'
                  : 'اگر یادآوری را از دست بدهید، می‌توانید اینجا به آن پاسخ دهید.',
                icon: remindersIcon(h, 'size-6'),
              }),
            ]
          }

          return h.div.class('grid min-w-0 grid-cols-1 gap-3').children(
            h.div
              .class('flex flex-wrap items-center justify-between gap-2')
              .children(
                h.p
                  .class('m-0 text-sm font-medium text-base-content/75')
                  .children(`${localizeDigits(value.length)} یادآور`),
                model.isHistory
                  ? undefined
                  : snoozePicker(h, model, {
                      onOpen: RemindersMessage.RequestedOpenSnooze(),
                      onClose: RemindersMessage.RequestedCloseSnooze(),
                      onPick: minutes =>
                        RemindersMessage.PickedSnoozeMinutes({ minutes }),
                    }),
              ),
            errorTarget ? undefined : InlineAlert(h, error),
            h.ul
              .class('m-0 grid min-w-0 grid-cols-1 list-none gap-3 p-0')
              .children(
                value.map(item =>
                  row(
                    h,
                    item,
                    visibilityOf(model.visibilityOverrides, item),
                    Option.contains(
                      model.maybeBusyDispatchId,
                      item.dispatch.id,
                    ),
                    model.isHistory,
                    Option.isSome(model.maybeBusyDispatchId),
                    item === errorTarget ? error : undefined,
                    {
                      onRespond: response =>
                        RemindersMessage.ClickedRespond({
                          dispatchId: item.dispatch.id,
                          response,
                        }),
                      onToggleVisibility: visibility =>
                        RemindersMessage.ToggledReminderVisibility({
                          reminderId: item.reminderId,
                          visibility,
                        }),
                    },
                  ),
                ),
              ),
          )
        },
      }),
    )
  },
})

export const RemindersPage = RemindersPageNoDeps.pipe(
  Component.provide([
    ReminderInboxQuery.layer,
    RespondToReminder.layer,
    SetReminderVisibility.layer,
    RefreshReminderInbox.layer,
  ]),
)
