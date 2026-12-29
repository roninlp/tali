import { Effect, Option } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Collapsible, CollapsibleEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'
import {
  CaptureCommitResult,
  CaptureDraft,
  CaptureId,
  TimestampUtc,
  UserId,
  eventCaptureDraft,
  habitCaptureDraft,
  isEventCaptureDraft,
  isHabitCaptureDraft,
  isTaskCaptureDraft,
  isTimedEventTiming,
  isWeekdaysHabitFrequency,
  needsInput,
  taskCaptureDraft,
  timedEventTiming,
  weekdaysHabitFrequency,
  weeklyHabitFrequency,
} from '@tali/domain'

import { saveCaptureText } from '../../lib/capture-draft-cache'
import { emptyMirrorSnapshot } from '../../mirror'
import type { SyncSnapshot } from '../data/sync'
import {
  CacheCaptureText,
  CaptureMessage,
  CapturePageNoDeps,
  CommitCapture,
  DeleteCapture,
  DissectCapture,
} from './capture'
import { CaptureCard } from './capture-model'

/**
 * Story tests for the Capture page: the cached draft is restored and mirrored
 * on every edit, Dissect and Commit issue the typed RPC Commands with the
 * reviewed drafts, and the offline/failure paths keep the text and say why.
 */

const USER_ID = '0192f0a0-0000-7000-8000-000000000001'

const PROPS = {
  userId: USER_ID,
  timeZone: 'Asia/Tehran',
  digits: 'persian',
  today: '2026-11-09',
} as const

const onlineSnapshot = (
  overrides: Partial<SyncSnapshot> = {},
): SyncSnapshot => ({
  status: 'ready',
  maybeUserId: Option.some(USER_ID),
  hasHousehold: true,
  isOnline: true,
  isVisible: true,
  isSyncing: false,
  isHalted: false,
  hasSyncedOnce: true,
  pending: 0,
  failed: 0,
  pendingKeys: [],
  ackedAt: 0,
  mirror: emptyMirrorSnapshot(),
  maybeError: Option.none(),
  ...overrides,
})

const taskDraft: CaptureDraft = taskCaptureDraft({
  title: 'خرید نان',
  sourceQuote: 'خرید نان',
  missing: [],
})

const eventDraft = (): CaptureDraft =>
  eventCaptureDraft({
    title: 'جلسه',
    sourceQuote: 'سه شنبه ساعت ۴ جلسه با مدیر دارم',
    timing: timedEventTiming(
      TimestampUtc.make('2026-11-10T12:30:00.000Z'),
      TimestampUtc.make('2026-11-10T13:30:00.000Z'),
    ),
    timeZone: 'Asia/Tehran',
    missing: [
      needsInput('timing.start', 'clockTime', 'ساعت شروع؟'),
      needsInput('timing.end', 'clockTime', 'ساعت پایان؟'),
    ],
  })

const captureOf = (
  overrides: Partial<{
    id: string
    status: 'pending' | 'parsed' | 'failed' | 'committed'
    error: string | null
    drafts: ReadonlyArray<CaptureDraft>
  }> = {},
) => {
  const id = CaptureId.make(
    overrides.id ?? '0192f0a0-0000-7000-8000-000000000010',
  )

  return {
    id,
    ownerId: UserId.make(USER_ID),
    text: 'خرید نان',
    status: overrides.status ?? 'parsed',
    drafts: overrides.drafts ?? [taskDraft],
    createdIds: [],
    error: overrides.error ?? null,
    createdAt: '2026-11-08T09:00:00.000Z',
    committedAt: null,
  }
}

const resultOf = (
  overrides: Partial<CaptureCommitResult> = {},
): CaptureCommitResult => ({
  capture: {
    ...captureOf({ status: 'committed' }),
    committedAt: '2026-11-08T09:00:00.000Z',
  },
  created: [{ type: 'task', id: 'task-1', title: 'خرید نان' }],
  failure: null,
  remaining: 0,
  ...overrides,
})

const cardOf = (draft: CaptureDraft = taskDraft): CaptureCard => ({
  cardId: `card-${draft._tag}`,
  draft,
  title: draft.title ?? '',
  isDiscarded: false,
})

const habitDaysOf = (
  card: CaptureCard | undefined,
): ReadonlyArray<number> | undefined => {
  if (card === undefined || !isHabitCaptureDraft(card.draft)) return undefined

  const frequency = card.draft.frequency

  return frequency !== undefined && isWeekdaysHabitFrequency(frequency)
    ? frequency.days
    : undefined
}

it.effect('restores the cached draft and persists each edit', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, 'فردا دکتر')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    assert.strictEqual(story.model.text, 'فردا دکتر')

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .send(CaptureMessage.UpdatedText({ value: 'فردا ساعت ۵ دکتر' }))
      .send(CaptureMessage.CachedDraft({ text: 'فردا ساعت ۵ دکتر' }))
      .expectExact(
        CacheCaptureText.make({
          userId: USER_ID,
          text: 'فردا ساعت ۵ دکتر',
        }),
      )
      .resolve(CacheCaptureText, Component.noop)

    assert.strictEqual(story.model.text, 'فردا ساعت ۵ دکتر')
    assert.deepStrictEqual(story.model.maybeError, Option.none())
  }),
)

it.effect('dissecting sends the text and turns the drafts into cards', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({ ...story.model, text: 'فردا دکتر' })
      .send(CaptureMessage.SubmittedDissect())
      .expectExact(DissectCapture.make({ text: 'فردا دکتر' }))

    assert.strictEqual(story.model.phase, 'dissecting')
    assert.deepStrictEqual(story.model.maybeError, Option.none())

    story.resolve(
      DissectCapture,
      CaptureMessage.CompletedDissect({ capture: captureOf() }),
    )

    assert.strictEqual(story.model.phase, 'review')
    assert.strictEqual(story.model.cards.length, 1)
    assert.strictEqual(story.model.cards[0]?.title, 'خرید نان')
    assert.deepStrictEqual(
      story.model.maybeCaptureId,
      Option.some(captureOf().id),
    )
  }),
)

it.effect(
  'offline keeps the text and explains the connection requirement',
  () =>
    Effect.gen(function* () {
      saveCaptureText(USER_ID, '')

      const story = yield* Story.make(CapturePageNoDeps, PROPS)

      story
        .loaded('mirror', onlineSnapshot({ isOnline: false }))
        .loaded('history', [])
        .given({ ...story.model, text: 'فردا دکتر' })
        .send(CaptureMessage.SubmittedDissect())

      assert.strictEqual(story.model.phase, 'idle')
      assert.strictEqual(story.model.text, 'فردا دکتر')
      assert.match(Option.getOrThrow(story.model.maybeError), /اینترنت/)
      assert.strictEqual(story.pending.length, 0)
    }),
)

it.effect('committing sends the reviewed drafts with the capture id', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)
    const captureId = captureOf().id

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({
        ...story.model,
        phase: 'review',
        text: 'خرید نان',
        cards: [cardOf()],
        maybeCaptureId: Option.some(captureId),
      })
      .send(CaptureMessage.SubmittedCommit())
      .expectExact(
        CommitCapture.make({
          captureId,
          drafts: [taskDraft],
        }),
      )

    assert.strictEqual(story.model.phase, 'committing')

    story
      .resolve(
        CommitCapture,
        CaptureMessage.CompletedCommit({ result: resultOf() }),
      )
      .expectExact(CacheCaptureText.make({ userId: USER_ID, text: '' }))
      .resolve(CacheCaptureText, Component.noop)

    assert.strictEqual(story.model.phase, 'result')
    assert.strictEqual(story.model.text, '')
    assert.deepStrictEqual(story.model.maybeCaptureId, Option.none())
  }),
)

it.effect('an unanswered Needs Input blocks the commit', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    const blocked: CaptureDraft = {
      ...taskDraft,
      missing: [needsInput('dueDate', 'localDate', 'چه روزی؟')],
    }

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({
        ...story.model,
        phase: 'review',
        cards: [cardOf(blocked)],
        maybeCaptureId: Option.some(captureOf().id),
      })
      .send(CaptureMessage.SubmittedCommit())

    assert.strictEqual(story.model.phase, 'review')
    assert.match(Option.getOrThrow(story.model.maybeError), /پرسش‌های باقی‌مانده/)
    assert.strictEqual(story.pending.length, 0)
  }),
)

it.effect('answers a clock-time Needs Input against the event day', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({
        ...story.model,
        phase: 'review',
        cards: [cardOf(eventDraft())],
      })
      .send(
        CaptureMessage.AnsweredNeedsInput({
          index: 0,
          field: 'timing.start',
          value: '17:00',
        }),
      )

    const card = story.model.cards[0]

    assert.strictEqual(card?.draft._tag, 'event')

    if (card !== undefined && isEventCaptureDraft(card.draft)) {
      const timing = card.draft.timing

      assert.isTrue(timing !== undefined && isTimedEventTiming(timing))

      if (timing !== undefined && isTimedEventTiming(timing)) {
        assert.strictEqual(timing.start, '2026-11-10T13:30:00Z')
      }
    }

    assert.deepStrictEqual(
      card?.draft.missing.map(entry => entry.field),
      ['timing.end'],
    )
  }),
)

it.effect('a picker answer writes the card draft and closes the dialog', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({
        ...story.model,
        phase: 'review',
        cards: [cardOf(taskDraft)],
        maybeCaptureId: Option.some(captureOf().id),
      })
      .send(
        CaptureMessage.RequestedOpenPicker({
          kind: 'card',
          index: 0,
          field: 'dueDate',
          mode: 'date',
          value: '',
          title: 'انتخاب تاریخ',
        }),
      )

    assert.isTrue(Option.isSome(story.model.maybePicker))

    story.send(CaptureMessage.PickedPickerValue({ value: '2026-11-12' }))

    const card = story.model.cards[0]

    assert.deepStrictEqual(story.model.maybePicker, Option.none())

    if (card !== undefined && isTaskCaptureDraft(card.draft)) {
      assert.strictEqual(card.draft.dueDate, '2026-11-12')
    }
  }),
)

it.effect('a failed Dissect stays on the composer with its error', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({ ...story.model, text: 'فردا دکتر' })
      .send(
        CaptureMessage.CompletedDissect({
          capture: {
            ...captureOf({
              status: 'failed',
              drafts: [],
              error: 'gateway unavailable',
            }),
            text: 'فردا دکتر',
          },
        }),
      )

    assert.strictEqual(story.model.phase, 'idle')
    assert.strictEqual(story.model.text, 'فردا دکتر')
    assert.match(Option.getOrThrow(story.model.maybeError), /gateway/)
  }),
)

it.effect('a history delete asks for confirmation before it runs', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)
    const failed = captureOf({ status: 'failed', drafts: [] })

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [failed])
      .send(CaptureMessage.ClickedDeleteHistory({ captureId: failed.id }))
      .expectNone()

    assert.deepStrictEqual(
      story.model.maybeDeleteTarget,
      Option.some(failed.id),
    )

    story.send(CaptureMessage.RequestedCloseDelete()).expectNone()

    assert.deepStrictEqual(story.model.maybeDeleteTarget, Option.none())

    story
      .send(CaptureMessage.ClickedDeleteHistory({ captureId: failed.id }))
      .send(CaptureMessage.ConfirmedDeleteHistory())
      .expectExact(DeleteCapture.make({ captureId: failed.id }))
      .resolve(
        DeleteCapture,
        CaptureMessage.FailedDeleteHistory({
          message: 'ارتباط با سرور برقرار نشد.',
        }),
      )

    assert.match(Option.getOrThrow(story.model.maybeHistoryError), /ارتباط/)
    assert.deepStrictEqual(story.model.maybeDeleteTarget, Option.none())
  }),
)

it.effect('the review card draws the kit controls for one card', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const scene = yield* HtmlScene.make(CapturePageNoDeps, PROPS)

    scene
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .type(HtmlLocator.label('چه چیزی در ذهن دارید؟'), 'هر هفته ورزش')
      .click(HtmlLocator.role('button', { name: 'دریافت پیشنهادها' }))
      .resolve(
        DissectCapture,
        CaptureMessage.CompletedDissect({
          capture: captureOf({
            drafts: [
              habitCaptureDraft({
                title: 'ورزش',
                sourceQuote: 'هر شنبه ورزش',
                frequency: weekdaysHabitFrequency([6, 1]),
                missing: [],
              }),
              habitCaptureDraft({
                title: 'مطالعه',
                sourceQuote: 'هفته‌ای سه بار مطالعه',
                frequency: weeklyHabitFrequency(3),
                missing: [],
              }),
            ],
          }),
        }),
      )
      .expect(HtmlLocator.role('radiogroup'))
      .toHaveCount(2)
      .expect(HtmlLocator.role('group', { name: 'روزهای هفته' }))
      .toExist()
      .expect(HtmlLocator.role('textbox', { name: 'بار در هفته' }))
      .toExist()
  }),
)

it.effect('a history row asks to expand when its trigger toggles', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const scene = yield* HtmlScene.make(CapturePageNoDeps, PROPS)
    const failed = captureOf({ status: 'failed', drafts: [] })

    scene
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [failed])
      .expect(HtmlLocator.role('button', { name: /خرید نان/, expanded: false }))
      .toExist()
      .childEmit(
        Collapsible,
        `history-${failed.id}`,
        CollapsibleEvents.Toggled({ open: true, reason: 'trigger-press' }),
      )
      .expect(HtmlLocator.role('button', { name: /خرید نان/, expanded: true }))
      .toExist()
  }),
)

it.effect('a weekday toggle keeps at least one day', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    const habit = habitCaptureDraft({
      title: 'ورزش',
      sourceQuote: 'هر شنبه و دوشنبه ورزش',
      frequency: weekdaysHabitFrequency([6, 1]),
      missing: [],
    })

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({
        ...story.model,
        phase: 'review',
        cards: [cardOf(habit)],
        maybeCaptureId: Option.some(captureOf().id),
      })
      .send(
        CaptureMessage.ToggledWeekdays({
          index: 0,
          kind: 'habit',
          days: [],
        }),
      )

    const unchanged = story.model.cards[0]

    assert.deepStrictEqual(habitDaysOf(unchanged), [6, 1])

    story.send(
      CaptureMessage.ToggledWeekdays({
        index: 0,
        kind: 'habit',
        days: [3, 6],
      }),
    )

    assert.deepStrictEqual(habitDaysOf(story.model.cards[0]), [3, 6])
  }),
)

it.effect('a rate-limited Dissect names the retry delay', () =>
  Effect.gen(function* () {
    saveCaptureText(USER_ID, '')

    const story = yield* Story.make(CapturePageNoDeps, PROPS)

    story
      .loaded('mirror', onlineSnapshot())
      .loaded('history', [])
      .given({ ...story.model, text: 'فردا دکتر', phase: 'dissecting' })
      .send(
        CaptureMessage.FailedDissect({
          message: 'محدودیت درخواست.',
          maybeRetryAfter: Option.some(30),
        }),
      )
      .expectNone()

    const message = Option.getOrThrow(story.model.maybeError)

    assert.match(message, /محدودیت درخواست/)
    assert.match(message, /۳۰/)
    assert.strictEqual(story.model.phase, 'idle')
  }),
)
