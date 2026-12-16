import {
  Cause,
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
import {
  HOUSE_DARK,
  HOUSE_LIGHT,
  ThemeChoice,
  ThemeId,
  ThemeMode,
} from '../theme'
import { actionButton } from '../ui/button'
import { InlineAlert } from '../ui/feedback'
import { textField } from '../ui/field'
import {
  calendarIcon,
  checkIcon,
  chevronDownIcon,
  habitsIcon,
  listsIcon,
  logoutIcon,
  monitorIcon,
  moonIcon,
  notesIcon,
  remindersIcon,
  settingsIcon,
  sparklesIcon,
  sunIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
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

const ThemeChoiceRadioGroup = makeRadioGroup({ value: ThemeId })
const ModeRadioGroup = makeRadioGroup({ value: ThemeMode })
const WeekStartSelect = makeSelect({ value: WeekStart })
const DigitsSelect = makeSelect({ value: Digits })

const HOUSE_THEME_ITEMS = [
  {
    value: HOUSE_LIGHT,
    label: 'تالی روشن',
    swatch: ['#3558b5', '#258777', '#ffffff'],
  },
  {
    value: HOUSE_DARK,
    label: 'تالی تیره',
    swatch: ['#8ba5ff', '#4fd0b4', '#171c27'],
  },
] satisfies ReadonlyArray<{
  readonly value: ThemeId
  readonly label: string
  readonly swatch: ReadonlyArray<string>
}>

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
        .class('m-0 text-[0.95rem] font-semibold')
        .children(title),
      h.span.class(`badge badge-sm ${copy.badgeClass}`).children(copy.label),
    )
}

const sectionLinks = [
  {
    href: AppRoute.Today.href(),
    label: 'امروز',
    description: 'خلاصه‌ی روز',
    icon: calendarIcon,
  },
  {
    href: AppRoute.Lists.href(),
    label: 'فهرست‌ها',
    description: 'دسته‌بندی کارها',
    icon: listsIcon,
  },
  {
    href: AppRoute.Notes.href(),
    label: 'یادداشت‌ها',
    description: 'نوشته‌های خانه',
    icon: notesIcon,
  },
  {
    href: AppRoute.Reminders.href(),
    label: 'یادآورها',
    description: 'یادآوری‌های روزانه',
    icon: remindersIcon,
  },
  {
    href: AppRoute.Habits.href(),
    label: 'عادت‌ها',
    description: 'تکرار و زنجیره',
    icon: habitsIcon,
  },
  {
    href: AppRoute.Calendar.href(),
    label: 'تقویم',
    description: 'رویدادها و برنامه',
    icon: calendarIcon,
  },
  {
    href: AppRoute.Capture.href(),
    label: 'کپچر',
    description: 'ثبت سریع',
    icon: sparklesIcon,
  },
  {
    href: AppRoute.PushHealth.href(),
    label: 'وضعیت اعلان‌ها',
    description: 'آمادگی دستگاه',
    icon: settingsIcon,
  },
]

const settingsSections = (h: Html.H<SettingsMessage>) =>
  h.section
    .attr('aria-label', 'بخش‌های خانه')
    .class('grid gap-2.5')
    .children(
      h.h2
        .class('m-0 px-1 text-sm font-medium text-base-content/60')
        .children('بخش‌های خانه'),
      h.div.class('grid grid-cols-2 gap-2.5 sm:grid-cols-3').children(
        sectionLinks.map(section =>
          h.a
            .key(section.href)
            .attr('href', section.href)
            .class(
              'flex items-center gap-3 rounded-2xl border border-base-300/80 bg-base-100 p-3 no-underline shadow-soft transition-colors hover:bg-base-200/40 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-primary/30',
            )
            .children(
              h.span
                .attr('aria-hidden', 'true')
                .class(
                  'grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary',
                )
                .children(section.icon(h, 'size-5')),
              h.span
                .class('grid min-w-0 flex-1 gap-0.5')
                .children(
                  h.span
                    .class('truncate text-sm font-medium')
                    .children(section.label),
                  h.span
                    .class('truncate text-xs text-base-content/60')
                    .children(section.description),
                ),
            ),
        ),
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
          onFailure: failure =>
            SettingsMessage.FailedLoadPreferences({
              message: Option.getOrElse(
                Cause.findErrorOption(failure.cause),
                () => 'خواندن تنظیمات ناموفق بود.',
              ),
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

    return h.div.class('page-wrap grid gap-5').children(
      PageHeader(h, {
        title: 'تنظیمات',
        subtitle: 'بخش‌های خانه و تنظیمات ظاهر، تقویم و امنیت حساب.',
      }),

      settingsSections(h),

      AsyncResult.match(h.queries.preferences, {
        onInitial: () =>
          h.p
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .children(
              h.span.class('spinner spinner-sm'),
              'در حال خواندن تنظیمات…',
            ),
        onFailure: failure =>
          h.p
            .attr('role', 'alert')
            .class('notice notice-error m-0 text-sm leading-7')
            .children(
              Option.getOrElse(
                Cause.findErrorOption(failure.cause),
                () => 'خواندن تنظیمات ناموفق بود.',
              ),
            ),
        onSuccess: () => undefined,
      }),

      h.section
        .attr('aria-labelledby', 'settings-theme-title')
        .class(
          'grid gap-4 rounded-3xl border border-base-300/80 bg-base-100 p-4 shadow-soft sm:p-5',
        )
        .children(
          h.header
            .class('grid gap-1.5')
            .children(
              h.h2
                .attr('id', 'settings-theme-title')
                .class('m-0 text-[0.95rem] font-semibold')
                .children('ظاهر'),
              h.p
                .class('m-0 text-sm leading-7 text-base-content/70')
                .children(
                  'حالت روشن، تیره یا سیستم را انتخاب کنید. این انتخاب فقط روی همین دستگاه ذخیره می‌شود.',
                ),
            ),
          ThemeChoiceRadioGroup(h, {
            key: 'settings-theme',
            props: {
              value:
                h.props.themeChoice === 'auto' ? null : h.props.themeChoice,
              items: HOUSE_THEME_ITEMS.map(item => ({ value: item.value })),
              name: 'theme-choice',
            },
            onEmit: {
              Picked: ({ value }) =>
                SettingsMessage.PickedTheme({ choice: value }),
            },
            view: group =>
              group
                .root(
                  h.div
                    .attr('aria-labelledby', 'settings-theme-title')
                    .class('grid gap-3 sm:grid-cols-2'),
                )
                .children(
                  HOUSE_THEME_ITEMS.map(item =>
                    group
                      .radio({ element: h.button, value: item.value })
                      .class(
                        'panel flex flex-col gap-2 p-3 text-start data-checked:border-primary data-checked:ring-2 data-checked:ring-primary/30',
                      )
                      .children(
                        h.span
                          .class(
                            'flex h-12 items-center gap-1 rounded-xl border border-base-300 p-1',
                          )
                          .children(
                            item.swatch.map(color =>
                              h.span
                                .class('h-full flex-1 rounded-lg')
                                .style({ backgroundColor: color }),
                            ),
                          ),
                        h.span
                          .class('flex items-center justify-between gap-2')
                          .children(
                            h.span
                              .class('text-sm font-medium')
                              .children(item.label),
                            group
                              .indicator({ element: h.span, value: item.value })
                              ?.class('text-primary')
                              .children(checkIcon(h, 'size-4')),
                          ),
                      ),
                  ),
                ),
          }),
          ModeRadioGroup(h, {
            key: 'settings-mode',
            props: {
              value: h.props.mode,
              items: MODE_ITEMS.map(item => ({ value: item.value })),
              name: 'theme-mode',
            },
            onEmit: {
              Picked: ({ value }) =>
                SettingsMessage.PickedMode({ mode: value }),
            },
            view: group =>
              group
                .root(
                  h.div
                    .attr('aria-labelledby', 'settings-theme-title')
                    .class('segmented w-full max-w-md'),
                )
                .children(
                  MODE_ITEMS.map(item =>
                    group
                      .radio({ element: h.button, value: item.value })
                      .class('segmented-option')
                      .children(
                        MODE_ICONS[item.value](h, 'size-4'),
                        item.label,
                      ),
                  ),
                ),
          }),
        ),

      h.section
        .attr('aria-labelledby', 'settings-display-title')
        .class(
          'grid gap-4 rounded-3xl border border-base-300/80 bg-base-100 p-4 shadow-soft sm:p-5',
        )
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
                            .class('m-0 text-sm leading-7 text-base-content/70')
                            .children(
                              'تقویم شمسی، شروع هفته و شکل اعداد را اینجا تغییر دهید.',
                            ),
                          h.p
                            .class(
                              'm-0 text-[0.72rem] leading-6 text-base-content/70',
                            )
                            .children(source.hint),
                        ),
                      h.div.class('grid gap-1.5').children(
                        textField(h, {
                          key: 'settings-timezone',
                          id: 'settings-timezone',
                          label: 'منطقه‌ی زمانی (IANA)',
                          hint: 'مثل Asia/Tehran',
                          name: 'timeZone',
                          dir: 'ltr',
                          autoComplete: 'off',
                          listId: 'settings-timezone-options',
                          value: model.displayForm.values.timeZone,
                          ...fieldProps(timeZone),
                          onUpdate: value =>
                            SettingsMessage.UpdatedTimeZone({ value }),
                        }),
                        h.datalist
                          .attr('id', 'settings-timezone-options')
                          .children(
                            TIME_ZONE_SUGGESTIONS.map(zone =>
                              h.option.attr('value', zone),
                            ),
                          ),
                      ),
                      WeekStartSelect(h, {
                        key: 'settings-week-start',
                        props: {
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
                              .class('text-sm font-medium text-base-content/70')
                              .children('شروع هفته'),
                            select
                              .trigger(
                                h.button
                                  .attr('type', 'button')
                                  .class(
                                    'btn btn-outline w-full justify-between',
                                  ),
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
                                .class('float-card w-full p-1')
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
                              .class('text-sm font-medium text-base-content/70')
                              .children('شکل اعداد'),
                            select
                              .trigger(
                                h.button
                                  .attr('type', 'button')
                                  .class(
                                    'btn btn-outline w-full justify-between',
                                  ),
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
                                .class('float-card w-full p-1')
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
                      InlineAlert(
                        h,
                        Option.getOrUndefined(model.maybeDisplayError),
                      ),
                      model.hasSaved
                        ? h.div
                            .attr('role', 'status')
                            .class(
                              'notice notice-success items-start gap-2 text-sm leading-7',
                            )
                            .children(
                              h.span.children('تنظیمات نمایش ذخیره شد.'),
                            )
                        : undefined,
                      h.div.class('flex flex-wrap gap-2').children(
                        actionButton(h, {
                          type: 'submit',
                          loading: model.isSaving,
                          class: 'flex-1',
                        }).children('ذخیره‌ی تنظیمات نمایش'),
                        actionButton(h, {
                          variant: 'ghost',
                          disabled: model.isSaving,
                          onClick: SettingsMessage.ClickedRefreshPreferences(),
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
                .class(
                  'grid grid-cols-1 gap-4 rounded-3xl border border-base-300/80 bg-base-100 p-4 shadow-soft sm:p-5',
                ),
            )
            .children(
              Fieldset(h, {
                props: { disabled: model.isChangingPassword },
                view: fieldset =>
                  fieldset
                    .root(h.fieldset.class('grid grid-cols-1 gap-4'))
                    .children(
                      fieldset
                        .legend(h.header.class('grid gap-1.5'))
                        .children(
                          h.h2
                            .attr('id', 'settings-password-title')
                            .class('m-0 text-[0.95rem] font-semibold')
                            .children('گذرواژه'),
                          h.p
                            .class('m-0 text-sm leading-7 text-base-content/70')
                            .children(
                              'گذرواژه فقط در همین مرورگر به کلید ورود تبدیل می‌شود و به سرور نمی‌رسد.',
                            ),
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
                      InlineAlert(
                        h,
                        Option.getOrUndefined(model.maybePasswordError),
                      ),
                      model.hasChangedPassword
                        ? h.div
                            .attr('role', 'status')
                            .class('notice notice-success text-sm leading-7')
                            .children(h.span.children('گذرواژه تغییر کرد.'))
                        : undefined,
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isChangingPassword,
                        class: 'w-full',
                      }).children('تغییر گذرواژه'),
                    ),
              }),
            ),
      }),

      h.section
        .attr('aria-labelledby', 'settings-push-title')
        .class(
          'grid gap-4 rounded-3xl border border-base-300/80 bg-base-100 p-4 shadow-soft sm:p-5',
        )
        .children(
          h.header
            .class('grid gap-1.5')
            .children(
              h.h2
                .attr('id', 'settings-push-title')
                .class('m-0 text-[0.95rem] font-semibold')
                .children('وضعیت اعلان‌ها'),
              h.p
                .class('m-0 text-sm leading-7 text-base-content/70')
                .children(
                  'یادآورها از طریق Web Push به همین دستگاه می‌رسند. این بخش آمادگی دستگاه را نشان می‌دهد.',
                ),
            ),
          AsyncResult.match(h.queries.push, {
            onInitial: () =>
              h.p
                .class(
                  'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
                )
                .children(
                  h.span.class('spinner spinner-sm'),
                  'در حال خواندن وضعیت اعلان‌ها…',
                ),
            onFailure: () =>
              h.p
                .class('m-0 text-sm leading-7 text-base-content/70')
                .children('وضعیت اعلان‌ها خوانده نشد.'),
            onSuccess: ({ value }) => {
              const isSubscribed = Option.isSome(value.subscription)
              const isConfigured = value.publicKey !== ''

              const canEnable =
                value.isSupported &&
                isConfigured &&
                value.environment.isSecure &&
                !value.isBusy

              return h.div.class('grid gap-3').children(
                PushDiagnosticsRows(h, value),
                InlineAlert(h, Option.getOrUndefined(value.maybeError)),
                h.div.class('flex flex-wrap gap-2').children(
                  actionButton(h, {
                    onClick: SettingsMessage.ClickedEnablePush(),
                    disabled: !canEnable,
                    loading: value.isBusy && !isSubscribed,
                  }).children(
                    isSubscribed ? 'بررسی و ثبت دوباره' : 'فعال‌سازی اعلان‌ها',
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
          'flex flex-wrap items-center justify-between gap-3 rounded-3xl border border-base-300/80 bg-base-100 p-4 shadow-soft sm:p-5',
        )
        .children(
          h.div
            .class('grid gap-1.5')
            .children(
              h.h2
                .class('m-0 text-[0.95rem] font-semibold')
                .children('خروج از حساب'),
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
