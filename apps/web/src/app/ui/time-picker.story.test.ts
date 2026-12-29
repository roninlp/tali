import { Effect } from 'effect'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import { JalaliPicker, PickerEvents, type JalaliPickerProps } from './picker'
import { clockValue } from './time-picker'

const props: JalaliPickerProps = {
  open: true,
  mode: 'time',
  value: '09:30',
  today: '2026-12-02',
  title: 'انتخاب ساعت',
}

const hour = HtmlLocator.role('textbox', { name: 'ساعت' })
const minute = HtmlLocator.role('textbox', { name: 'دقیقه' })

it('normalizes short clock segments without clamping invalid drafts', () => {
  assert.strictEqual(clockValue('0:0'), '00:00')
  assert.strictEqual(clockValue('9:7'), '09:07')

  for (const draft of ['24:00', '23:60', '9:', ':10', '::', '12:30:01']) {
    assert.strictEqual(clockValue(draft), undefined)
  }
})

it.layer(TestHost.layer(), { buildPerTest: true })('TimePicker', it => {
  it.effect(
    'accepts Persian and Arabic-Indic digits and confirms on Enter',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(JalaliPicker, props)

        yield* play.expect(hour).toHaveAttribute('inputmode', 'numeric')
        yield* play.expect(minute).toHaveAttribute('inputmode', 'numeric')
        yield* play.type(hour, '۱۶')
        yield* play.type(minute, '٠٧')
        yield* play.keydown(minute, 'Enter')

        assert.deepStrictEqual(play.root.emitted, [
          PickerEvents.PickedValue({ value: '16:07' }),
        ])
      }),
  )

  it.effect('pads a single digit on blur and disallows missing minutes', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(JalaliPicker, props)

      yield* play.focus(hour)
      yield* play.type(hour, '2')
      yield* play.blur(hour)
      yield* play.expect(hour).toHaveValue('۰۲')
      yield* play.type(minute, '')
      yield* play.expect(minute).toHaveAttribute('aria-invalid', 'true')
      yield* play.keydown(minute, 'Enter')
      assert.deepStrictEqual(play.root.emitted, [])

      yield* play.type(minute, '7')
      yield* play.keydown(minute, 'Enter')
      assert.deepStrictEqual(play.root.emitted, [
        PickerEvents.PickedValue({ value: '02:07' }),
      ])
    }),
  )

  it.effect('wraps arrow adjustments within the selected segment', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(JalaliPicker, {
        ...props,
        value: '00:59',
      })

      yield* play.keydown(hour, 'ArrowDown')
      yield* play.expect(hour).toHaveValue('۲۳')
      yield* play.keydown(minute, 'ArrowUp')
      yield* play.expect(minute).toHaveValue('۰۰')
      yield* play.keydown(minute, 'Enter')

      assert.deepStrictEqual(play.root.emitted, [
        PickerEvents.PickedValue({ value: '23:00' }),
      ])
    }),
  )
})
