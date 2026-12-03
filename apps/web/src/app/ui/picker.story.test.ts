import { Effect } from 'effect'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import {
  JalaliPicker,
  type JalaliPickerProps,
  PickerEvents,
  PickerMessage,
} from './picker'

/**
 * Story tests for the shared picker: the init seeding, the draft a day and a
 * time produce, the value each mode confirms, and the close request.
 */

const dateProps: JalaliPickerProps = {
  open: true,
  mode: 'date',
  value: '',
  today: '2026-12-02',
  title: 'انتخاب تاریخ',
}

it.effect('seeds the visible month from today', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(JalaliPicker, dateProps)

    assert.strictEqual(story.model.viewYear, 1405)
    assert.strictEqual(story.model.viewMonth, 9)
    assert.strictEqual(story.model.dateValue, '')
  }),
)

it.effect('picks a day and confirms its ISO value', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(JalaliPicker, dateProps)

    story.send(PickerMessage.ClickedDay({ date: '2026-12-10' }))
    assert.strictEqual(story.model.dateValue, '2026-12-10')

    story.send(PickerMessage.ClickedConfirm())
    story.emitted(PickerEvents.PickedValue({ value: '2026-12-10' }))
  }),
)

it.effect('combines the day and clock as a local datetime', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(JalaliPicker, {
      ...dateProps,
      mode: 'datetime',
      value: '2026-12-02T14:30',
    })

    assert.strictEqual(story.model.dateValue, '2026-12-02')
    assert.strictEqual(story.model.timeValue, '14:30')

    story
      .send(PickerMessage.UpdatedHour({ value: 8 }))
      .send(PickerMessage.UpdatedMinute({ value: 5 }))

    assert.strictEqual(story.model.timeValue, '08:05')

    story.send(PickerMessage.ClickedConfirm())
    story.emitted(PickerEvents.PickedValue({ value: '2026-12-02T08:05' }))
  }),
)

it.effect('confirms a time as HH:mm and skips the date', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(JalaliPicker, {
      ...dateProps,
      mode: 'time',
      value: '',
    })

    assert.strictEqual(story.model.timeValue, '09:00')

    story.send(PickerMessage.UpdatedHour({ value: 23 }))
    story.send(PickerMessage.UpdatedMinute({ value: 7 }))
    assert.strictEqual(story.model.timeValue, '23:07')

    story.send(PickerMessage.ClickedConfirm())
    story.emitted(PickerEvents.PickedValue({ value: '23:07' }))
  }),
)

it.effect('asks its parent to close when the dialog is dismissed', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(JalaliPicker, dateProps)

    story.send(PickerMessage.RequestedClosePicker({ reason: 'escape-key' }))
    story.emitted(PickerEvents.RequestedClose())
  }),
)

it.effect('clears through the parent', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(JalaliPicker, {
      ...dateProps,
      value: '2026-12-10',
    })

    story.send(PickerMessage.ClickedClear())
    story.emitted(PickerEvents.ClearedValue())
  }),
)
