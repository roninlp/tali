import { Effect, Layer, Option, Redacted } from 'effect'
import { Validation } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import {
  Autocomplete,
  AutocompleteEvents,
  Form,
  FormEvents,
} from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { assert, it, layer } from '@effect/vitest'

import { AuthFailure, type ApiResult } from '../../lib/auth-api'
import type { Preferences, PreferencesPatch } from '../../preferences-model'
import { PreferencesService } from '../data/preferences'
import type { PushSnapshot } from '../data/push'
import {
  ChangePassword,
  DisplayPreferencesValidation,
  EnableNotifications,
  PasswordValidation,
  SavePreferences,
  SettingsEvents,
  SettingsMessage,
  SettingsPageNoDeps,
} from './settings'

/**
 * Story tests for `/settings`: the theme pick is an event the root applies, a
 * display save is one PATCH command carrying only the changed fields, the
 * password form validates before deriving anything, and sign-out is an event.
 *
 * A Story never runs a Command, so no API or browser is touched here.
 */

const errorsOf = (field: Validation.Field<unknown>): ReadonlyArray<string> =>
  'errors' in field ? field.errors : []

const passwordValue = (value: Redacted.Redacted<string>): string =>
  Redacted.value(value)

type SettingsStory = Story.Steps<typeof SettingsPageNoDeps>

const currentPassword = (story: SettingsStory) =>
  PasswordValidation.validate(story.model.passwordForm).fields.currentPassword

const newPassword = (story: SettingsStory) =>
  PasswordValidation.validate(story.model.passwordForm).fields.newPassword

const confirmPassword = (story: SettingsStory) =>
  PasswordValidation.validate(story.model.passwordForm).fields.confirmPassword

const preferences: Preferences = {
  userId: 'u1',
  timeZone: 'Asia/Tehran',
  weekStart: 'saturday',
  digits: 'persian',
  dashboardSectionOrder: [],
  checkedItemPlacement: 'inPlace',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const pushSnapshot: PushSnapshot = {
  environment: {
    isSupported: true,
    isSecure: true,
    isInstalled: false,
    permission: 'default',
  },
  permission: 'default',
  subscription: Option.none(),
  isSupported: true,
  publicKey: 'vapid-public-key',
  isBusy: false,
  maybeLastAction: Option.none(),
  maybeError: Option.none(),
}

const start = () =>
  Story.make(SettingsPageNoDeps, {
    email: 'alice@example.com',
    themeChoice: 'tali',
    mode: 'light',
  })

it.effect('picks a house theme and reports it to the root', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story
      .send(SettingsMessage.PickedTheme({ choice: 'talidark' }))
      .emitted(SettingsEvents.PickedTheme({ choice: 'talidark' }))

    assert.strictEqual(story.model.hasSaved, false)
  }),
)

it.effect('reports the mode when the user follows the system', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story
      .send(SettingsMessage.PickedMode({ mode: 'system' }))
      .emitted(SettingsEvents.PickedMode({ mode: 'system' }))
  }),
)

it.effect('saves only the display fields that changed', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    assert.strictEqual(story.model.source, 'Server')
    assert.strictEqual(story.model.digits, 'persian')

    story
      .send(SettingsMessage.PickedDigits({ digits: 'latin' }))
      .send(SettingsMessage.PickedWeekStart({ weekStart: 'monday' }))
      .send(SettingsMessage.SubmittedDisplayPreferences())
      .expectExact(SavePreferences)

    assert.deepStrictEqual(story.pending[0]?.command.args, {
      patch: { weekStart: 'monday', digits: 'latin' },
    })

    story.resolve(
      SavePreferences,
      SettingsMessage.SavedPreferences({
        preferences: {
          ...preferences,
          weekStart: 'monday',
          digits: 'latin',
        },
      }),
    )

    assert.strictEqual(story.model.hasSaved, true)
    assert.strictEqual(story.model.digits, 'latin')
    assert.deepStrictEqual(story.model.maybeDisplayError, Option.none())
  }),
)

it.effect('rejects an invalid time zone without issuing a command', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story
      .send(SettingsMessage.UpdatedTimeZone({ value: 'Mars/Olympus' }))
      .send(SettingsMessage.SubmittedDisplayPreferences())
      .expectNone()

    const timeZone = DisplayPreferencesValidation.validate(
      story.model.displayForm,
    ).fields.timeZone

    assert.deepStrictEqual(errorsOf(timeZone), [
      'منطقه‌ی زمانی معتبر نیست؛ مثل Asia/Tehran وارد کنید.',
    ])
    assert.deepStrictEqual(story.model.maybeDisplayError, Option.none())
  }),
)

it.effect('draws the time zone error on its field', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(SettingsPageNoDeps, {
      email: 'alice@example.com',
      themeChoice: 'tali',
      mode: 'light',
    })

    scene.loaded('preferences', preferences).loaded('push', pushSnapshot)

    scene
      .expect(HtmlLocator.label('منطقه‌ی زمانی (IANA)'))
      .toHaveAttribute('role', 'combobox')
      .childEmit(
        Autocomplete,
        'zone-suggestions',
        AutocompleteEvents.Updated({
          value: 'Mars/Olympus',
          reason: 'input-change',
        }),
      )
      .childEmit(
        Form,
        'settings-display',
        FormEvents.Submitted({ fields: {}, entries: [] }),
      )
      .expect(HtmlLocator.role('alert'))
      .toHaveText('منطقه‌ی زمانی معتبر نیست؛ مثل Asia/Tehran وارد کنید.')
  }),
)

it.effect('validates the password form before deriving a key', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story.send(SettingsMessage.SubmittedPassword()).expectNone()

    assert.deepStrictEqual(errorsOf(currentPassword(story)), [
      'گذرواژه‌ی فعلی را وارد کنید.',
    ])

    story
      .send(
        SettingsMessage.UpdatedCurrentPassword({
          value: Redacted.make('current-pass-1'),
        }),
      )
      .send(
        SettingsMessage.UpdatedNewPassword({ value: Redacted.make('short') }),
      )
      .send(
        SettingsMessage.UpdatedConfirmPassword({
          value: Redacted.make('short'),
        }),
      )
      .send(SettingsMessage.SubmittedPassword())
      .expectNone()

    assert.deepStrictEqual(errorsOf(newPassword(story)), [
      'گذرواژه باید حداقل ۱۲ نویسه باشد.',
    ])

    story
      .send(
        SettingsMessage.UpdatedNewPassword({
          value: Redacted.make('new-password-1'),
        }),
      )
      .send(
        SettingsMessage.UpdatedConfirmPassword({
          value: Redacted.make('other-pass-1'),
        }),
      )
      .send(SettingsMessage.SubmittedPassword())
      .expectNone()

    assert.deepStrictEqual(errorsOf(confirmPassword(story)), [
      'گذرواژه‌ی تازه و تکرار آن یکسان نیست.',
    ])
  }),
)

it.effect('submits a valid password and reports failure to the root', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story
      .send(
        SettingsMessage.UpdatedCurrentPassword({
          value: Redacted.make('current-pass-1'),
        }),
      )
      .send(
        SettingsMessage.UpdatedNewPassword({
          value: Redacted.make('new-password-1'),
        }),
      )
      .send(
        SettingsMessage.UpdatedConfirmPassword({
          value: Redacted.make('new-password-1'),
        }),
      )
      .send(SettingsMessage.SubmittedPassword())
      // The email comes from the page instead of another `/auth/me`.
      .expectExact(
        ChangePassword.make({
          email: 'alice@example.com',
          currentPassword: Redacted.make('current-pass-1'),
          newPassword: Redacted.make('new-password-1'),
        }),
      )

    // Command args become span attributes: the passwords stay redacted.
    const args = JSON.stringify(story.pending[0]?.command.args)

    assert.notInclude(args, 'current-pass-1')
    assert.notInclude(args, 'new-password-1')

    story
      .resolve(
        ChangePassword,
        SettingsMessage.FailedChangePassword({
          message: 'ایمیل یا گذرواژه درست نیست.',
        }),
      )
      .emitted(
        SettingsEvents.FailedPassword({
          message: 'ایمیل یا گذرواژه درست نیست.',
        }),
      )

    assert.strictEqual(story.model.isChangingPassword, false)
    assert.strictEqual(story.model.hasChangedPassword, false)
    assert.deepStrictEqual(
      story.model.maybePasswordError,
      Option.some('ایمیل یا گذرواژه درست نیست.'),
    )
  }),
)

it.effect('clears the password fields after a successful change', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story
      .send(
        SettingsMessage.UpdatedCurrentPassword({
          value: Redacted.make('current-pass-1'),
        }),
      )
      .send(
        SettingsMessage.UpdatedNewPassword({
          value: Redacted.make('new-password-1'),
        }),
      )
      .send(
        SettingsMessage.UpdatedConfirmPassword({
          value: Redacted.make('new-password-1'),
        }),
      )
      .send(SettingsMessage.SubmittedPassword())
      .expectExact(ChangePassword)
      .resolve(ChangePassword, SettingsMessage.SucceededChangePassword())
      .emitted(SettingsEvents.SavedPassword())

    assert.strictEqual(
      passwordValue(story.model.passwordForm.values.currentPassword),
      '',
    )
    assert.strictEqual(
      passwordValue(story.model.passwordForm.values.newPassword),
      '',
    )
    assert.strictEqual(
      passwordValue(story.model.passwordForm.values.confirmPassword),
      '',
    )
    assert.strictEqual(story.model.hasChangedPassword, true)
  }),
)

it.effect('asks the root to sign out', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story
      .send(SettingsMessage.ClickedSignOut())
      .emitted(SettingsEvents.RequestedSignOut())
  }),
)

it.effect('runs the push enable command from the settings panel', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('preferences', preferences)
    story.loaded('push', pushSnapshot)

    story
      .send(SettingsMessage.ClickedEnablePush())
      .expectExact(EnableNotifications)
      .resolve(EnableNotifications, SettingsMessage.CompletedPushAction())
  }),
)

const sentPatches: Array<PreferencesPatch> = []

const fakePreferences = (result: ApiResult<Preferences>) =>
  Layer.succeed(PreferencesService, {
    readCached: () => Option.none(),
    patch: patch => {
      sentPatches.push(patch)

      return Effect.succeed(result)
    },
  })

layer(
  SavePreferences.layer.pipe(
    Layer.provide(
      fakePreferences({ ok: true, value: { ...preferences, digits: 'latin' } }),
    ),
  ),
  { buildPerTest: true },
)('SavePreferences', it => {
  it.effect('sends the patch and adopts the server row', () =>
    Effect.gen(function* () {
      sentPatches.length = 0

      assert.deepStrictEqual(
        yield* SavePreferences.make({ patch: { digits: 'latin' } }).effect,
        SettingsMessage.SavedPreferences({
          preferences: { ...preferences, digits: 'latin' },
        }),
      )
      assert.deepStrictEqual(sentPatches, [{ digits: 'latin' }])
    }),
  )
})

layer(
  SavePreferences.layer.pipe(
    Layer.provide(
      fakePreferences({
        ok: false,
        error: AuthFailure.make({ code: 'Network', retryable: true }),
      }),
    ),
  ),
  { buildPerTest: true },
)('SavePreferences failure', it => {
  it.effect('turns a transport failure into calm Persian', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* SavePreferences.make({ patch: { digits: 'latin' } }).effect,
        SettingsMessage.FailedSavePreferences({
          message: 'ارتباط با سرور برقرار نشد. اتصال اینترنت را بررسی کنید.',
        }),
      )
    }),
  )
})
