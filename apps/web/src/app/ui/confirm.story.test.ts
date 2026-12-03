import { Effect } from 'effect'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import {
  ConfirmDialog,
  type ConfirmDialogProps,
  ConfirmEvents,
  ConfirmMessage,
} from './confirm'

/**
 * Story tests for the shared confirmation dialog: the accept answer emits
 * `Confirmed`, and a close request (Escape or the cancel button) emits
 * `Cancelled`.
 */

const props: ConfirmDialogProps = {
  open: true,
  title: 'حذف یادداشت؟',
  body: 'این یادداشت برای همیشه پاک می‌شود.',
  confirmLabel: 'حذف',
  cancelLabel: 'انصراف',
  danger: true,
}

it.effect('confirms the answer', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(ConfirmDialog, props)

    story.send(ConfirmMessage.ClickedConfirm())
    story.emitted(ConfirmEvents.Confirmed())
  }),
)

it.effect('cancels when the dialog asks to close', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(ConfirmDialog, props)

    story.send(ConfirmMessage.RequestedCloseConfirm())
    story.emitted(ConfirmEvents.Cancelled())
  }),
)

it.effect('keeps the events apart for one answer', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(ConfirmDialog, props)

    story.send(ConfirmMessage.ClickedConfirm())
    assert.strictEqual(story.current.emitted.length, 1)
    story.emitted(ConfirmEvents.Confirmed())
    assert.strictEqual(story.current.emitted.length, 0)
  }),
)
