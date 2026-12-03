import { Effect, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import { TimePicker } from './time-picker'

/**
 * Play tests for the house `TimePicker`: the labelled 24-hour input, the
 * Persian-digit preview, the commit path and the five-minute steppers.
 *
 * `TimeField` is a headless child, so a `Scene` renders it but never runs its
 * `update`; a Play mounts the real tree, which is the only way to type into
 * it. The harness holds the value the way a screen does, so each emitted
 * `HH:mm` comes back through `props` and into the field.
 *
 * `fa-IR` formats the hour without a leading zero, so the field shows `9:30`
 * while the preview shows the padded Persian form.
 */

const HarnessMessage = UiSchema.TaggedEnum({
  UpdatedTime: { value: Schema.String },
})

const HarnessEvents = UiSchema.TaggedEnum({
  CommittedTime: { value: Schema.String },
})

const TimePickerHarness = Html.component({
  name: 'TimePickerHarness',
  props: Schema.Struct({ value: Schema.String }),
  model: Schema.Struct({ value: Schema.String }),
  message: HarnessMessage,
  events: HarnessEvents,
}).make({
  init: $ => ({ value: $.props.value }),

  update: {
    UpdatedTime: ($, { value }) =>
      $.evolve({ value }).emit(HarnessEvents.CommittedTime({ value })),
  },

  view: (h, model) =>
    TimePicker(h, {
      key: 'time',
      value: model.value,
      onUpdate: value => HarnessMessage.UpdatedTime({ value }),
    }),
})

const timeInput = HtmlLocator.role('textbox', { name: 'ساعت' })
const stepBack = HtmlLocator.role('button', { name: '۵ دقیقه قبل' })
const stepForward = HtmlLocator.role('button', { name: '۵ دقیقه بعد' })

it.layer(TestHost.layer(), { buildPerTest: true })('TimePicker', it => {
  it.effect('labels the input and shows the Persian-digit preview', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(TimePickerHarness, { value: '09:30' })

      yield* play.expect(HtmlLocator.label('ساعت')).toExist()
      yield* play.expect(timeInput).toHaveValue('۹:۳۰')
      yield* play.expect(Locator.text('۰۹:۳۰')).toHaveText('۰۹:۳۰')
    }),
  )

  it.effect('commits a typed time and shows it back', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(TimePickerHarness, { value: '09:30' })

      yield* play.focus(timeInput)
      yield* play.type(timeInput, '08:05')
      yield* play.blur(timeInput)

      assert.deepStrictEqual(play.root.emitted, [
        HarnessEvents.CommittedTime({ value: '08:05' }),
      ])
      yield* play.expect(timeInput).toHaveValue('۸:۰۵')
      yield* play.expect(Locator.text('۰۸:۰۵')).toHaveText('۰۸:۰۵')
    }),
  )

  it.effect('ignores text that is not a time', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(TimePickerHarness, { value: '09:30' })

      yield* play.focus(timeInput)
      yield* play.type(timeInput, '25:00')
      yield* play.blur(timeInput)

      assert.deepStrictEqual(play.root.emitted, [])
      yield* play.expect(timeInput).toHaveValue('۹:۳۰')
      yield* play.expect(Locator.text('۰۹:۳۰')).toHaveText('۰۹:۳۰')
    }),
  )

  it.effect('steps five minutes back across midnight', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(TimePickerHarness, { value: '00:00' })

      yield* play.click(stepBack)

      assert.deepStrictEqual(play.root.emitted, [
        HarnessEvents.CommittedTime({ value: '23:55' }),
      ])
      yield* play.expect(timeInput).toHaveValue('۲۳:۵۵')
      yield* play.expect(Locator.text('۲۳:۵۵')).toHaveText('۲۳:۵۵')
    }),
  )

  it.effect('steps five minutes forward across midnight', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(TimePickerHarness, { value: '23:55' })

      yield* play.click(stepForward)

      assert.deepStrictEqual(play.root.emitted, [
        HarnessEvents.CommittedTime({ value: '00:00' }),
      ])
      yield* play.expect(timeInput).toHaveValue('۰:۰۰')
      yield* play.expect(Locator.text('۰۰:۰۰')).toHaveText('۰۰:۰۰')
    }),
  )
})
