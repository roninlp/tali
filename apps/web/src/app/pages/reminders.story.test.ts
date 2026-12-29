import { Effect, Option, Stream } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import type { ReminderInboxItem } from '../../lib/reminders/api'
import {
  RefreshReminderInbox,
  RemindersMessage,
  RemindersPageNoDeps,
  RespondToReminder,
  SetReminderVisibility,
  reminderActionEvents,
} from './reminders'

/**
 * Story tests for the reminders page: the inbox renders from the Query's
 * result, and answering runs the one Command that invalidates it.
 */
const item: ReminderInboxItem = {
  dispatch: {
    id: 'd1',
    reminderId: 'r1',
    userId: 'u1',
    scheduledFor: '2026-12-01T08:00:00.000Z',
    deliverAt: '2026-12-01T08:00:00.000Z',
    rootScheduledFor: '2026-12-01T08:00:00.000Z',
    origin: 'schedule',
    pushOutcome: 'sent',
    attempts: 1,
    lastAttemptAt: '2026-12-01T08:00:00.000Z',
    parentDispatchId: null,
    response: null,
    respondedAt: null,
    snoozedUntil: null,
    createdAt: '2026-12-01T07:00:00.000Z',
  },
  reminderId: 'r1',
  title: 'داروی صبح',
  note: null,
  kind: 'medication',
  tier: 'critical',
  visibility: 'private',
  state: 'inbox',
}

it.effect('loads the inbox and marks one answer busy', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RemindersPageNoDeps, {})
    story.loaded('inbox', [item])
    assert.strictEqual(story.model.isHistory, false)

    story
      .send(
        RemindersMessage.ClickedRespond({
          dispatchId: 'd1',
          response: 'done',
        }),
      )
      .expectExact(RespondToReminder)

    assert.deepStrictEqual(story.model.maybeBusyDispatchId, Option.some('d1'))

    story.resolve(
      RespondToReminder,
      RemindersMessage.CompletedRespond({ dispatchId: 'd1' }),
    )
    assert.deepStrictEqual(story.model.maybeBusyDispatchId, Option.none())
  }),
)

it.effect('switches to the history read and asks for its own args', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RemindersPageNoDeps, {})
    story.loaded('inbox', [item])
    story
      .send(RemindersMessage.ToggledView({ value: ['history'] }))
      .loaded('inbox', [item])
    assert.strictEqual(story.model.isHistory, true)
  }),
)

it.effect(
  'writes a reminder visibility through Sync and overlays the row',
  () =>
    Effect.gen(function* () {
      const story = yield* Story.make(RemindersPageNoDeps, {})
      story
        .loaded('inbox', [item])
        .send(
          RemindersMessage.ToggledReminderVisibility({
            reminderId: 'r1',
            visibility: 'shared',
          }),
        )
        .expectExact(
          SetReminderVisibility.make({
            reminderId: 'r1',
            visibility: 'shared',
          }),
        )
        .resolve(
          SetReminderVisibility,
          RemindersMessage.CompletedSetVisibility({
            reminderId: 'r1',
            visibility: 'shared',
          }),
        )

      assert.deepStrictEqual(story.model.visibilityOverrides, [
        { reminderId: 'r1', visibility: 'shared' },
      ])

      story
        .send(
          RemindersMessage.ToggledReminderVisibility({
            reminderId: 'r1',
            visibility: 'private',
          }),
        )
        .expectExact(
          SetReminderVisibility.make({
            reminderId: 'r1',
            visibility: 'private',
          }),
        )
        .resolve(
          SetReminderVisibility,
          RemindersMessage.FailedSetVisibility({
            reminderId: 'r1',
            message: 'ذخیره ناموفق بود',
          }),
        )

      assert.deepStrictEqual(
        story.model.maybeActionError,
        Option.some('ذخیره ناموفق بود'),
      )

      assert.deepStrictEqual(story.model.visibilityOverrides, [])
    }),
)

it.effect('re-reads the inbox when the service worker reports an action', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RemindersPageNoDeps, {})
    story
      .loaded('inbox', [item])
      .send(RemindersMessage.ReceivedReminderAction())
      .expectExact(RefreshReminderInbox.make())
      .resolve(RefreshReminderInbox, Component.noop)

    assert.strictEqual(story.pending.length, 0)
  }),
)

it.effect('decodes a worker action message into a refresh trigger', () =>
  Effect.gen(function* () {
    const target: Stream.EventListener<MessageEvent> = {
      addEventListener: (_event, listener) => {
        listener(
          new MessageEvent('message', {
            data: {
              type: 'tali:reminder-action',
              dispatchId: 'd1',
              action: 'snooze',
              snoozeMinutes: 10,
              at: '2026-12-01T08:00:00.000Z',
            },
          }),
        )
      },
      removeEventListener: () => undefined,
    }

    const maybe = yield* Stream.runHead(reminderActionEvents(target))

    assert.deepStrictEqual(
      maybe,
      Option.some(RemindersMessage.ReceivedReminderAction()),
    )
  }),
)

it.effect('refuses a second answer while one is in flight', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RemindersPageNoDeps, {})
    story
      .loaded('inbox', [item])
      .send(
        RemindersMessage.ClickedRespond({
          dispatchId: 'd1',
          response: 'done',
        }),
      )
      .expectExact(RespondToReminder)
      .keepPending(RespondToReminder)

    story.send(
      RemindersMessage.ClickedRespond({
        dispatchId: 'd1',
        response: 'dismiss',
      }),
    )
    assert.strictEqual(story.pending.length, 1)

    story.resolve(
      RespondToReminder,
      RemindersMessage.CompletedRespond({ dispatchId: 'd1' }),
    )
    assert.strictEqual(story.pending.length, 0)
  }),
)

it.effect('retries the inbox without changing the selected view', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RemindersPageNoDeps, {})
    story
      .loaded('inbox', [])
      .send(RemindersMessage.ToggledView({ value: ['history'] }))
      .loaded('inbox', [])
      .send(RemindersMessage.ClickedRetryInbox())
      .expectExact(RefreshReminderInbox.make())
      .resolve(RefreshReminderInbox, Component.noop)
    assert.strictEqual(story.model.isHistory, true)
  }),
)

it.effect(
  'keeps reminder actions and privacy in reach on a populated inbox',
  () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(RemindersPageNoDeps, {})
      scene
        .loaded('inbox', [item])
        .expect(HtmlLocator.role('heading', { name: item.title }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'انجام شد' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'به تعویق' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'کنار گذاشتن' }))
        .toExist()
        .expect(HtmlLocator.role('switch'))
        .toExist()
    }),
)
