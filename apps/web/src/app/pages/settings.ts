import {
  Effect,
  Equal,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
} from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  Command,
  Component,
  Head,
  UiSchema,
  Validation,
  type View,
} from 'effect/ui'
import { Html } from 'effect/ui/html'
import {
  Autocomplete,
  Field,
  Fieldset,
  Form,
  fieldValidationProps,
  makeRadioGroup,
  makeSelect,
} from 'effect/ui/kit'

import { Email, PASSWORD_MIN_LENGTH, TimeZone } from '@tali/domain'

import { authApi } from '../../lib/auth-api'
import { authErrorMessage } from '../../lib/auth-copy'
import {
  DEFAULT_DIGITS,
  DEFAULT_TIME_ZONE,
  DEFAULT_WEEK_START,
  Digits,
  DisplayFields,
  Preferences,
  PreferencesPatch,
  PreferencesSource,
  WeekStart,
  changedDisplayFields,
  displayFieldsOf,
} from '../../preferences-model'
import { CredentialDeriver } from '../credentials'
import { PreferencesQuery, PreferencesService } from '../data/preferences'
import { PushQuery, PushService } from '../data/push'
import { AppRoute } from '../routes'
import { HOUSE_DARK, HOUSE_LIGHT, ThemeChoice, ThemeMode } from '../theme'
import { actionButton } from '../ui/button'
import { textField } from '../ui/field'
import {
  calendarIcon,
  checkIcon,
  chevronDownIcon,
  logoutIcon,
  lockIcon,
  monitorIcon,
  moonIcon,
  remindersIcon,
  sunIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import { popupPlacement, selectPlacement } from '../ui/popup'
import { PushDiagnosticsRows } from '../ui/push-diagnostics'

/**
 * `/settings`, ported to an Effect UI component.
 *
 * Four panels: the device-local theme, the server-of-record display
 * preferences, the browser-side password change, and the push health panel.
 * The root owns the applied theme and the sign-out, so those two are events;
 * preferences and push are reads and writes this page owns. The password is
 * stretched to a login key in the browser with the same `deriveLoginKey`
 * recipe as login (ADR-0001), so the API never sees a password.
 */

const invalidTimeZoneMessage =
  'منطقه‌ی زمانی معتبر نیست؛ مثل Asia/Tehran وارد کنید.'

const PASSWORD_TOO_SHORT = 'گذرواژه باید حداقل ۱۲ نویسه باشد.'

export const DisplayPreferencesValidation = Validation.make({
  timeZone: {
    required: invalidTimeZoneMessage,
    rules: [Validation.Rule.fromSchema(TimeZone, invalidTimeZoneMessage)],
  },
})

export const PasswordValidation = Validation.make({
  currentPassword: {
    value: Schema.Redacted(Schema.String),
    required: 'گذرواژه‌ی فعلی را وارد کنید.',
  },
  newPassword: {
    value: Schema.Redacted(Schema.String),
    required: PASSWORD_TOO_SHORT,
    rules: [
      [
        password => Redacted.value(password).length >= PASSWORD_MIN_LENGTH,
        PASSWORD_TOO_SHORT,
      ],
    ],
  },
  confirmPassword: {
    value: Schema.Redacted(Schema.String),
    required: 'گذرواژه‌ی تازه و تکرار آن یکسان نیست.',
    rules: [
      [
        (confirm, values) => Equal.equals(confirm, values.newPassword),
        'گذرواژه‌ی تازه و تکرار آن یکسان نیست.',
      ],
    ],
  },
})

type PasswordFormState = ReturnType<typeof PasswordValidation.init>

const fieldError = (field: Validation.Field<unknown>): string | undefined =>
  'errors' in field ? field.errors[0] : undefined

type FieldState = {
  invalid?: boolean
  error?: string
}

/** `invalid` and `error` for `textField`, absent values omitted. */
const fieldProps = (field: Validation.Field<unknown>) => {
  const { invalid } = fieldValidationProps(field)
  const error = fieldError(field)
  const props: FieldState = {}

  if (invalid !== undefined) {
    props.invalid = invalid
  }

  if (error !== undefined) {
    props.error = error
  }

  return props
}

const emptyPasswordForm = (): PasswordFormState =>
  PasswordValidation.init({
    currentPassword: Redacted.make(''),
    newPassword: Redacted.make(''),
    confirmPassword: Redacted.make(''),
  })

const SettingsProps = Schema.Struct({
  /** The signed-in email: the salt both login keys are derived with. */
  email: Schema.String,
  themeChoice: ThemeChoice,
  mode: ThemeMode,
})

export type SettingsProps = typeof SettingsProps.Type

const SettingsModel = Schema.Struct({
  displayForm: DisplayPreferencesValidation.State,
  weekStart: WeekStart,
  digits: Digits,
  source: PreferencesSource,
  isZoneOpen: Schema.Boolean,
  isWeekStartOpen: Schema.Boolean,
  isDigitsOpen: Schema.Boolean,
  isSaving: Schema.Boolean,
  hasSaved: Schema.Boolean,
  maybeDisplayError: Schema.Option(Schema.String),
  passwordForm: PasswordValidation.State,
  isChangingPassword: Schema.Boolean,
  hasChangedPassword: Schema.Boolean,
  maybePasswordError: Schema.Option(Schema.String),
})

export type SettingsModel = typeof SettingsModel.Type

export const SettingsMessage = UiSchema.TaggedEnum({
  PickedTheme: { choice: ThemeChoice },
  PickedMode: { mode: ThemeMode },
  LoadedPreferences: { preferences: Preferences },
  FailedLoadPreferences: { message: Schema.String },
  UpdatedTimeZone: { value: Schema.String },
  ToggledTimeZoneList: { open: Schema.Boolean },
  PickedWeekStart: { weekStart: WeekStart },
  RequestedOpenWeekStart: {},
  RequestedCloseWeekStart: {},
  PickedDigits: { digits: Digits },
  RequestedOpenDigits: {},
  RequestedCloseDigits: {},
  SubmittedDisplayPreferences: {},
  SavedPreferences: { preferences: Preferences },
  FailedSavePreferences: { message: Schema.String },
  ClickedRefreshPreferences: {},
  RefreshedPreferences: {},
  UpdatedCurrentPassword: { value: Schema.Redacted(Schema.String) },
  UpdatedNewPassword: { value: Schema.Redacted(Schema.String) },
  UpdatedConfirmPassword: { value: Schema.Redacted(Schema.String) },
  SubmittedPassword: {},
  SucceededChangePassword: {},
  FailedChangePassword: { message: Schema.String },
  ClickedSignOut: {},
  ClickedEnablePush: {},
  ClickedDisablePush: {},
  ClickedRefreshPush: {},
  CompletedPushAction: {},
})

export type SettingsMessage = typeof SettingsMessage.Type

export const SettingsEvents = UiSchema.TaggedEnum({
  PickedTheme: { choice: ThemeChoice },
  PickedMode: { mode: ThemeMode },
  RequestedSignOut: {},
  SavedPassword: {},
  FailedPassword: { message: Schema.String },
})

export type SettingsEvents = typeof SettingsEvents.Type

/** Writes the changed display fields; the server answers with the full row. */
export class SavePreferences extends Command.Service<SavePreferences>()(
  'preferences/SavePreferences',
  {
    args: { patch: PreferencesPatch },
    success: SettingsMessage,
    writes: success =>
      Predicate.isTagged(success, 'SavedPreferences')
        ? [PreferencesQuery.set({}, success.preferences)]
        : [],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preferences = yield* PreferencesService

      return ({ patch }: { readonly patch: PreferencesPatch }) =>
        preferences.patch(patch).pipe(
          Effect.map(result =>
            result.ok
              ? SettingsMessage.SavedPreferences({
                  preferences: result.value,
                })
              : SettingsMessage.FailedSavePreferences({
                  message: authErrorMessage(result.error.code),
                }),
          ),
        )
    }),
  )
}

/** Refetches the authoritative row after a manual refresh. */
export class RefreshPreferences extends Command.Service<RefreshPreferences>()(
  'preferences/RefreshPreferences',
  {
    success: SettingsMessage,
    invalidates: () => [PreferencesQuery],
  },
) {
  static readonly layer = this.toLayer(() =>
    Effect.succeed(SettingsMessage.RefreshedPreferences()),
  )
}

/**
 * Derives both login keys in the browser and sends only the verifiers.
 *
 * The passwords stay `Redacted` in the args, so a Command span (and the dev
 * tracer) never carries them; the email arrives with them from the page.
 */
export class ChangePassword extends Command.Service<ChangePassword>()(
  'settings/ChangePassword',
  {
    args: {
      email: Schema.String,
      currentPassword: Schema.Redacted(Schema.String),
      newPassword: Schema.Redacted(Schema.String),
    },
    success: SettingsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const credentials = yield* CredentialDeriver

      return ({
        email,
        currentPassword,
        newPassword,
      }: {
        readonly email: string
        readonly currentPassword: Redacted.Redacted<string>
        readonly newPassword: Redacted.Redacted<string>
      }) =>
        Effect.gen(function* () {
          const maybeEmail = Schema.decodeOption(Email)(email)

          if (Option.isNone(maybeEmail)) {
            return SettingsMessage.FailedChangePassword({
              message: authErrorMessage('BadRequest'),
            })
          }

          const maybeCurrentKey = yield* Effect.option(
            credentials.derive(
              Redacted.value(currentPassword),
              maybeEmail.value,
            ),
          )

          const maybeNewKey = yield* Effect.option(
            credentials.derive(Redacted.value(newPassword), maybeEmail.value),
          )

          if (Option.isNone(maybeCurrentKey) || Option.isNone(maybeNewKey)) {
            return SettingsMessage.FailedChangePassword({
              message: authErrorMessage('InternalError'),
            })
          }

          const result = yield* authApi.changePassword({
            currentLoginKey: maybeCurrentKey.value,
            newLoginKey: maybeNewKey.value,
          })

          return result.ok
            ? SettingsMessage.SucceededChangePassword()
            : SettingsMessage.FailedChangePassword({
                message: authErrorMessage(result.error.code),
              })
        })
    }),
  )
}

export class EnableNotifications extends Command.Service<EnableNotifications>()(
  'settings/EnableNotifications',
  { success: SettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const push = yield* PushService

      return () =>
        push.enable.pipe(Effect.as(SettingsMessage.CompletedPushAction()))
    }),
  )
}

export class DisableNotifications extends Command.Service<DisableNotifications>()(
  'settings/DisableNotifications',
  { success: SettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const push = yield* PushService

      return () =>
        push.disable.pipe(Effect.as(SettingsMessage.CompletedPushAction()))
    }),
  )
}

export class RefreshPushState extends Command.Service<RefreshPushState>()(
  'settings/RefreshPushState',
  { success: SettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const push = yield* PushService

      return () =>
        push.refresh.pipe(Effect.as(SettingsMessage.CompletedPushAction()))
    }),
  )
}

const ModeRadioGroup = makeRadioGroup({ value: ThemeMode })
const WeekStartSelect = makeSelect({ value: WeekStart })
const DigitsSelect = makeSelect({ value: Digits })

const MODE_ITEMS = [
  { value: 'light', label: 'روشن' },
  { value: 'dark', label: 'تیره' },
  { value: 'system', label: 'سیستم' },
] satisfies ReadonlyArray<{ readonly value: ThemeMode; readonly label: string }>

const WEEK_START_OPTIONS = [
  { value: 'saturday', label: 'شنبه' },
  { value: 'sunday', label: 'یکشنبه' },
  { value: 'monday', label: 'دوشنبه' },
] satisfies ReadonlyArray<{ readonly value: WeekStart; readonly label: string }>

const DIGITS_OPTIONS = [
  { value: 'persian', label: 'فارسی (۱۲۳)' },
  { value: 'latin', label: 'لاتین (123)' },
] satisfies ReadonlyArray<{ readonly value: Digits; readonly label: string }>

const TIME_ZONE_SUGGESTIONS: ReadonlyArray<string> = [
  'Asia/Tehran',
  'Asia/Dubai',
  'Asia/Istanbul',
  'Asia/Kabul',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'America/New_York',
  'America/Los_Angeles',
  'Australia/Sydney',
  'UTC',
]

// Offer common zones first and search the browser's IANA data offline.
// Autocomplete keeps free text (including valid aliases) on dismissal.
const ZONE_ITEMS = [
  ...new Set([
    ...TIME_ZONE_SUGGESTIONS,
    ...(Intl.supportedValuesOf?.('timeZone') ?? []),
  ]),
].map(value => ({ value, label: value }))

const timeZoneField = (
  h: Html.H<SettingsMessage>,
  model: SettingsModel,
  validation: Validation.Field<unknown>,
) => {
  const value = model.displayForm.values.timeZone
  const { invalid, error } = fieldProps(validation)

  return Field(h, {
    key: 'settings-timezone',
    props: {
      id: 'settings-timezone',
      filled: value !== '',
      invalid,
      disabled: model.isSaving,
    },
    view: field =>
      Autocomplete(h, {
        key: 'zone-suggestions',
        props: {
          ...popupPlacement,
          open: model.isZoneOpen,
          items: ZONE_ITEMS,
          value,
          name: 'timeZone',
          disabled: field.disabled,
          openOnInputClick: true,
          filter: ZONE_ITEMS.some(item => item.value === value)
            ? 'none'
            : 'contains',
          limit: 32,
        },
        onEmit: {
          RequestedOpen: () =>
            SettingsMessage.ToggledTimeZoneList({ open: true }),
          RequestedClose: () =>
            SettingsMessage.ToggledTimeZoneList({ open: false }),
          Updated: ({ value }) => SettingsMessage.UpdatedTimeZone({ value }),
          Highlighted: () => undefined,
          Settled: () => undefined,
        },
        view: zone =>
          field.root(h.div.class('form-field grid min-w-0 gap-1.5')).children(
            field
              .label(h.label.class('text-sm font-medium text-base-content/70'))
              .children('منطقه‌ی زمانی (IANA)'),
            zone
              .inputGroup(h.div.class('relative'))
              .children(
                zone
                  .input(field.control(h.input))
                  .attr('dir', 'ltr')
                  .attr('autocomplete', 'off')
                  .attr('spellcheck', 'false')
                  .attr('placeholder', 'Asia/Tehran')
                  .class('field-input min-h-11 ps-11'),
                zone
                  .trigger(
                    h.button
                      .attr('aria-label', 'پیشنهادهای منطقه‌ی زمانی')
                      .class(
                        'absolute end-0 inset-y-0 grid w-11 cursor-pointer place-items-center rounded-e-xl text-base-content/70 hover:text-primary',
                      ),
                  )
                  .children(
                    zone.icon(h.span).children(chevronDownIcon(h, 'size-4')),
                  ),
              ),
            zone.positioner(h.div).children(
              zone.popup(h.div.class('select-panel zone-suggestions')).children(
                zone
                  .empty(h.div)
                  .children(
                    h.p
                      .class('listbox-empty')
                      .children(
                        'پیشنهادی پیدا نشد. می‌توانید نام کامل منطقه را وارد کنید.',
                      ),
                  ),
                zone.list(h.div).children(
                  zone.items.map(item =>
                    zone
                      .item({
                        element: h.div.attr('dir', 'ltr'),
                        value: item.value,
                      })
                      .class('menu-option')
                      .children(
                        h.span
                          .attr('dir', 'ltr')
                          .class('min-w-0 flex-1 text-start wrap-anywhere')
                          .children(item.label),
                        item.value === value
                          ? checkIcon(h, 'size-4 text-primary')
                          : undefined,
                      ),
                  ),
                ),
              ),
            ),
            field
              .error(h.span.class('text-xs leading-6 text-error'))
              ?.children(error),
          ),
      }),
  })
}

const SOURCE_COPY: Readonly<
  Record<
    PreferencesSource,
    Readonly<{ label: string; badgeClass: string; hint: string }>
  >
> = {
  Default: {
    label: 'مقادیر پیش‌فرض',
    badgeClass: 'badge-ghost',
    hint: 'هنوز تنظیمات ذخیره‌شده‌ای از سرور خوانده نشده است.',
  },
  Cache: {
    label: 'از حافظه‌ی محلی',
    badgeClass: 'badge-warning',
    hint: 'آخرین مقدار تأییدشده روی همین دستگاه نمایش داده می‌شود؛ با اتصال، سرور آن را تازه می‌کند.',
  },
  Server: {
    label: 'همگام با سرور',
    badgeClass: 'badge-success',
    hint: 'این مقدار آخرین پاسخ سرور است و روی همه‌ی دستگاه‌ها یکی می‌شود.',
  },
}

const defaultDisplayFields = (): DisplayFields =>
  DisplayFields.make({
    timeZone: DEFAULT_TIME_ZONE,
    weekStart: DEFAULT_WEEK_START,
    digits: DEFAULT_DIGITS,
  })

/**
 * The last server-confirmed display fields, or the product defaults while the
 * first read is still in flight. Only the fields a save actually changed go in
 * the PATCH, so an unconfirmed draft never overwrites a field (ADR-0002).
 */
const confirmedDisplayFields = (
  result: AsyncResult.AsyncResult<Preferences, string>,
): DisplayFields =>
  AsyncResult.isSuccess(result)
    ? displayFieldsOf(result.value)
    : defaultDisplayFields()

const MODE_ICONS: Readonly<
  Record<ThemeMode, <M>(h: Html.H<M>, className: string) => View.Content<M>>
> = {
  light: sunIcon,
  dark: moonIcon,
  system: monitorIcon,
}

// Keep feedback in the section's help area so a reply never pushes the
// save button away from the pointer. The minimum grows for wrapped copy.
const settingsMessage = <M>(
  h: Html.H<M>,
  message: {
    hint: string
    error: string | undefined
    success: string | undefined
  },
) => {
  const { hint, error, success } = message

  const tone = error
    ? 'text-error'
    : success
      ? 'text-success'
      : 'text-base-content/70'

  return h.p
    .attr('role', error ? 'alert' : 'status')
    .class(`m-0 min-h-12 text-[0.8125rem] leading-6 ${tone}`)
    .children(error ?? success ?? hint)
}

const sourceBadge = <M>(
  h: Html.H<M>,
  source: PreferencesSource,
  title: string,
) => {
  const copy = SOURCE_COPY[source]

  return h.div
    .class('flex flex-wrap items-center justify-between gap-2')
    .children(
      h.h2
        .attr('id', 'settings-display-title')
        .class('m-0 text-lg font-bold')
        .children(title),
      h.span
        .class(`badge badge-sm min-w-28 justify-center ${copy.badgeClass}`)
        .children(copy.label),
    )
}

const sectionLinks = [
  { href: '#settings-theme-title', label: 'ظاهر', icon: sunIcon },
  {
    href: '#settings-display-title',
    label: 'نمایش و تقویم',
    icon: calendarIcon,
  },
  { href: '#settings-password-title', label: 'گذرواژه', icon: lockIcon },
  { href: '#settings-push-title', label: 'اعلان‌ها', icon: remindersIcon },
]

const settingsSections = (h: Html.H<SettingsMessage>) =>
  h.nav
    .attr('aria-label', 'بخش‌های تنظیمات')
    .class(
      'grid grid-cols-2 gap-1 rounded-2xl bg-primary/5 p-1 sm:grid-cols-4 xl:sticky xl:top-8 xl:row-span-6 xl:grid-cols-1 xl:content-start xl:bg-transparent xl:p-0',
    )
    .children(
      sectionLinks.map(section =>
        h.a
          .key(section.href)
          .attr('href', section.href)
          .class(
            'flex min-h-11 items-center justify-center gap-2 rounded-xl text-sm font-medium hover:bg-primary/10 hover:text-primary xl:justify-start xl:px-3',
          )
          .children(section.icon(h, 'size-4 text-primary'), section.label),
      ),
    )

const SettingsPageDef = Html.component({
  name: 'SettingsPage',
  props: SettingsProps,
  model: SettingsModel,
  message: SettingsMessage,
  events: SettingsEvents,
  restore: false,
  queries: {
    preferences: {
      query: PreferencesQuery,
      args: () => ({}),
      onChange: result =>
        AsyncResult.match(result, {
          onInitial: () => undefined,
          onFailure: () =>
            SettingsMessage.FailedLoadPreferences({
              message:
                'تنظیمات حساب بارگیری نشد. تغییر ظاهر روی این دستگاه ممکن است.',
            }),
          onSuccess: ({ value }) =>
            SettingsMessage.LoadedPreferences({ preferences: value }),
        }),
    },
    push: {
      query: PushQuery,
      args: () => ({}),
    },
  },
}).make({
  init: () => ({
    displayForm: DisplayPreferencesValidation.init({
      timeZone: DEFAULT_TIME_ZONE,
    }),
    weekStart: DEFAULT_WEEK_START,
    digits: DEFAULT_DIGITS,
    source: 'Default',
    isZoneOpen: false,
    isWeekStartOpen: false,
    isDigitsOpen: false,
    isSaving: false,
    hasSaved: false,
    maybeDisplayError: Option.none(),
    passwordForm: emptyPasswordForm(),
    isChangingPassword: false,
    hasChangedPassword: false,
    maybePasswordError: Option.none(),
  }),

  update: {
    PickedTheme: ($, { choice }) =>
      $.emit(SettingsEvents.PickedTheme({ choice })),

    PickedMode: ($, { mode }) => $.emit(SettingsEvents.PickedMode({ mode })),

    LoadedPreferences: ($, { preferences }) =>
      $.evolve({
        displayForm: DisplayPreferencesValidation.init({
          timeZone: preferences.timeZone,
        }),
        weekStart: preferences.weekStart,
        digits: preferences.digits,
        source: 'Server',
        isSaving: false,
        maybeDisplayError: Option.none(),
      }),

    FailedLoadPreferences: ($, { message }) =>
      $.evolve({ maybeDisplayError: Option.some(message) }),

    ToggledTimeZoneList: ($, { open }) => $.evolve({ isZoneOpen: open }),

    UpdatedTimeZone: ($, { value }) =>
      $.evolve({
        displayForm: DisplayPreferencesValidation.change(
          $.model.displayForm,
          'timeZone',
          value,
        ),
        hasSaved: false,
        maybeDisplayError: Option.none(),
      }),

    RequestedOpenWeekStart: $ => $.evolve({ isWeekStartOpen: true }),
    RequestedCloseWeekStart: $ => $.evolve({ isWeekStartOpen: false }),

    PickedWeekStart: ($, { weekStart }) =>
      $.evolve({
        weekStart,
        isWeekStartOpen: false,
        hasSaved: false,
        maybeDisplayError: Option.none(),
      }),

    RequestedOpenDigits: $ => $.evolve({ isDigitsOpen: true }),
    RequestedCloseDigits: $ => $.evolve({ isDigitsOpen: false }),

    PickedDigits: ($, { digits }) =>
      $.evolve({
        digits,
        isDigitsOpen: false,
        hasSaved: false,
        maybeDisplayError: Option.none(),
      }),

    SubmittedDisplayPreferences: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      const timeZone = $.model.displayForm.values.timeZone.trim()

      const trimmed =
        timeZone === $.model.displayForm.values.timeZone
          ? $.model.displayForm
          : DisplayPreferencesValidation.change(
              $.model.displayForm,
              'timeZone',
              timeZone,
            )

      const form = DisplayPreferencesValidation.submit(trimmed)
      const validated = DisplayPreferencesValidation.validate(form)

      if (validated.invalid) {
        return $.evolve({
          displayForm: form,
          hasSaved: false,
          maybeDisplayError: Option.none(),
        })
      }

      const patch = changedDisplayFields(
        confirmedDisplayFields($.queries.preferences),
        {
          timeZone: form.values.timeZone,
          weekStart: $.model.weekStart,
          digits: $.model.digits,
        },
      )

      return $.evolve({
        displayForm: form,
        isSaving: true,
        hasSaved: false,
        maybeDisplayError: Option.none(),
      }).run(SavePreferences.make({ patch }))
    },

    SavedPreferences: ($, { preferences }) =>
      $.evolve({
        displayForm: DisplayPreferencesValidation.init({
          timeZone: preferences.timeZone,
        }),
        weekStart: preferences.weekStart,
        digits: preferences.digits,
        source: 'Server',
        isSaving: false,
        hasSaved: true,
        maybeDisplayError: Option.none(),
      }),

    FailedSavePreferences: ($, { message }) =>
      $.evolve({
        isSaving: false,
        hasSaved: false,
        maybeDisplayError: Option.some(message),
      }),

    ClickedRefreshPreferences: $ =>
      $.model.isSaving ? $.model : $.run(RefreshPreferences.make()),

    RefreshedPreferences: $ => $.model,

    UpdatedCurrentPassword: ($, { value }) =>
      $.evolve({
        passwordForm: PasswordValidation.change(
          $.model.passwordForm,
          'currentPassword',
          value,
        ),
      }),

    UpdatedNewPassword: ($, { value }) =>
      $.evolve({
        passwordForm: PasswordValidation.change(
          $.model.passwordForm,
          'newPassword',
          value,
        ),
      }),

    UpdatedConfirmPassword: ($, { value }) =>
      $.evolve({
        passwordForm: PasswordValidation.change(
          $.model.passwordForm,
          'confirmPassword',
          value,
        ),
      }),

    SubmittedPassword: $ => {
      if ($.model.isChangingPassword) {
        return $.model
      }

      const form = PasswordValidation.submit($.model.passwordForm)
      const validated = PasswordValidation.validate(form)

      if (validated.invalid) {
        return $.evolve({ passwordForm: form })
      }

      return $.evolve({
        passwordForm: form,
        isChangingPassword: true,
        hasChangedPassword: false,
        maybePasswordError: Option.none(),
      }).run(
        ChangePassword.make({
          email: $.props.email,
          currentPassword: form.values.currentPassword,
          newPassword: form.values.newPassword,
        }),
      )
    },

    SucceededChangePassword: $ =>
      $.evolve({
        passwordForm: emptyPasswordForm(),
        isChangingPassword: false,
        hasChangedPassword: true,
        maybePasswordError: Option.none(),
      }).emit(SettingsEvents.SavedPassword()),

    FailedChangePassword: ($, { message }) =>
      $.evolve({
        isChangingPassword: false,
        hasChangedPassword: false,
        maybePasswordError: Option.some(message),
      }).emit(SettingsEvents.FailedPassword({ message })),

    ClickedSignOut: $ => $.emit(SettingsEvents.RequestedSignOut()),

    ClickedEnablePush: $ => $.run(EnableNotifications.make()),
    ClickedDisablePush: $ => $.run(DisableNotifications.make()),
    ClickedRefreshPush: $ => $.run(RefreshPushState.make()),
    CompletedPushAction: $ => $.model,
  },

  head: () => [Head.title('تنظیمات | تالی')],

  view: (h, model) => {
    const source = SOURCE_COPY[model.source]

    const validatedDisplay = DisplayPreferencesValidation.validate(
      model.displayForm,
    )

    const timeZone = validatedDisplay.fields.timeZone
    const validatedPassword = PasswordValidation.validate(model.passwordForm)
    const currentPassword = validatedPassword.fields.currentPassword
    const newPassword = validatedPassword.fields.newPassword
    const confirmPassword = validatedPassword.fields.confirmPassword

    return h.div
      .class(
        'settings-page page-wrap grid max-w-5xl grid-cols-1 items-start gap-5 xl:grid-cols-[12rem_minmax(0,1fr)] xl:[&>header]:col-span-2',
      )
      .children(
        PageHeader(h, {
          title: 'تنظیمات',
          subtitle: 'تنظیمات این دستگاه و حساب شما',
        }),

        settingsSections(h),

        h.section
          .attr('aria-labelledby', 'settings-theme-title')
          .class('panel grid gap-4 p-4 sm:p-6')
          .children(
            h.header
              .class('grid gap-1.5')
              .children(
                h.h2
                  .attr('id', 'settings-theme-title')
                  .class('m-0 text-lg font-bold')
                  .children('ظاهر'),
                h.p
                  .class('m-0 text-sm leading-7 text-base-content/70')
                  .children('این انتخاب فقط روی همین دستگاه ذخیره می‌شود.'),
              ),
            ModeRadioGroup(h, {
              key: 'settings-mode',
              props: {
                value:
                  h.props.themeChoice === 'auto'
                    ? h.props.mode
                    : h.props.themeChoice === HOUSE_DARK
                      ? 'dark'
                      : 'light',
                items: MODE_ITEMS.map(item => ({ value: item.value })),
                name: 'theme-mode',
              },
              onEmit: {
                Picked: ({ value }) =>
                  value === 'system'
                    ? SettingsMessage.PickedMode({ mode: value })
                    : SettingsMessage.PickedTheme({
                        choice: value === 'dark' ? HOUSE_DARK : HOUSE_LIGHT,
                      }),
              },
              view: group =>
                group
                  .root(
                    h.div
                      .attr('aria-labelledby', 'settings-theme-title')
                      .class(
                        'grid grid-cols-3 gap-2 @max-[16rem]/page:grid-cols-1 sm:gap-4',
                      ),
                  )
                  .children(
                    MODE_ITEMS.map(item =>
                      group
                        .radio({ element: h.button, value: item.value })
                        .class(
                          'grid min-w-0 cursor-pointer gap-2 rounded-2xl border border-base-300 p-1.5 hover:border-primary data-checked:border-primary data-checked:bg-primary/5 data-checked:ring-1 data-checked:ring-primary sm:p-2.5',
                        )
                        .children(
                          h.span
                            .attr('aria-hidden', 'true')
                            .attr('data-preview', item.value)
                            .class('theme-sample'),
                          h.span
                            .class(
                              'flex flex-wrap items-center justify-center gap-1 text-sm font-semibold',
                            )
                            .children(
                              MODE_ICONS[item.value](h, 'size-4'),
                              item.label,
                            ),
                        ),
                    ),
                  ),
            }),
          ),

        h.section
          .attr('aria-labelledby', 'settings-display-title')
          .class('panel grid gap-4 p-4 sm:p-6')
          .children(
            Form(h, {
              key: 'settings-display',
              onEmit: {
                Submitted: () => SettingsMessage.SubmittedDisplayPreferences(),
              },
              view: form =>
                form.root(h.form.class('grid gap-3')).children(
                  Fieldset(h, {
                    props: { disabled: model.isSaving },
                    view: fieldset =>
                      fieldset.root(h.fieldset.class('grid gap-4')).children(
                        fieldset
                          .legend(h.header.class('grid gap-1.5'))
                          .children(
                            sourceBadge(h, model.source, 'نمایش'),
                            h.p
                              .class(
                                'm-0 text-sm leading-7 text-base-content/70',
                              )
                              .children(
                                'تقویم شمسی، شروع هفته و شکل اعداد را اینجا تغییر دهید.',
                              ),
                            settingsMessage(h, {
                              hint: AsyncResult.isInitial(h.queries.preferences)
                                ? 'در حال خواندن تنظیمات…'
                                : source.hint,
                              error: Option.getOrUndefined(
                                model.maybeDisplayError,
                              ),
                              success: model.hasSaved
                                ? 'تنظیمات نمایش ذخیره شد.'
                                : undefined,
                            }),
                          ),
                        timeZoneField(h, model, timeZone),
                        WeekStartSelect(h, {
                          key: 'settings-week-start',
                          props: {
                            ...selectPlacement,
                            open: model.isWeekStartOpen,
                            id: 'settings-week-start',
                            value: model.weekStart,
                            items: WEEK_START_OPTIONS,
                            disabled: fieldset.disabled,
                          },
                          onEmit: {
                            RequestedOpen: () =>
                              SettingsMessage.RequestedOpenWeekStart(),
                            RequestedClose: () =>
                              SettingsMessage.RequestedCloseWeekStart(),
                            Picked: ({ value }) =>
                              Option.match(
                                Schema.decodeUnknownOption(WeekStart)(value),
                                {
                                  onNone: () => undefined,
                                  onSome: weekStart =>
                                    SettingsMessage.PickedWeekStart({
                                      weekStart,
                                    }),
                                },
                              ),
                            Settled: () => undefined,
                          },
                          view: select =>
                            h.div.class('grid gap-1.5').children(
                              select
                                .label(h.div)
                                .class(
                                  'text-sm font-medium text-base-content/70',
                                )
                                .children('شروع هفته'),
                              select
                                .trigger(
                                  h.button
                                    .attr('type', 'button')
                                    .class('listbox-trigger w-full'),
                                )
                                .children(
                                  select.value(h.span),
                                  select
                                    .icon(h.span)
                                    .children(chevronDownIcon(h, 'size-4')),
                                ),
                              select.positioner(h.div).children(
                                select
                                  .popup(h.div)
                                  .class('select-panel')
                                  .children(
                                    WEEK_START_OPTIONS.map(item =>
                                      select
                                        .item({
                                          element: h.div,
                                          value: item.value,
                                        })
                                        .class('menu-option')
                                        .children(
                                          select
                                            .itemText(h.div)
                                            .children(item.label),
                                          select
                                            .itemIndicator({
                                              element: h.span,
                                              value: item.value,
                                            })
                                            ?.children(checkIcon(h, 'size-4')),
                                        ),
                                    ),
                                  ),
                              ),
                            ),
                        }),
                        DigitsSelect(h, {
                          key: 'settings-digits',
                          props: {
                            ...selectPlacement,
                            open: model.isDigitsOpen,
                            id: 'settings-digits',
                            value: model.digits,
                            items: DIGITS_OPTIONS,
                            disabled: fieldset.disabled,
                          },
                          onEmit: {
                            RequestedOpen: () =>
                              SettingsMessage.RequestedOpenDigits(),
                            RequestedClose: () =>
                              SettingsMessage.RequestedCloseDigits(),
                            Picked: ({ value }) =>
                              Option.match(
                                Schema.decodeUnknownOption(Digits)(value),
                                {
                                  onNone: () => undefined,
                                  onSome: digits =>
                                    SettingsMessage.PickedDigits({ digits }),
                                },
                              ),
                            Settled: () => undefined,
                          },
                          view: select =>
                            h.div.class('grid gap-1.5').children(
                              select
                                .label(h.div)
                                .class(
                                  'text-sm font-medium text-base-content/70',
                                )
                                .children('شکل اعداد'),
                              select
                                .trigger(
                                  h.button
                                    .attr('type', 'button')
                                    .class('listbox-trigger w-full'),
                                )
                                .children(
                                  select.value(h.span),
                                  select
                                    .icon(h.span)
                                    .children(chevronDownIcon(h, 'size-4')),
                                ),
                              select.positioner(h.div).children(
                                select
                                  .popup(h.div)
                                  .class('select-panel')
                                  .children(
                                    DIGITS_OPTIONS.map(item =>
                                      select
                                        .item({
                                          element: h.div,
                                          value: item.value,
                                        })
                                        .class('menu-option')
                                        .children(
                                          select
                                            .itemText(h.div)
                                            .children(item.label),
                                          select
                                            .itemIndicator({
                                              element: h.span,
                                              value: item.value,
                                            })
                                            ?.children(checkIcon(h, 'size-4')),
                                        ),
                                    ),
                                  ),
                              ),
                            ),
                        }),
                        h.div.class('flex flex-wrap gap-2').children(
                          actionButton(h, {
                            type: 'submit',
                            loading: model.isSaving,
                            class: 'min-h-11 max-sm:flex-1',
                          }).children('ذخیره‌ی تنظیمات نمایش'),
                          actionButton(h, {
                            variant: 'ghost',
                            class: 'min-h-11',
                            disabled: model.isSaving,
                            onClick:
                              SettingsMessage.ClickedRefreshPreferences(),
                          }).children('تازه‌سازی'),
                        ),
                      ),
                  }),
                ),
            }),
          ),

        Form(h, {
          key: 'settings-password',
          onEmit: {
            Submitted: () => SettingsMessage.SubmittedPassword(),
          },
          view: form =>
            form
              .root(
                h.form
                  .attr('aria-labelledby', 'settings-password-title')
                  .class('panel grid grid-cols-1 gap-4 p-4 sm:p-6'),
              )
              .children(
                Fieldset(h, {
                  props: { disabled: model.isChangingPassword },
                  view: fieldset =>
                    fieldset
                      .root(h.fieldset.class('grid grid-cols-1 gap-2'))
                      .children(
                        fieldset
                          .legend(h.header.class('grid gap-1.5'))
                          .children(
                            h.h2
                              .attr('id', 'settings-password-title')
                              .class('m-0 text-lg font-bold')
                              .children('گذرواژه'),
                            settingsMessage(h, {
                              hint: 'گذرواژه فقط در همین مرورگر به کلید ورود تبدیل می‌شود و به سرور نمی‌رسد.',
                              error: Option.getOrUndefined(
                                model.maybePasswordError,
                              ),
                              success: model.hasChangedPassword
                                ? 'گذرواژه تغییر کرد.'
                                : undefined,
                            }),
                          ),
                        textField(h, {
                          key: 'settings-current',
                          id: 'settings-current',
                          label: 'گذرواژه‌ی فعلی',
                          type: 'password',
                          autoComplete: 'current-password',
                          value: Redacted.value(
                            model.passwordForm.values.currentPassword,
                          ),
                          ...fieldProps(currentPassword),
                          onUpdate: value =>
                            SettingsMessage.UpdatedCurrentPassword({
                              value: Redacted.make(value),
                            }),
                        }),
                        textField(h, {
                          key: 'settings-new',
                          id: 'settings-new',
                          label: 'گذرواژه‌ی تازه',
                          hint: 'حداقل ۱۲ نویسه',
                          type: 'password',
                          autoComplete: 'new-password',
                          value: Redacted.value(
                            model.passwordForm.values.newPassword,
                          ),
                          ...fieldProps(newPassword),
                          onUpdate: value =>
                            SettingsMessage.UpdatedNewPassword({
                              value: Redacted.make(value),
                            }),
                        }),
                        textField(h, {
                          key: 'settings-confirm',
                          id: 'settings-confirm',
                          label: 'تکرار گذرواژه‌ی تازه',
                          type: 'password',
                          autoComplete: 'new-password',
                          value: Redacted.value(
                            model.passwordForm.values.confirmPassword,
                          ),
                          ...fieldProps(confirmPassword),
                          onUpdate: value =>
                            SettingsMessage.UpdatedConfirmPassword({
                              value: Redacted.make(value),
                            }),
                        }),
                        actionButton(h, {
                          type: 'submit',
                          loading: model.isChangingPassword,
                          class: 'w-full sm:w-fit',
                        }).children('تغییر گذرواژه'),
                      ),
                }),
              ),
        }),

        h.section
          .attr('aria-labelledby', 'settings-push-title')
          .class('panel grid gap-4 p-4 sm:p-6')
          .children(
            h.header
              .class('grid gap-1.5')
              .children(
                h.h2
                  .attr('id', 'settings-push-title')
                  .class('m-0 text-lg font-bold')
                  .children('وضعیت اعلان‌ها'),
                h.p
                  .class('m-0 text-sm leading-7 text-base-content/70')
                  .children(
                    'برای دریافت یادآورها روی این دستگاه، اعلان‌ها را فعال کنید.',
                  ),
              ),
            h.a
              .attr('href', AppRoute.PushHealth.href())
              .class('w-fit text-sm font-medium text-primary hover:underline')
              .children('بررسی آمادگی دستگاه'),
            AsyncResult.match(h.queries.push, {
              onInitial: () =>
                h.p
                  .class(
                    'm-0 flex min-h-[15rem] sm:min-h-[12rem] items-start gap-2 text-sm leading-7 text-base-content/70',
                  )
                  .children(
                    h.span.class('spinner spinner-sm'),
                    'در حال خواندن وضعیت اعلان‌ها…',
                  ),
              onFailure: () =>
                h.p
                  .class(
                    'm-0 min-h-[15rem] sm:min-h-[12rem] text-sm leading-7 text-base-content/70',
                  )
                  .children('وضعیت اعلان‌ها خوانده نشد.'),
              onSuccess: ({ value }) => {
                const isSubscribed = Option.isSome(value.subscription)
                const isConfigured = value.publicKey !== ''

                const canEnable =
                  value.isSupported &&
                  value.permission !== 'denied' &&
                  isConfigured &&
                  value.environment.isSecure &&
                  !value.isBusy

                return h.div
                  .class(
                    'grid content-start gap-3 min-h-[15rem] sm:min-h-[12rem]',
                  )
                  .children(
                    PushDiagnosticsRows(h, value),
                    h.div
                      .class('grid grid-cols-1 gap-2 sm:grid-cols-2')
                      .children(
                        actionButton(h, {
                          onClick: SettingsMessage.ClickedEnablePush(),
                          disabled: !canEnable,
                          loading: value.isBusy && !isSubscribed,
                        }).children(
                          isSubscribed
                            ? 'بررسی و ثبت دوباره'
                            : 'فعال‌سازی اعلان‌ها',
                        ),
                        actionButton(h, {
                          variant: 'ghost',
                          onClick: SettingsMessage.ClickedRefreshPush(),
                          disabled: value.isBusy,
                        }).children('تازه‌سازی وضعیت'),
                        isSubscribed
                          ? actionButton(h, {
                              variant: 'ghost',
                              onClick: SettingsMessage.ClickedDisablePush(),
                              disabled: value.isBusy,
                            }).children('لغو اشتراک این دستگاه')
                          : undefined,
                      ),
                  )
              },
            }),
          ),

        h.section
          .class(
            'panel flex flex-wrap items-center justify-between gap-3 p-4 sm:p-6',
          )
          .children(
            h.div
              .class('grid gap-1.5')
              .children(
                h.h2.class('m-0 text-lg font-bold').children('خروج از حساب'),
                h.p
                  .class('m-0 text-sm leading-7 text-base-content/70')
                  .children('نشست این دستگاه پایان می‌یابد.'),
              ),
            actionButton(h, {
              variant: 'ghost',
              onClick: SettingsMessage.ClickedSignOut(),
            }).children(logoutIcon(h, 'size-4'), 'خروج'),
          ),
      )
  },
})

const preferencesLayers = Layer.mergeAll(SavePreferences.layer).pipe(
  Layer.provideMerge(PreferencesService.layer),
)

// `PushService` itself is provided once at mount, so the worker listener and
// the queued-action drain live for the whole session rather than this page.
const pushLayers = Layer.mergeAll(
  PushQuery.layer,
  EnableNotifications.layer,
  DisableNotifications.layer,
  RefreshPushState.layer,
)

export const SettingsPageNoDeps = SettingsPageDef

export const SettingsPage = SettingsPageDef.pipe(
  Component.provide([
    PreferencesQuery.layer,
    RefreshPreferences.layer,
    ChangePassword.layer,
    preferencesLayers,
    pushLayers,
  ]),
)
