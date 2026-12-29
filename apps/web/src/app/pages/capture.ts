import { Effect, Match, Option, Schema, Stream, Struct } from 'effect'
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
  Collapsible,
  Field,
  NumberField,
  RadioGroup,
  ToggleGroup,
} from 'effect/ui/kit'

import {
  Capture,
  CaptureCommitResult,
  type CaptureCreatedRow,
  CaptureDraft,
  type CaptureDraftKind,
  CaptureId,
  isAllDayEventTiming,
  isDailyReminderRepeat,
  isEventCaptureDraft,
  isHabitCaptureDraft,
  isIntervalReminderRepeat,
  isNoteCaptureDraft,
  isReminderCaptureDraft,
  isTaskCaptureDraft,
  isTimedEventTiming,
  isWeekdaysHabitFrequency,
  isWeeklyHabitFrequency,
  isWeeklyReminderRepeat,
  localizeDigits,
  uuidV7,
  weekdaysHabitFrequency,
  weeklyReminderRepeat,
} from '@tali/domain'

import {
  commitCapture,
  deleteCapture,
  dissectCapture,
  listCaptures,
} from '../../lib/capture-api'
import { loadCaptureText, saveCaptureText } from '../../lib/capture-draft-cache'
import { instantPartsOf } from '../../lib/capture-instant'
import { MirrorQuery, type SyncSnapshot } from '../data/sync'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { ConfirmDialog } from '../ui/confirm'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { textField } from '../ui/field'
import { sparklesIcon } from '../ui/icons'
import { PageHeader } from '../ui/page'
import {
  JalaliPicker,
  PickerMode,
  pickerDisplayValue,
  pickerTrigger,
} from '../ui/picker'
import {
  CaptureCard,
  CapturePhase,
  CapturePicker,
  CapturePickerKind,
  answerNeedsInput,
  applyPickerValue,
  cardToDraft,
  pickerTitle,
  setHabitFrequency,
  setReminderRepeat,
  updateNumberField,
} from './capture-model'

/**
 * The `/capture` screen, ported to Effect UI.
 *
 * One composer, one Dissect, a flat set of review cards, one Commit. The text
 * is mirrored to localStorage through a Command so a reload never loses it;
 * Capture itself is network-only, so the page says so offline and offers a
 * retry instead of pretending a write is queued.
 *
 * The recent captures are a `Query` (the RPC ledger the Foldkit page loaded
 * with its own generation counter), and the mirror query only supplies the
 * viewer's connectivity, the same `isOnline` the Foldkit inputs carried.
 * Needs Input is a typed picker on the card, never a second model call.
 *
 * The draft rules (structural fields, instant resolution, Needs Input) live in
 * `capture-model.ts`, which the card view and update both fold through.
 */

// ── Reads ─────────────────────────────────────────────────────────────────

export class CaptureHistoryQuery extends Query.Service<CaptureHistoryQuery>()(
  'capture/History',
  {
    args: { limit: Schema.Int },
    success: Schema.Array(Capture),
    error: Schema.String,
    staleTime: 0,
  },
) {
  static readonly layer = this.toLayer(
    ({ limit }: { readonly limit: number }) =>
      listCaptures({ limit }).pipe(
        Effect.flatMap(result =>
          result.ok
            ? Effect.succeed(result.value)
            : Effect.fail(result.error.message),
        ),
      ),
  )
}

// ── Messages, events and writes ───────────────────────────────────────────

export const CaptureMessage = UiSchema.TaggedEnum({
  UpdatedText: { value: Schema.String },
  CachedDraft: { text: Schema.String },
  SubmittedDissect: {},
  ClickedRetryDissect: {},
  CompletedDissect: { capture: Capture },
  FailedDissect: {
    message: Schema.String,
    maybeRetryAfter: Schema.Option(Schema.Int),
  },
  SubmittedCommit: {},
  ClickedRetryCommit: {},
  CompletedCommit: { result: CaptureCommitResult },
  FailedCommit: { message: Schema.String },
  ClickedDiscardCard: { index: Schema.Int },
  UpdatedCardTitle: { index: Schema.Int, value: Schema.String },
  AnsweredNeedsInput: {
    index: Schema.Int,
    field: Schema.String,
    value: Schema.String,
  },
  SelectedHabitFrequency: {
    index: Schema.Int,
    kind: Schema.Literals(['daily', 'weekdays', 'weekly']),
  },
  SelectedReminderRepeat: {
    index: Schema.Int,
    kind: Schema.Literals(['once', 'daily', 'weekly', 'interval']),
  },
  ToggledWeekdays: {
    index: Schema.Int,
    kind: Schema.Literals(['habit', 'reminder']),
    days: Schema.Array(Schema.Int),
  },
  ChangedNumberField: {
    index: Schema.Int,
    field: Schema.String,
    value: Schema.Int,
  },
  ClickedNewCapture: {},
  ClickedToggleHistory: { captureId: Schema.String },
  RequestedHistoryRefresh: {},
  ClickedRetryHistory: { captureId: Schema.String },
  ClickedDeleteHistory: { captureId: Schema.String },
  RequestedCloseDelete: {},
  ConfirmedDeleteHistory: {},
  CompletedDeleteHistory: { captureId: Schema.String },
  FailedDeleteHistory: { message: Schema.String },
  RequestedOpenPicker: {
    kind: CapturePickerKind,
    index: Schema.Int,
    field: Schema.String,
    mode: PickerMode,
    value: Schema.String,
    title: Schema.String,
  },
  RequestedClosePicker: {},
  PickedPickerValue: { value: Schema.String },
})

export type CaptureMessage = typeof CaptureMessage.Type

export class DissectCapture extends Command.Service<DissectCapture>()(
  'capture/DissectCapture',
  {
    args: { text: Schema.String },
    success: CaptureMessage,
    invalidates: () => [CaptureHistoryQuery],
  },
) {
  static readonly layer = this.toLayer(({ text }: { readonly text: string }) =>
    dissectCapture({ text }).pipe(
      Effect.map(result =>
        result.ok
          ? CaptureMessage.CompletedDissect({ capture: result.value })
          : CaptureMessage.FailedDissect({
              message: result.error.message,
              maybeRetryAfter: Option.fromNullishOr(
                result.error.retryAfterSeconds,
              ),
            }),
      ),
    ),
  )
}

export class CommitCapture extends Command.Service<CommitCapture>()(
  'capture/CommitCapture',
  {
    args: {
      captureId: Schema.String,
      drafts: Schema.Array(CaptureDraft),
    },
    success: CaptureMessage,
    invalidates: () => [CaptureHistoryQuery],
  },
) {
  static readonly layer = this.toLayer(
    ({
      captureId,
      drafts,
    }: {
      readonly captureId: string
      readonly drafts: ReadonlyArray<CaptureDraft>
    }) =>
      commitCapture({
        captureId: CaptureId.make(captureId),
        drafts,
      }).pipe(
        Effect.map(result =>
          result.ok
            ? CaptureMessage.CompletedCommit({ result: result.value })
            : CaptureMessage.FailedCommit({ message: result.error.message }),
        ),
      ),
  )
}

export class DeleteCapture extends Command.Service<DeleteCapture>()(
  'capture/DeleteCapture',
  {
    args: { captureId: Schema.String },
    success: CaptureMessage,
    invalidates: () => [CaptureHistoryQuery],
  },
) {
  static readonly layer = this.toLayer(
    ({ captureId }: { readonly captureId: string }) =>
      deleteCapture({ captureId: CaptureId.make(captureId) }).pipe(
        Effect.map(result =>
          result.ok
            ? CaptureMessage.CompletedDeleteHistory({ captureId })
            : CaptureMessage.FailedDeleteHistory({
                message: result.error.message,
              }),
        ),
      ),
  )
}

/** Mirrors the composer text to localStorage, keyed by the signed-in user. */
export class CacheCaptureText extends Command.Service<CacheCaptureText>()(
  'capture/CacheCaptureText',
  { args: { userId: Schema.String, text: Schema.String } },
) {
  static readonly layer = this.toLayer(
    ({ userId, text }: { readonly userId: string; readonly text: string }) =>
      Effect.sync(() => {
        saveCaptureText(userId, text)
      }),
  )
}

// ── Model ─────────────────────────────────────────────────────────────────

const CapturePageProps = Schema.Struct({
  userId: Schema.String,
  timeZone: Schema.String,
  /** `persian` unless the household opted into Latin digits. */
  digits: Schema.String,
  /** Today in the household zone, as `YYYY-MM-DD`, for the picker shortcut. */
  today: Schema.String,
})

export type CapturePageProps = typeof CapturePageProps.Type

const CaptureModel = Schema.Struct({
  text: Schema.String,
  phase: CapturePhase,
  cards: Schema.Array(CaptureCard),
  maybeCaptureId: Schema.Option(Schema.String),
  maybeResult: Schema.Option(CaptureCommitResult),
  maybeError: Schema.Option(Schema.String),
  maybePicker: Schema.Option(CapturePicker),
  maybeHistoryError: Schema.Option(Schema.String),
  maybeDeleteTarget: Schema.Option(Schema.String),
  expandedHistoryId: Schema.Option(Schema.String),
})

export type CaptureModel = typeof CaptureModel.Type

type Digits = 'persian' | 'latin'

const digitsOf = (props: CapturePageProps): Digits =>
  props.digits === 'latin' ? 'latin' : 'persian'

const OFFLINE_MESSAGE =
  'برای دریافت پیشنهادها به اینترنت وصل شوید. پیش‌نویس روی این دستگاه می‌ماند.'

const MODEL_FAILURE_FALLBACK =
  'پیشنهادها آماده نشدند. متن ذخیره شده است. دوباره تلاش کنید.'

const PARTIAL_COMMIT_MESSAGE =
  'بخشی از موارد ثبت شد. دوباره تلاش کنید تا بقیه هم بدون تکرار ثبت شوند.'

const withError = (model: CaptureModel, message: string): CaptureModel => ({
  ...model,
  maybeError: Option.some(message),
})

const updateCard = (
  model: CaptureModel,
  index: number,
  update: (card: CaptureCard) => CaptureCard,
): CaptureModel => ({
  ...model,
  cards: model.cards.map((card, cardIndex) =>
    cardIndex === index ? update(card) : card,
  ),
})

export const visibleCards = (model: CaptureModel): ReadonlyArray<CaptureCard> =>
  model.cards.filter(card => !card.isDiscarded)

const freshComposer = (model: CaptureModel, text: string): CaptureModel => ({
  ...model,
  text,
  phase: 'idle',
  cards: [],
  maybeCaptureId: Option.none(),
  maybeResult: Option.none(),
  maybeError: Option.none(),
  maybePicker: Option.none(),
})

const isOnlineOf = (result: AsyncResult.AsyncResult<SyncSnapshot>): boolean =>
  AsyncResult.isSuccess(result) ? result.value.isOnline : true

const historyOf = (
  result: AsyncResult.AsyncResult<ReadonlyArray<Capture>, string>,
): ReadonlyArray<Capture> => (AsyncResult.isSuccess(result) ? result.value : [])

// ── View copy and small parts ─────────────────────────────────────────────

const TYPE_LABELS: Readonly<Record<CaptureDraftKind, string>> = {
  task: 'کار',
  event: 'رویداد',
  note: 'یادداشت',
  habit: 'عادت',
  reminder: 'یادآور',
}

const STATUS_LABELS: Readonly<Record<Capture['status'], string>> = {
  pending: 'در حال بررسی متن',
  parsed: 'آماده‌ی بررسی',
  failed: 'ناموفق',
  committed: 'ساخته شد',
}

const WEEKDAYS: ReadonlyArray<{
  readonly day: number
  readonly label: string
}> = [
  { day: 6, label: 'شنبه' },
  { day: 7, label: 'یکشنبه' },
  { day: 1, label: 'دوشنبه' },
  { day: 2, label: 'سه‌شنبه' },
  { day: 3, label: 'چهارشنبه' },
  { day: 4, label: 'پنج‌شنبه' },
  { day: 5, label: 'جمعه' },
]

const ROW_HREF: Readonly<Record<CaptureDraftKind, (id: string) => string>> = {
  task: id => `${AppRoute.Tasks.href()}#task-${id}`,
  event: () => AppRoute.Calendar.href(),
  note: id => AppRoute.Note.href({ params: { noteId: id } }),
  habit: () => AppRoute.Habits.href(),
  reminder: () => AppRoute.Reminders.href(),
}

const countText = (count: number, digits: Digits): string =>
  localizeDigits(count, digits)

const createdSummary = (
  rows: ReadonlyArray<CaptureCreatedRow>,
  digits: Digits,
): string => {
  const counts = new Map<CaptureDraftKind, number>()

  for (const row of rows) {
    counts.set(row.type, (counts.get(row.type) ?? 0) + 1)
  }

  if (counts.size === 0) {
    return 'چیزی ساخته نشد.'
  }

  const parts = [...counts.entries()].map(
    ([kind, count]) => `${countText(count, digits)} ${TYPE_LABELS[kind]}`,
  )

  return `${parts.join('، ')} ساخته شد.`
}

const NOTICE_CLASS =
  'm-0 rounded-2xl border border-base-300 bg-base-200/60 px-4 py-3 text-[0.82rem] leading-6 text-base-content/70'

/** Static guidance: no live region, so re-rendering it is silent. */
const guidanceNotice = <M>(h: Html.H<M>, text: string) =>
  h.p.class(NOTICE_CLASS).children(text)

/** An outcome that follows a press: a polite live region announces it. */
const infoNotice = <M>(h: Html.H<M>, text: string) =>
  h.p.attr('role', 'status').class(NOTICE_CLASS).children(text)

const fieldLabel = <M>(h: Html.H<M>, text: string) =>
  h.span.class('text-[0.72rem] font-medium text-base-content/70').children(text)

const SEGMENTED_OPTION_CLASS =
  'segmented-option aria-checked:bg-base-100 aria-checked:font-semibold aria-checked:text-base-content aria-checked:shadow-panel'

const choiceField = (
  h: Html.H<CaptureMessage>,
  config: Readonly<{
    key: string
    label: string
    value: string
    options: ReadonlyArray<{
      readonly value: string
      readonly label: string
    }>
    onChange: (value: string) => CaptureMessage
  }>,
) =>
  Field(h, {
    key: config.key,
    view: field =>
      field.root(h.div.class('grid min-w-0 gap-1')).children(
        field.legend(fieldLabel(h, config.label)),
        RadioGroup(h, {
          props: { value: config.value, items: config.options },
          onEmit: {
            Picked: ({ value }) => config.onChange(value),
          },
          view: group =>
            field
              .group(
                group.root(h.div.class('segmented max-w-full overflow-x-auto')),
              )
              .children(
                config.options.map(option =>
                  group
                    .radio({
                      element: field.member(
                        h.button.class(SEGMENTED_OPTION_CLASS),
                      ),
                      value: option.value,
                    })
                    .children(option.label),
                ),
              ),
        }),
      ),
  })

const numberStepper = <M>(
  h: Html.H<M>,
  config: Readonly<{
    key: string
    label: string
    value: number
    min: number
    max: number
    digits: Digits
    onChange: (value: number) => M
  }>,
) =>
  NumberField(h, {
    key: config.key,
    props: {
      value: config.value,
      min: config.min,
      max: config.max,
      locale: config.digits === 'persian' ? 'fa-IR' : 'en-US',
      format: { useGrouping: false },
    },
    onEmit: {
      Updated: ({ value }) =>
        value === null ? undefined : config.onChange(value),
      Committed: () => undefined,
    },
    view: numberField =>
      numberField.root(h.div.class('grid min-w-0 gap-1')).children(
        fieldLabel(h, config.label),
        numberField
          .group(
            h.div
              .attr('aria-label', config.label)
              .class('flex items-center gap-2'),
          )
          .children(
            numberField
              .decrement({
                element: h.button
                  .attr('aria-label', 'کاهش')
                  .class('btn btn-outline btn-sm btn-square'),
              })
              .children('−'),
            numberField.input(
              h.input
                .attr('aria-label', config.label)
                .class('field-input w-12 text-center tabular-nums'),
            ),
            numberField
              .increment({
                element: h.button
                  .attr('aria-label', 'افزایش')
                  .class('btn btn-outline btn-sm btn-square'),
              })
              .children('+'),
          ),
      ),
  })

const weekdayToggles = (
  h: Html.H<CaptureMessage>,
  days: ReadonlyArray<number>,
  kind: 'habit' | 'reminder',
  index: number,
  keyScope: string,
) =>
  ToggleGroup(h, {
    key: `${keyScope}-weekdays-${kind}-${index}`,
    props: {
      value: days.map(day => String(day)),
      items: WEEKDAYS.map(weekday => ({ value: String(weekday.day) })),
      multiple: true,
    },
    onEmit: {
      Toggled: ({ value }) =>
        CaptureMessage.ToggledWeekdays({
          index,
          kind,
          days: value.map(day => Number(day)),
        }),
    },
    view: group =>
      group
        .root(
          h.div
            .attr('aria-label', 'روزهای هفته')
            .class('flex flex-wrap gap-1.5'),
        )
        .children(
          WEEKDAYS.map(weekday =>
            group
              .item({
                element: h.button
                  .attr('aria-label', weekday.label)
                  .class(
                    'min-h-9 rounded-full border border-base-300 bg-base-100 px-3 text-[0.76rem] text-base-content/70 transition-colors aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:font-semibold aria-pressed:text-primary',
                  ),
                value: String(weekday.day),
              })
              .children(weekday.label),
          ),
        ),
  })

const openPicker = (
  kind: CapturePickerKind,
  index: number,
  field: string,
  mode: PickerMode,
  value: string,
): CaptureMessage =>
  CaptureMessage.RequestedOpenPicker({
    kind,
    index,
    field,
    mode,
    value,
    title: pickerTitle(mode),
  })

const pickerField = (
  h: Html.H<CaptureMessage>,
  config: Readonly<{
    id: string
    label: string
    mode: PickerMode
    value: string
    disabled?: boolean
    placeholder?: string
    onOpen: CaptureMessage
  }>,
) =>
  pickerTrigger(h, {
    id: config.id,
    label: config.label,
    onClick: config.onOpen,
    value: pickerDisplayValue(config.mode, config.value) ?? '',
    placeholder: config.placeholder ?? 'انتخاب کنید',
    disabled: config.disabled === true,
  })

// ── Structural card fields ────────────────────────────────────────────────

const taskStructural = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  timeZone: string,
) => {
  if (!isTaskCaptureDraft(card.draft)) return undefined
  const draft = card.draft

  const maybeParts =
    draft.dueAt === undefined || draft.dueAt === null
      ? undefined
      : instantPartsOf(draft.dueAt, timeZone)

  const date = draft.dueDate ?? maybeParts?.date ?? ''
  const time = maybeParts?.time ?? ''

  return h.div.class('grid gap-2 sm:grid-cols-2').children(
    pickerField(h, {
      id: `task-due-date-${index}`,
      label: 'روز',
      mode: 'date',
      value: date,
      onOpen: openPicker('card', index, 'dueDate', 'date', date),
    }),
    pickerField(h, {
      id: `task-due-time-${index}`,
      label: 'ساعت (اختیاری)',
      mode: 'time',
      value: time,
      disabled: date === '',
      onOpen: openPicker('card-instant', index, 'dueAt', 'time', time),
    }),
  )
}

const eventStructural = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  timeZone: string,
) => {
  if (!isEventCaptureDraft(card.draft)) return undefined
  const timing = card.draft.timing

  const maybeStartParts =
    timing !== undefined && isTimedEventTiming(timing)
      ? instantPartsOf(timing.start, timeZone)
      : undefined

  const maybeEndParts =
    timing !== undefined && isTimedEventTiming(timing)
      ? instantPartsOf(timing.end, timeZone)
      : undefined

  const date =
    timing !== undefined && isAllDayEventTiming(timing)
      ? timing.date
      : timing !== undefined && isTimedEventTiming(timing)
        ? (maybeStartParts?.date ?? '')
        : ''

  const start = maybeStartParts?.time ?? ''
  const end = maybeEndParts?.time ?? ''

  return h.div.class('grid gap-2').children(
    pickerField(h, {
      id: `event-date-${index}`,
      label: 'روز',
      mode: 'date',
      value: date,
      onOpen: openPicker('card', index, 'timing.date', 'date', date),
    }),
    date === ''
      ? undefined
      : h.div.class('grid gap-2 sm:grid-cols-2').children(
          pickerField(h, {
            id: `event-start-${index}`,
            label: 'شروع (اختیاری)',
            mode: 'time',
            value: start,
            onOpen: openPicker(
              'card-instant',
              index,
              'timing.start',
              'time',
              start,
            ),
          }),
          pickerField(h, {
            id: `event-end-${index}`,
            label: 'پایان (اختیاری)',
            mode: 'time',
            value: end,
            disabled: start === '',
            onOpen: openPicker(
              'card-instant',
              index,
              'timing.end',
              'time',
              end,
            ),
          }),
        ),
    h.p
      .class('m-0 text-[0.7rem] leading-5 text-base-content/70')
      .children('بدون ساعت، رویداد تمام‌روز است.'),
  )
}

const habitStructural = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  digits: Digits,
  keyScope: string,
) => {
  if (!isHabitCaptureDraft(card.draft)) return undefined
  const draft = card.draft
  const frequency = draft.frequency
  const kind = frequency?._tag ?? 'daily'

  return h.div.class('grid gap-2').children(
    choiceField(h, {
      key: `${keyScope}-habit-frequency-${index}`,
      label: 'تکرار',
      value: kind,
      options: [
        { value: 'daily', label: 'هر روز' },
        { value: 'weekdays', label: 'روزهای انتخابی' },
        { value: 'weekly', label: 'چند بار در هفته' },
      ],
      onChange: value =>
        CaptureMessage.SelectedHabitFrequency({
          index,
          kind: value === 'weekdays' || value === 'weekly' ? value : 'daily',
        }),
    }),
    frequency !== undefined && isWeekdaysHabitFrequency(frequency)
      ? weekdayToggles(h, frequency.days, 'habit', index, keyScope)
      : undefined,
    frequency !== undefined && isWeeklyHabitFrequency(frequency)
      ? numberStepper(h, {
          key: `${keyScope}-habit-times-${index}`,
          label: 'بار در هفته',
          value: frequency.times,
          min: 1,
          max: 7,
          digits,
          onChange: value =>
            CaptureMessage.ChangedNumberField({
              index,
              field: 'times',
              value,
            }),
        })
      : undefined,
    pickerField(h, {
      id: `habit-reminder-time-${index}`,
      label: 'ساعت یادآوری (اختیاری)',
      mode: 'time',
      value: draft.reminderTime ?? '',
      onOpen: openPicker(
        'card',
        index,
        'reminderTime',
        'time',
        draft.reminderTime ?? '',
      ),
    }),
  )
}

const reminderStructural = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  digits: Digits,
  timeZone: string,
  keyScope: string,
) => {
  if (!isReminderCaptureDraft(card.draft)) return undefined
  const draft = card.draft
  const repeat = draft.repeat
  const kind = repeat?._tag ?? 'daily'

  let timed: { readonly time: string } | undefined

  if (
    repeat !== undefined &&
    (isDailyReminderRepeat(repeat) || isWeeklyReminderRepeat(repeat))
  ) {
    timed = repeat
  }

  const time = timed?.time ?? ''

  const maybeFireParts =
    draft.fireAt === undefined || draft.fireAt === null
      ? undefined
      : instantPartsOf(draft.fireAt, timeZone)

  return h.div.class('grid gap-2').children(
    choiceField(h, {
      key: `${keyScope}-reminder-repeat-${index}`,
      label: 'تکرار',
      value: kind,
      options: [
        { value: 'once', label: 'یک‌بار' },
        { value: 'daily', label: 'هر روز' },
        { value: 'weekly', label: 'روزهای انتخابی' },
        { value: 'interval', label: 'هر چند ساعت' },
      ],
      onChange: value =>
        CaptureMessage.SelectedReminderRepeat({
          index,
          kind:
            value === 'once' || value === 'weekly' || value === 'interval'
              ? value
              : 'daily',
        }),
    }),
    timed !== undefined
      ? pickerField(h, {
          id: `reminder-repeat-time-${index}`,
          label: 'ساعت',
          mode: 'time',
          value: time,
          onOpen: openPicker('card', index, 'repeat.time', 'time', time),
        })
      : undefined,
    repeat !== undefined && isWeeklyReminderRepeat(repeat)
      ? weekdayToggles(h, repeat.days, 'reminder', index, keyScope)
      : undefined,
    repeat !== undefined && isIntervalReminderRepeat(repeat)
      ? numberStepper(h, {
          key: `${keyScope}-reminder-hours-${index}`,
          label: 'هر چند ساعت',
          value: repeat.hours,
          min: 1,
          max: 24,
          digits,
          onChange: value =>
            CaptureMessage.ChangedNumberField({
              index,
              field: 'hours',
              value,
            }),
        })
      : undefined,
    kind === 'once'
      ? h.div.class('grid gap-2 sm:grid-cols-2').children(
          pickerField(h, {
            id: `reminder-fire-date-${index}`,
            label: 'روز',
            mode: 'date',
            value: maybeFireParts?.date ?? '',
            onOpen: openPicker(
              'card-instant-date',
              index,
              'fireAt',
              'date',
              maybeFireParts?.date ?? '',
            ),
          }),
          pickerField(h, {
            id: `reminder-fire-time-${index}`,
            label: 'ساعت',
            mode: 'time',
            value: maybeFireParts?.time ?? '',
            disabled: maybeFireParts === undefined,
            onOpen: openPicker(
              'card-instant',
              index,
              'fireAt',
              'time',
              maybeFireParts?.time ?? '',
            ),
          }),
        )
      : undefined,
  )
}

const structuralView = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  digits: Digits,
  timeZone: string,
) =>
  Match.value(card.draft).pipe(
    Match.when(isTaskCaptureDraft, () =>
      taskStructural(h, card, index, timeZone),
    ),
    Match.when(isEventCaptureDraft, () =>
      eventStructural(h, card, index, timeZone),
    ),
    Match.when(isHabitCaptureDraft, () =>
      habitStructural(h, card, index, digits, 'card'),
    ),
    Match.when(isReminderCaptureDraft, () =>
      reminderStructural(h, card, index, digits, timeZone, 'card'),
    ),
    Match.orElse(() => undefined),
  )

const instantAnswerPicker = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  field: string,
  question: string,
  timeZone: string,
) => {
  const current = draftInstantOf(card, field)

  const parts =
    current === undefined ? undefined : instantPartsOf(current, timeZone)

  const value = parts === undefined ? '' : `${parts.date}T${parts.time}`

  return pickerField(h, {
    id: `needs-datetime-${index}-${field}`,
    label: question,
    mode: 'datetime',
    value,
    onOpen: openPicker('need-datetime', index, field, 'datetime', value),
  })
}

const INSTANT_FIELDS: ReadonlyArray<string> = [
  'dueAt',
  'fireAt',
  'timing.start',
  'timing.end',
  'start',
  'end',
]

const isInstantField = (field: string): boolean =>
  INSTANT_FIELDS.includes(field)

/** The draft's current value for one of the instant fields, if any. */
const draftInstantOf = (
  card: CaptureCard,
  field: string,
): string | undefined => {
  const draft = card.draft

  if (isTaskCaptureDraft(draft) && field === 'dueAt') {
    return draft.dueAt ?? undefined
  }

  if (isReminderCaptureDraft(draft) && field === 'fireAt') {
    return draft.fireAt ?? undefined
  }

  if (
    isEventCaptureDraft(draft) &&
    draft.timing !== undefined &&
    isTimedEventTiming(draft.timing)
  ) {
    if (field === 'timing.start' || field === 'start') {
      return draft.timing.start
    }

    if (field === 'timing.end' || field === 'end') {
      return draft.timing.end
    }
  }

  return undefined
}

/** The day a clock-time answer belongs to, from the draft's own date. */
const answerDateOf = (
  card: CaptureCard,
  field: string,
  timeZone: string,
): string | undefined => {
  const draft = card.draft
  const instant = draftInstantOf(card, field)

  if (instant !== undefined) {
    const date = instantPartsOf(instant, timeZone)?.date

    if (date !== undefined) return date
  }

  if (isTaskCaptureDraft(draft) && field === 'dueAt') {
    return draft.dueDate ?? undefined
  }

  if (isEventCaptureDraft(draft)) {
    const timing = draft.timing

    if (timing !== undefined && isAllDayEventTiming(timing)) return timing.date
  }

  return undefined
}

/** The local clock time of the draft's current instant, for a time picker. */
const answerClockOf = (
  card: CaptureCard,
  field: string,
  timeZone: string,
): string => {
  const instant = draftInstantOf(card, field)

  return instant === undefined
    ? ''
    : (instantPartsOf(instant, timeZone)?.time ?? '')
}

const needsInputView = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  digits: Digits,
  timeZone: string,
) => {
  if (card.draft.missing.length === 0) return undefined

  return h.div
    .class('grid gap-2 rounded-xl border border-warning/30 bg-warning/8 p-3')
    .children(
      h.p
        .class('m-0 text-[0.72rem] font-semibold text-warning-content')
        .children('برای ساخت، این‌ها را کامل کن:'),
      card.draft.missing.map(entry => {
        const question = h.p
          .class('m-0 text-[0.76rem] leading-6 text-base-content/70')
          .children(entry.question)

        if (entry.shape === 'frequency' && isHabitCaptureDraft(card.draft)) {
          return h.div
            .key(`missing-${entry.field}`)
            .class('grid gap-1')
            .children(
              question,
              habitStructural(h, card, index, digits, 'missing'),
            )
        }

        if (entry.shape === 'repeat' && isReminderCaptureDraft(card.draft)) {
          return h.div
            .key(`missing-${entry.field}`)
            .class('grid gap-1')
            .children(
              question,
              reminderStructural(h, card, index, digits, timeZone, 'missing'),
            )
        }

        if (entry.shape === 'instant') {
          return h.div
            .key(`missing-${entry.field}`)
            .class('grid gap-1')
            .children(
              question,
              instantAnswerPicker(
                h,
                card,
                index,
                entry.field,
                entry.question,
                timeZone,
              ),
            )
        }

        if (entry.shape === 'clockTime') {
          const date = isInstantField(entry.field)
            ? answerDateOf(card, entry.field, timeZone)
            : ''

          // A clock time only answers an instant field when the draft already
          // knows the day; otherwise the picker has to collect both.
          if (isInstantField(entry.field) && date === undefined) {
            return h.div
              .key(`missing-${entry.field}`)
              .class('grid gap-1')
              .children(
                question,
                instantAnswerPicker(
                  h,
                  card,
                  index,
                  entry.field,
                  entry.question,
                  timeZone,
                ),
              )
          }

          return h.div
            .key(`missing-${entry.field}`)
            .class('grid gap-1')
            .children(
              question,
              pickerField(h, {
                id: `needs-time-${index}-${entry.field}`,
                label: entry.question,
                mode: 'time',
                value: answerClockOf(card, entry.field, timeZone),
                onOpen: openPicker(
                  'need-time',
                  index,
                  entry.field,
                  'time',
                  answerClockOf(card, entry.field, timeZone),
                ),
              }),
            )
        }

        return h.div
          .key(`missing-${entry.field}`)
          .class('grid gap-1')
          .children(
            question,
            pickerField(h, {
              id: `needs-date-${index}-${entry.field}`,
              label: entry.question,
              mode: 'date',
              value: '',
              onOpen: openPicker('need-date', index, entry.field, 'date', ''),
            }),
          )
      }),
    )
}

const cardTitleField = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
) =>
  textField(h, {
    key: `capture-card-title-${index}`,
    id: `capture-card-title-${index}`,
    label: 'عنوان پیش‌نویس',
    value: card.title,
    onUpdate: value => CaptureMessage.UpdatedCardTitle({ index, value }),
    class: 'min-w-0 flex-1',
  })

const cardView = (
  h: Html.H<CaptureMessage>,
  card: CaptureCard,
  index: number,
  digits: Digits,
  timeZone: string,
) =>
  card.isDiscarded
    ? h.article
        .key(card.cardId)
        .class(
          'flex items-center justify-between gap-2 rounded-2xl border border-dashed border-base-300 px-4 py-3 text-[0.78rem] text-base-content/70',
        )
        .children(
          h.span.children(`${TYPE_LABELS[card.draft._tag]} کنار گذاشته شد`),
          actionButton(h, {
            variant: 'ghost',
            size: 'xs',
            onClick: CaptureMessage.ClickedNewCapture(),
          }).children('شروع دوباره'),
        )
    : h.article
        .key(card.cardId)
        .class('panel grid gap-3 p-4')
        .children(
          h.header
            .class('flex flex-wrap items-start justify-between gap-2')
            .children(
              h.div
                .class('flex min-w-0 flex-1 flex-col gap-1')
                .children(
                  h.div
                    .class('flex min-w-0 items-center gap-2')
                    .children(
                      h.span
                        .class(
                          'badge badge-outline badge-sm shrink-0 text-[0.68rem]',
                        )
                        .children(TYPE_LABELS[card.draft._tag]),
                      cardTitleField(h, card, index),
                    ),
                  h.p
                    .class('m-0 text-[0.72rem] leading-5 text-base-content/70')
                    .children(`«${card.draft.sourceQuote}»`),
                ),
              actionButton(h, {
                variant: 'ghost',
                size: 'xs',
                onClick: CaptureMessage.ClickedDiscardCard({ index }),
              }).children('کنار گذاشتن'),
            ),
          isNoteCaptureDraft(card.draft)
            ? h.p
                .class(
                  'm-0 overflow-hidden whitespace-pre-wrap rounded-xl bg-base-200/50 p-3 text-[0.8rem] leading-6 break-words text-base-content/70',
                )
                .children(card.draft.body ?? '')
            : structuralView(h, card, index, digits, timeZone),
          needsInputView(h, card, index, digits, timeZone),
        )

// ── Composer, review, result and history ──────────────────────────────────

const composerField = (
  h: Html.H<CaptureMessage>,
  model: CaptureModel,
  isBusy: boolean,
) =>
  Field(h, {
    key: 'capture-text',
    props: {
      id: 'capture-text',
      disabled: isBusy,
      invalid: false,
      described: false,
      filled: model.text !== '',
    },
    view: field =>
      field.root(h.div.class('grid min-w-0 gap-3')).children(
        field
          .label(h.label)
          .class('text-base font-bold text-base-content')
          .children('چه چیزی در ذهن دارید؟'),
        field
          .control(h.textarea)
          .class(
            'field-input min-h-44 w-full resize-y rounded-xl p-4 text-base leading-8 sm:min-h-60',
          )
          .value(model.text)
          .attr('rows', '5')
          .attr('dir', 'rtl')
          .attr(
            'placeholder',
            'فردا ساعت ۵ دکتر، یادم باشه قرص رو بگیرم، پنجشنبه مهمونی ساراست…',
          )
          .on('input', ({ value }) => CaptureMessage.UpdatedText({ value }))
          // A textarea keeps Enter for its newline; the shortcut submits.
          .on(
            'keydown',
            ({ key, ctrl, meta, composing }) =>
              key === 'Enter' && (ctrl || meta) && !composing
                ? CaptureMessage.SubmittedDissect()
                : undefined,
            { preventDefault: true },
          ),
      ),
  })

const composerView = (
  h: Html.H<CaptureMessage>,
  model: CaptureModel,
  digits: Digits,
  isOnline: boolean,
) => {
  const isBusy = model.phase === 'dissecting' || model.phase === 'committing'

  return h.form
    .class('panel grid gap-4 p-4 sm:p-6')
    .on('submit', CaptureMessage.SubmittedDissect())
    .children(
      composerField(h, model, isBusy),
      h.div.class('flex flex-wrap items-center justify-between gap-2').children(
        h.span
          .class('text-xs text-base-content/75')
          .children(
            `${countText(model.text.length, digits)} از ${countText(4000, digits)} کاراکتر`,
          ),
        h.div.class('flex flex-wrap items-center gap-2').children(
          h.kbd
            .attr('dir', 'ltr')
            .class('hidden text-xs text-base-content/65 pointer-fine:sm:inline')
            .children('Ctrl / ⌘ + Enter'),
          actionButton(h, {
            type: 'submit',
            loading: model.phase === 'dissecting',
            disabled: !isOnline || isBusy || model.text.trim() === '',
          }).children(sparklesIcon(h, 'size-4'), 'دریافت پیشنهادها'),
          Option.match(model.maybeError, {
            onNone: () => undefined,
            onSome: () =>
              actionButton(h, {
                variant: 'ghost',
                size: 'sm',
                disabled: isBusy,
                onClick: CaptureMessage.ClickedRetryDissect(),
              }).children('تلاش دوباره'),
          }),
          actionButton(h, {
            variant: 'ghost',
            size: 'sm',
            disabled: isBusy,
            onClick: CaptureMessage.ClickedNewCapture(),
          }).children('پاک کردن'),
        ),
      ),
      isOnline ? undefined : guidanceNotice(h, OFFLINE_MESSAGE),
      InlineAlert(h, Option.getOrUndefined(model.maybeError)),
    )
}

const reviewView = (
  h: Html.H<CaptureMessage>,
  model: CaptureModel,
  digits: Digits,
  timeZone: string,
) => {
  const cards = visibleCards(model)
  const blocked = cards.filter(card => card.draft.missing.length > 0)
  const isCommitting = model.phase === 'committing'
  const canCommit = cards.length > 0 && blocked.length === 0 && !isCommitting

  return h.section.class('grid gap-3').children(
    h.header.class('flex flex-wrap items-end justify-between gap-2').children(
      h.div
        .class('grid gap-0.5')
        .children(
          h.h2
            .class('m-0 text-lg font-bold tracking-tight')
            .children('پیشنهادها'),
          h.p
            .class('m-0 text-[0.76rem] leading-6 text-base-content/70')
            .children(
              `${countText(cards.length, digits)} کارت؛ هر کدام را که نمی‌خواهید کنار بگذارید.`,
            ),
        ),
      actionButton(h, {
        size: 'sm',
        loading: isCommitting,
        disabled: !canCommit,
        onClick: CaptureMessage.SubmittedCommit(),
      }).children(isCommitting ? 'در حال ساخت…' : 'ساخت همه'),
    ),
    blocked.length > 0
      ? infoNotice(
          h,
          `برای ثبت، اول به این پرسش پاسخ دهید. ${blocked[0]?.draft.missing[0]?.question ?? ''}`,
        )
      : undefined,
    InlineAlert(h, Option.getOrUndefined(model.maybeError)),
    ...cards.map(card => {
      const index = model.cards.findIndex(
        candidate => candidate.cardId === card.cardId,
      )

      return cardView(h, card, index, digits, timeZone)
    }),
  )
}

const resultView = (
  h: Html.H<CaptureMessage>,
  model: CaptureModel,
  digits: Digits,
) =>
  Option.match(model.maybeResult, {
    onNone: () => undefined,
    onSome: result =>
      h.section.class('panel grid gap-3 p-4').children(
        h.h2
          .class('m-0 text-lg font-bold tracking-tight')
          .children(createdSummary(result.created, digits)),
        result.failure === null
          ? undefined
          : guidanceNotice(
              h,
              'بخشی از کارت‌ها ساخته نشد. با تلاش دوباره، بقیه بدون تکرار ساخته می‌شوند.',
            ),
        h.div
          .class('flex flex-wrap gap-2')
          .children(
            result.created.map(row =>
              h.a
                .key(row.id)
                .attr('href', ROW_HREF[row.type](row.id))
                .class(
                  'badge badge-outline badge-lg min-w-0 max-w-full truncate text-[0.72rem] no-underline',
                )
                .children(row.title),
            ),
          ),
        h.div.class('flex flex-wrap gap-2').children(
          result.failure === null
            ? undefined
            : actionButton(h, {
                size: 'sm',
                onClick: CaptureMessage.ClickedRetryCommit(),
              }).children('تلاش دوباره'),
          actionButton(h, {
            variant: 'ghost',
            size: 'sm',
            onClick: CaptureMessage.ClickedNewCapture(),
          }).children('متن تازه'),
        ),
      ),
  })

const historyRow = (
  h: Html.H<CaptureMessage>,
  capture: Capture,
  expandedId: Option.Option<string>,
) => {
  const isExpanded = Option.contains(expandedId, capture.id)

  return Collapsible(h, {
    key: `history-${capture.id}`,
    props: { open: isExpanded },
    onEmit: {
      Toggled: () =>
        CaptureMessage.ClickedToggleHistory({ captureId: capture.id }),
      Settled: () => undefined,
    },
    view: collapsible =>
      collapsible
        .root(
          h.li
            .key(capture.id)
            .class(
              'grid min-w-0 gap-2 border-b border-base-200 py-3 last:border-0',
            ),
        )
        .children(
          h.div.class('flex min-w-0 items-center gap-2').children(
            collapsible
              .trigger(
                h.button.class(
                  'flex min-w-0 flex-1 items-center justify-between gap-2 overflow-hidden text-start',
                ),
              )
              .children(
                h.span
                  .class(
                    'line-clamp-2 min-w-0 flex-1 text-[0.82rem] leading-6 break-words',
                  )
                  .children(capture.text),
                h.span
                  .class('badge badge-ghost badge-sm shrink-0 text-[0.66rem]')
                  .children(STATUS_LABELS[capture.status]),
              ),
            capture.status === 'failed'
              ? h.div.class('flex shrink-0 items-center gap-1').children(
                  actionButton(h, {
                    variant: 'ghost',
                    size: 'xs',
                    square: true,
                    ariaLabel: 'تلاش دوباره',
                    title: 'تلاش دوباره',
                    onClick: CaptureMessage.ClickedRetryHistory({
                      captureId: capture.id,
                    }),
                  }).children(retryIcon(h, 'size-4')),
                  actionButton(h, {
                    variant: 'ghost',
                    size: 'xs',
                    square: true,
                    ariaLabel: 'حذف',
                    title: 'حذف',
                    onClick: CaptureMessage.ClickedDeleteHistory({
                      captureId: capture.id,
                    }),
                  }).children(trashIcon(h, 'size-4')),
                )
              : undefined,
          ),
          collapsible
            .panel(h.div.class('grid gap-2'))
            ?.children(
              capture.status === 'failed' && capture.error !== null
                ? InlineAlert(h, capture.error ?? undefined)
                : undefined,
              h.p
                .class(
                  'm-0 overflow-hidden whitespace-pre-wrap rounded-xl bg-base-200/50 p-3 text-[0.8rem] leading-6 break-words text-base-content/70',
                )
                .children(capture.text),
              capture.createdIds.length === 0
                ? undefined
                : h.div
                    .class('flex min-w-0 flex-wrap gap-1.5')
                    .children(
                      capture.createdIds.map(row =>
                        h.a
                          .key(row.id)
                          .attr('href', ROW_HREF[row.type](row.id))
                          .class(
                            'badge badge-outline badge-sm min-w-0 max-w-full truncate text-[0.68rem] no-underline',
                          )
                          .children(row.title),
                      ),
                    ),
            ),
        ),
  })
}

export class RefreshCaptureHistory extends Command.Service<RefreshCaptureHistory>()(
  'capture/RefreshCaptureHistory',
  { invalidates: () => [CaptureHistoryQuery] },
) {
  static readonly layer = this.toLayer(() => Effect.void)
}

const historyView = (
  h: Html.H<CaptureMessage>,
  model: CaptureModel,
  history: AsyncResult.AsyncResult<ReadonlyArray<Capture>, string>,
) =>
  h.section
    .class('grid min-w-0 gap-3 rounded-2xl bg-primary/5 p-4 sm:p-5')
    .children(
      h.h2
        .class('m-0 text-lg font-bold tracking-tight')
        .children('ثبت‌های اخیر'),
      AsyncResult.match(history, {
        onInitial: () =>
          h.p
            .class(
              'm-0 flex items-center gap-2 text-[0.78rem] text-base-content/70',
            )
            .attr('role', 'status')
            .children(
              h.span.attr('aria-hidden', 'true').class('spinner spinner-sm'),
              'در حال بارگذاری…',
            ),
        onFailure: () =>
          h.div
            .class('flex flex-wrap items-center justify-between gap-2')
            .children(
              InlineAlert(h, 'خواندن ثبت‌های اخیر ممکن نشد.'),
              actionButton(h, {
                size: 'sm',
                variant: 'outline',
                onClick: CaptureMessage.RequestedHistoryRefresh(),
              }).children('تلاش دوباره'),
            ),
        onSuccess: ({ value }) =>
          value.length === 0
            ? EmptyState(h, 'هنوز متنی ثبت نکرده‌اید.')
            : h.ul
                .class('m-0 min-w-0 list-none p-0')
                .children(
                  value.map(capture =>
                    historyRow(h, capture, model.expandedHistoryId),
                  ),
                ),
      }),
      InlineAlert(h, Option.getOrUndefined(model.maybeHistoryError)),
    )

const pickerDialog = (
  h: Html.H<CaptureMessage>,
  model: CaptureModel,
  today: string,
) =>
  Option.match(model.maybePicker, {
    onNone: () => undefined,
    onSome: picker =>
      JalaliPicker(h, {
        key: `capture-picker-${picker.kind}-${picker.index}-${picker.field}`,
        props: {
          open: true,
          mode: picker.mode,
          value: picker.value,
          today,
          title: picker.title,
        },
        onEmit: {
          PickedValue: ({ value }) =>
            CaptureMessage.PickedPickerValue({ value }),
          ClearedValue: () => CaptureMessage.PickedPickerValue({ value: '' }),
          RequestedClose: () => CaptureMessage.RequestedClosePicker(),
        },
      }),
  })

const deleteConfirm = (h: Html.H<CaptureMessage>, model: CaptureModel) =>
  ConfirmDialog(h, {
    key: 'capture-delete-confirm',
    props: {
      open: Option.isSome(model.maybeDeleteTarget),
      title: 'حذف متن',
      body: 'این متن و پیشنهادهایش حذف می‌شوند.',
      confirmLabel: 'حذف',
      cancelLabel: 'انصراف',
      danger: true,
    },
    onEmit: {
      Confirmed: () => CaptureMessage.ConfirmedDeleteHistory(),
      Cancelled: () => CaptureMessage.RequestedCloseDelete(),
    },
  })

const retryIcon = <M>(h: Html.H<M>, className: string) =>
  h.svg
    .class(className)
    .attr('aria-hidden', 'true')
    .attr('xmlns', 'http://www.w3.org/2000/svg')
    .attr('viewBox', '0 0 24 24')
    .attr('fill', 'none')
    .attr('stroke', 'currentColor')
    .attr('stroke-width', '1.75')
    .attr('stroke-linecap', 'round')
    .attr('stroke-linejoin', 'round')
    .children(
      h.path.attr('d', 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'),
      h.path.attr('d', 'M3 3v5h5'),
    )

const trashIcon = <M>(h: Html.H<M>, className: string) =>
  h.svg
    .class(className)
    .attr('aria-hidden', 'true')
    .attr('xmlns', 'http://www.w3.org/2000/svg')
    .attr('viewBox', '0 0 24 24')
    .attr('fill', 'none')
    .attr('stroke', 'currentColor')
    .attr('stroke-width', '1.75')
    .attr('stroke-linecap', 'round')
    .attr('stroke-linejoin', 'round')
    .children(
      h.path.attr('d', 'M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15M10 11v6M14 11v6'),
    )

const captureView = (
  h: Html.H<CaptureMessage>,
  model: CaptureModel,
  digits: Digits,
  isOnline: boolean,
  history: AsyncResult.AsyncResult<ReadonlyArray<Capture>, string>,
  timeZone: string,
  today: string,
) =>
  h.section
    .class('page-wrap grid w-full max-w-6xl min-w-0 grid-cols-1 gap-5')
    .children(
      PageHeader(h, {
        title: 'ثبت چند مورد از متن',
        subtitle:
          'هوش مصنوعی متن را بررسی می‌کند. پیش از ثبت، پیشنهادها را مرور کنید.',
      }),
      h.div
        .class(
          'grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]',
        )
        .children(
          h.div
            .class('grid min-w-0 gap-4')
            .children(
              composerView(h, model, digits, isOnline),
              model.phase === 'dissecting'
                ? infoNotice(h, 'در حال خواندن متن و ساختن پیشنهادها…')
                : undefined,
              model.phase === 'review' || model.phase === 'committing'
                ? reviewView(h, model, digits, timeZone)
                : undefined,
              model.phase === 'result'
                ? resultView(h, model, digits)
                : undefined,
            ),
          !isOnline && AsyncResult.isFailure(history)
            ? h.section.class('grid gap-2 p-4').children(
                h.h2.class('m-0 text-lg font-bold').children('ثبت‌های اخیر'),
                h.p
                  .class('m-0 text-sm text-base-content/75')
                  .children('پس از اتصال به اینترنت، تاریخچه را تازه کنید.'),
                actionButton(h, {
                  variant: 'outline',
                  class: 'w-fit',
                  onClick: CaptureMessage.RequestedHistoryRefresh(),
                }).children('تازه‌سازی'),
              )
            : historyView(h, model, history),
        ),
      pickerDialog(h, model, today),
      deleteConfirm(h, model),
    )

// ── Component ─────────────────────────────────────────────────────────────

const CapturePageDef = Html.component({
  name: 'CapturePage',
  props: CapturePageProps,
  model: CaptureModel,
  message: CaptureMessage,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
    history: { query: CaptureHistoryQuery, args: () => ({ limit: 20 }) },
  },
})

export const CapturePageNoDeps = CapturePageDef.make({
  init: $ => ({
    text: loadCaptureText($.props.userId),
    phase: 'idle',
    cards: [],
    maybeCaptureId: Option.none(),
    maybeResult: Option.none(),
    maybeError: Option.none(),
    maybePicker: Option.none(),
    maybeHistoryError: Option.none(),
    maybeDeleteTarget: Option.none(),
    expandedHistoryId: Option.none(),
  }),

  update: {
    UpdatedText: ($, { value }) =>
      $.set({
        ...$.model,
        text: value,
        maybeError: Option.none(),
      }),

    // The keyed subscription below waits for a pause in typing; clearing the
    // composer and committing still write `''` immediately.
    CachedDraft: ($, { text }) =>
      $.run(CacheCaptureText.make({ userId: $.props.userId, text })),

    SubmittedDissect: $ => {
      if ($.model.phase === 'dissecting' || $.model.phase === 'committing') {
        return $.model
      }

      if (!isOnlineOf($.queries.mirror)) {
        return $.set(withError($.model, OFFLINE_MESSAGE))
      }

      if ($.model.text.trim() === '') {
        return $.set(withError($.model, 'ابتدا متن را وارد کنید.'))
      }

      return $.set({
        ...$.model,
        phase: 'dissecting',
        maybeError: Option.none(),
        maybeResult: Option.none(),
      }).run(DissectCapture.make({ text: $.model.text }))
    },

    ClickedRetryDissect: $ => {
      if ($.model.phase === 'dissecting' || $.model.phase === 'committing') {
        return $.model
      }

      if (!isOnlineOf($.queries.mirror)) {
        return $.set(withError($.model, OFFLINE_MESSAGE))
      }

      if ($.model.text.trim() === '') {
        return $.set(withError($.model, 'ابتدا متن را وارد کنید.'))
      }

      return $.set({
        ...$.model,
        phase: 'dissecting',
        maybeError: Option.none(),
        maybeResult: Option.none(),
      }).run(DissectCapture.make({ text: $.model.text }))
    },

    CompletedDissect: ($, { capture }) => {
      if (capture.status === 'failed') {
        return $.set({
          ...$.model,
          phase: 'idle',
          maybeError: Option.some(capture.error ?? MODEL_FAILURE_FALLBACK),
        })
      }

      const cards: ReadonlyArray<CaptureCard> = capture.drafts.map(draft => ({
        cardId: uuidV7(),
        draft,
        title: draft.title ?? '',
        isDiscarded: false,
      }))

      return $.set({
        ...$.model,
        phase: 'review',
        cards,
        maybeCaptureId: Option.some(capture.id),
        maybeError: Option.none(),
      })
    },

    FailedDissect: ($, { message, maybeRetryAfter }) =>
      $.set({
        ...$.model,
        phase: 'idle',
        maybeError: Option.some(
          Option.match(maybeRetryAfter, {
            onNone: () => message,
            onSome: seconds =>
              `${message} تلاش دوباره پس از ${localizeDigits(seconds, digitsOf($.props))} ثانیه.`,
          }),
        ),
      }),

    SubmittedCommit: $ => {
      const cards = visibleCards($.model)

      if ($.model.phase === 'committing') {
        return $.model
      }

      if (cards.length === 0) {
        return $.set(withError($.model, 'کارتی برای ساخت نیست.'))
      }

      if (cards.some(card => card.draft.missing.length > 0)) {
        return $.set(
          withError($.model, 'پیش از ثبت، به پرسش‌های باقی‌مانده پاسخ دهید.'),
        )
      }

      const maybeCaptureId = $.model.maybeCaptureId

      if (Option.isNone(maybeCaptureId)) {
        return $.set(withError($.model, 'متن پیدا نشد. دوباره پیشنهاد بگیرید.'))
      }

      return $.set({
        ...$.model,
        phase: 'committing',
        maybeError: Option.none(),
      }).run(
        CommitCapture.make({
          captureId: maybeCaptureId.value,
          drafts: cards.map(cardToDraft),
        }),
      )
    },

    ClickedRetryCommit: $ => {
      const cards = visibleCards($.model)

      if ($.model.phase === 'committing') {
        return $.model
      }

      if (cards.length === 0) {
        return $.set(withError($.model, 'کارتی برای ساخت نیست.'))
      }

      if (cards.some(card => card.draft.missing.length > 0)) {
        return $.set(
          withError($.model, 'پیش از ثبت، به پرسش‌های باقی‌مانده پاسخ دهید.'),
        )
      }

      const maybeCaptureId = $.model.maybeCaptureId

      if (Option.isNone(maybeCaptureId)) {
        return $.set(withError($.model, 'متن پیدا نشد. دوباره پیشنهاد بگیرید.'))
      }

      return $.set({
        ...$.model,
        phase: 'committing',
        maybeError: Option.none(),
      }).run(
        CommitCapture.make({
          captureId: maybeCaptureId.value,
          drafts: cards.map(cardToDraft),
        }),
      )
    },

    CompletedCommit: ($, { result }) => {
      const recorded: CaptureModel = {
        ...$.model,
        phase: 'result',
        maybeResult: Option.some(result),
        maybeError:
          result.failure === null
            ? Option.none()
            : Option.some(PARTIAL_COMMIT_MESSAGE),
      }

      if (result.failure !== null) {
        return $.set(recorded)
      }

      const next: CaptureModel = {
        ...recorded,
        text: '',
        maybeCaptureId: Option.none(),
      }

      return $.set(next).run(
        CacheCaptureText.make({ userId: $.props.userId, text: '' }),
      )
    },

    FailedCommit: ($, { message }) =>
      $.set({
        ...$.model,
        phase: 'review',
        maybeError: Option.some(message),
      }),

    ClickedDiscardCard: ($, { index }) =>
      $.set(
        updateCard($.model, index, card => ({
          ...card,
          isDiscarded: true,
        })),
      ),

    UpdatedCardTitle: ($, { index, value }) =>
      $.set(updateCard($.model, index, card => ({ ...card, title: value }))),

    AnsweredNeedsInput: ($, { index, field, value }) =>
      $.set(
        updateCard($.model, index, card => ({
          ...card,
          draft: answerNeedsInput(card.draft, field, value, $.props.timeZone),
        })),
      ),

    SelectedHabitFrequency: ($, { index, kind }) =>
      $.set(
        updateCard($.model, index, card => ({
          ...card,
          draft: setHabitFrequency(card.draft, kind),
        })),
      ),

    SelectedReminderRepeat: ($, { index, kind }) =>
      $.set(
        updateCard($.model, index, card => ({
          ...card,
          draft: setReminderRepeat(card.draft, kind),
        })),
      ),

    ToggledWeekdays: ($, { index, kind, days }) =>
      $.set(
        updateCard($.model, index, card => {
          // A weekdays frequency keeps at least one day: pressing the last
          // pressed chip changes nothing.
          if (days.length === 0) return card

          const draft = card.draft
          const ordered = [...days].sort((left, right) => left - right)

          if (kind === 'habit' && isHabitCaptureDraft(draft)) {
            const current = draft.frequency

            if (current === undefined || !isWeekdaysHabitFrequency(current)) {
              return card
            }

            return {
              ...card,
              draft: Struct.assign(draft, {
                frequency: weekdaysHabitFrequency(ordered),
              }),
            }
          }

          if (kind === 'reminder' && isReminderCaptureDraft(draft)) {
            const current = draft.repeat

            if (current === undefined || !isWeeklyReminderRepeat(current)) {
              return card
            }

            return {
              ...card,
              draft: Struct.assign(draft, {
                repeat: weeklyReminderRepeat(ordered, current.time),
              }),
            }
          }

          return card
        }),
      ),

    ChangedNumberField: ($, { index, field, value }) =>
      $.set(
        updateCard($.model, index, card => ({
          ...card,
          draft: updateNumberField(card.draft, field, value),
        })),
      ),

    ClickedNewCapture: $ => {
      const next = freshComposer($.model, '')

      return $.set(next).run(
        CacheCaptureText.make({ userId: $.props.userId, text: '' }),
      )
    },

    ClickedToggleHistory: ($, { captureId }) =>
      $.set({
        ...$.model,
        expandedHistoryId: Option.contains($.model.expandedHistoryId, captureId)
          ? Option.none()
          : Option.some(captureId),
      }),

    RequestedHistoryRefresh: $ => $.run(RefreshCaptureHistory.make()),
    ClickedRetryHistory: ($, { captureId }) => {
      const capture = historyOf($.queries.history).find(
        row => row.id === captureId,
      )

      if (capture === undefined) return $.model

      const seeded: CaptureModel = {
        ...freshComposer($.model, capture.text),
        expandedHistoryId: Option.none(),
      }

      const cache = CacheCaptureText.make({
        userId: $.props.userId,
        text: capture.text,
      })

      if (!isOnlineOf($.queries.mirror)) {
        return $.set(withError(seeded, OFFLINE_MESSAGE)).run(cache)
      }

      return $.set({ ...seeded, phase: 'dissecting' }).run(
        cache,
        DissectCapture.make({ text: capture.text }),
      )
    },

    ClickedDeleteHistory: ($, { captureId }) =>
      $.evolve({ maybeDeleteTarget: Option.some(captureId) }),

    RequestedCloseDelete: $ => $.evolve({ maybeDeleteTarget: Option.none() }),

    ConfirmedDeleteHistory: $ => {
      const maybeTarget = $.model.maybeDeleteTarget

      if (Option.isNone(maybeTarget)) return $.model

      return $.set({
        ...$.model,
        maybeDeleteTarget: Option.none(),
      }).run(DeleteCapture.make({ captureId: maybeTarget.value }))
    },

    CompletedDeleteHistory: ($, { captureId }) =>
      $.set({
        ...$.model,
        maybeHistoryError: Option.none(),
        maybeDeleteTarget: Option.none(),
        expandedHistoryId: Option.contains($.model.expandedHistoryId, captureId)
          ? Option.none()
          : $.model.expandedHistoryId,
      }),

    FailedDeleteHistory: ($, { message }) =>
      $.set({
        ...$.model,
        maybeHistoryError: Option.some(message),
        maybeDeleteTarget: Option.none(),
      }),

    RequestedOpenPicker: ($, picker) =>
      $.evolve({ maybePicker: Option.some(picker) }),

    RequestedClosePicker: $ => $.evolve({ maybePicker: Option.none() }),

    PickedPickerValue: ($, { value }) => {
      const maybePicker = $.model.maybePicker

      if (Option.isNone(maybePicker)) return $.model

      const picker = maybePicker.value
      const card = $.model.cards[picker.index]

      if (card === undefined) {
        return $.evolve({ maybePicker: Option.none() })
      }

      const draft = applyPickerValue(
        card.draft,
        picker.kind,
        picker.field,
        value,
        $.props.timeZone,
      )

      if (draft === undefined) {
        return $.evolve({ maybePicker: Option.none() })
      }

      return $.set({
        ...updateCard($.model, picker.index, current => ({
          ...current,
          draft,
        })),
        maybePicker: Option.none(),
      })
    },
  },

  head: () => [Head.title('ثبت از متن | تالی')],

  // Typing restarts a 400 ms timer; only a pause writes the draft cache.
  subscriptions: ({ model }) => [
    Subscription.make('capture-draft', model.text, text =>
      text === ''
        ? Stream.empty
        : Stream.tick('400 millis').pipe(
            Stream.take(1),
            Stream.map(() => CaptureMessage.CachedDraft({ text })),
          ),
    ),
  ],

  view: (h, model) =>
    captureView(
      h,
      model,
      digitsOf(h.props),
      isOnlineOf(h.queries.mirror),
      h.queries.history,
      h.props.timeZone,
      h.props.today,
    ),
})

export const CapturePage = Component.provide(CapturePageNoDeps, [
  MirrorQuery.layer,
  CaptureHistoryQuery.layer,
  RefreshCaptureHistory.layer,
  DissectCapture.layer,
  CommitCapture.layer,
  DeleteCapture.layer,
  CacheCaptureText.layer,
])
