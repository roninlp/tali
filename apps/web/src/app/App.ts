import { Clock, Effect, Equal, Option, Predicate, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  Command,
  Component,
  Head,
  Router,
  Subscription,
  UiSchema,
  type View,
} from 'effect/ui'
import { Html, HtmlHead, HtmlSubscription } from 'effect/ui/html'
import { Toggle, Toaster } from 'effect/ui/kit'

import { resolveTimeZone } from '@tali/domain'

import { readCachedPreferences } from '../lib/preferences-cache'
import { todayInZone } from '../lib/task-writes'
import {
  Digits,
  Preferences,
  WeekStart,
  defaultPreferences,
} from '../preferences-model'
import { Session } from '../session'
import { AccountMenu, type AccountItem } from './components/account-menu'
import { MoreMenu } from './components/more-menu'
import { sectionForRoute } from './components/nav'
import { Shell, Standalone } from './components/shell'
import { SyncStatus } from './components/sync-status'
import { Toasts } from './components/toasts'
import type { CredentialDeriver } from './credentials'
import { PreferencesQuery } from './data/preferences'
import { PushService } from './data/push'
import { Sync } from './data/sync'
import { AppNavigation } from './navigation'
import { AppRoute, routeTitle } from './routes'
import { SessionStore } from './session'
import {
  HOUSE_DARK,
  HOUSE_LIGHT,
  ThemeChoice,
  ThemeMode,
  readStoredMode,
  readStoredThemeChoice,
  resolvedThemeId,
  storeMode,
  storeThemeChoice,
} from './theme'
import { createdToastTarget } from './ui/created-toast'
import { moonIcon, sunIcon } from './ui/icons'
import { NotFoundPage } from './ui/not-found'

/**
 * The application root.
 *
 * It holds the route, the session, the chrome state and the theme; renders the
 * guest screens standalone and every signed-in screen inside `Shell`; and
 * applies the same access rules as the legacy app. Pages are child components
 * that emit events, and the root maps those events to its own messages.
 *
 * Every route page is a `Component.lazy` import so its module, its page-local
 * Commands and its Layers live in their own chunk. The shell, the session
 * guard, the theme and the preferences read stay eager: they paint before the
 * first page chunk arrives.
 */

const BudgetPage = Component.lazy('BudgetPage', () =>
  import('./pages/budget').then(module => module.BudgetPage),
)

const CalendarPage = Component.lazy('CalendarPage', () =>
  import('./pages/calendar').then(module => module.CalendarPage),
)

const CapturePage = Component.lazy('CapturePage', () =>
  import('./pages/capture').then(module => module.CapturePage),
)

const HabitsPage = Component.lazy('HabitsPage', () =>
  import('./pages/habits').then(module => module.HabitsPage),
)

const HouseholdPage = Component.lazy('HouseholdPage', () =>
  import('./pages/household').then(module => module.HouseholdPage),
)

const ListPage = Component.lazy('ListPage', () =>
  import('./pages/lists').then(module => module.ListPage),
)

const ListsPage = Component.lazy('ListsPage', () =>
  import('./pages/lists').then(module => module.ListsPage),
)

const LoginPage = Component.lazy('LoginPage', () =>
  import('./pages/login').then(module => module.LoginPage),
)

const NotesPage = Component.lazy('NotesPage', () =>
  import('./pages/notes').then(module => module.NotesPage),
)

const NotesTrashPage = Component.lazy('NotesTrashPage', () =>
  import('./pages/notes').then(module => module.NotesTrashPage),
)

const PushHealthPage = Component.lazy('PushHealthPage', () =>
  import('./pages/push-health').then(module => module.PushHealthPage),
)

const RegisterPage = Component.lazy('RegisterPage', () =>
  import('./pages/register').then(module => module.RegisterPage),
)

const RemindersPage = Component.lazy('RemindersPage', () =>
  import('./pages/reminders').then(module => module.RemindersPage),
)

const SettingsPage = Component.lazy('SettingsPage', () =>
  import('./pages/settings').then(module => module.SettingsPage),
)

const TasksPage = Component.lazy('TasksPage', () =>
  import('./pages/tasks').then(module => module.TasksPage),
)

const TodayPage = Component.lazy('TodayPage', () =>
  import('./pages/today').then(module => module.TodayPage),
)

/** The spinner and one line shared by the splash and the lazy-page fallback. */
const LoadingView = <M>(h: Html.H<M>, text: string) =>
  h.div
    .attr('role', 'status')
    .class(
      'grid min-h-[50dvh] content-center justify-items-center gap-3 px-4 text-center',
    )
    .children(
      h.span.attr('aria-hidden', 'true').class('brand-mark size-12'),
      h.span.class('spinner spinner-sm text-primary'),
      h.p.class('m-0 text-sm leading-7 text-base-content/70').children(text),
    )

/** Shown while a route page's chunk loads, and if the load fails. */
const pageFallback = <M>(h: Html.H<M>, result: { readonly _tag: string }) =>
  Predicate.isTagged(result, 'Failure')
    ? h.div
        .class('page-wrap grid max-w-md gap-4 text-center')
        .children(
          h.p
            .attr('role', 'alert')
            .class('notice notice-error')
            .children(
              'صفحه باز نشد. اتصال اینترنت را بررسی کنید و دوباره تلاش کنید.',
            ),
          h.a
            .attr('href', AppRoute.Today.href())
            .class('btn btn-outline')
            .children('بازگشت به امروز'),
        )
    : LoadingView(h, 'در حال آماده‌سازی…')

const AppProps = Schema.Struct({
  route: AppRoute,
  session: Schema.Option(Session),
  /** This device's last confirmed preferences for the session's user. */
  cachedPreferences: Schema.Option(Preferences),
  today: Schema.String,
})

export type AppProps = typeof AppProps.Type

const AppModel = Schema.Struct({
  route: AppRoute,
  session: Schema.Option(Session),
  cachedPreferences: Schema.Option(Preferences),
  today: Schema.String,
  isSidebarCollapsed: Schema.Boolean,
  isMoreOpen: Schema.Boolean,
  isAccountOpen: Schema.Boolean,
  isSigningOut: Schema.Boolean,
  themeChoice: ThemeChoice,
  mode: ThemeMode,
  isSystemDark: Schema.Boolean,
})

export type AppModel = typeof AppModel.Type

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ChangedSystemScheme: { dark: Schema.Boolean },
  ChangedToday: { today: Schema.String },
  ToggledSidebar: {},
  RequestedOpenMore: {},
  RequestedCloseMore: {},
  RequestedOpenAccount: {},
  RequestedCloseAccount: {},
  RequestedOpenSettings: {},
  PickedThemeChoice: { choice: ThemeChoice },
  PickedThemeMode: { mode: ThemeMode },
  OpenedList: { listId: Schema.String },
  OpenedNote: { noteId: Schema.String },
  ReturnedToNotes: {},
  CreatedHousehold: { householdId: Schema.String },
  CompletedNoteRestore: {},
  CompletedListDeletion: {},
  CompletedPasswordChange: {},
  FailedPasswordChange: { message: Schema.String },
  SignedIn: { session: Session },
  VerifiedSession: { session: Session },
  CompletedHousehold: { householdId: Schema.String },
  CompletedSignOut: {},
  ExpiredSession: {},
  RequestedSignOut: {},
  ToggledTheme: {},
  ClickedToastOpen: { id: Schema.String },
})

export type AppMessage = typeof AppMessage.Type

/** Persists a session the page already produced. */
export class SaveSession extends Command.Service<SaveSession>()(
  'auth/SaveSession',
  { args: { session: Session } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* SessionStore

      return ({ session }: { readonly session: Session }) => store.save(session)
    }),
  )
}

/**
 * Unsubscribes this device from Web Push, clears the cookie and the cached
 * profile, then reports completion. The server drops the device's push row
 * with the session, so the next person to sign in here never receives this
 * user's (possibly private) reminders. A browser that never registered the
 * worker cannot hold sign-out hostage: the push half is bounded.
 */
export class SignOut extends Command.Service<SignOut>()('auth/SignOut', {
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* SessionStore
      const push = yield* PushService

      return () =>
        push.disable.pipe(
          Effect.timeoutOrElse({
            duration: '5 seconds',
            orElse: () => Effect.succeed(Option.none<string>()),
          }),
          Effect.flatMap(store.signOut),
          Effect.as(AppMessage.CompletedSignOut()),
        )
    }),
  )
}

/**
 * Asks the server about the session the shell booted from the device cache.
 * A rejected cookie expires the session; anything else (including no network)
 * reports the profile to keep.
 */
export class VerifySession extends Command.Service<VerifySession>()(
  'auth/VerifySession',
  { success: AppMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* SessionStore

      return () =>
        store.restore.pipe(
          Effect.map(
            Option.match({
              onNone: () => AppMessage.ExpiredSession(),
              onSome: session => AppMessage.VerifiedSession({ session }),
            }),
          ),
        )
    }),
  )
}

/**
 * Forgets the cached profile after the server rejected the cookie. Unlike
 * `SignOut` there is nothing to tell the server, and the user's local mirror
 * and outbox stay on the device for the next sign-in.
 */
export class ClearSession extends Command.Service<ClearSession>()(
  'auth/ClearSession',
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* SessionStore

      return () => store.clear
    }),
  )
}

/**
 * The sync engine halts on `Unauthorized`: the cookie expired or was revoked.
 * The root turns that into a sign-in prompt instead of a silent pill.
 */
const sessionExpiry = Stream.unwrap(
  Effect.map(Sync, sync => sync.changes),
).pipe(
  Stream.filter(snapshot => snapshot.isHalted),
  Stream.take(1),
  Stream.as(AppMessage.ExpiredSession()),
)

/** Opens the local mirror for the signed-in user and starts the engine. */
export class StartSync extends Command.Service<StartSync>()('sync/StartSync', {
  args: { userId: Schema.String, hasHousehold: Schema.Boolean },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (options: {
        readonly userId: string
        readonly hasHousehold: boolean
      }) => sync.start(options)
    }),
  )
}

/** Flips the household gate without closing and reopening the mirror. */
export class SetSyncHousehold extends Command.Service<SetSyncHousehold>()(
  'sync/SetSyncHousehold',
  { args: { hasHousehold: Schema.Boolean } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ hasHousehold }: { readonly hasHousehold: boolean }) =>
        sync.setHousehold(hasHousehold)
    }),
  )
}

/** Releases the mirror on sign-out. */
export class StopSync extends Command.Service<StopSync>()('sync/StopSync') {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return () => sync.stop
    }),
  )
}

/** Posts a toast through the app-level `Toaster` relay. */
export class Notify extends Command.Service<Notify>()('app/Notify', {
  args: {
    id: Schema.String,
    title: Schema.String,
    description: Schema.Option(Schema.String),
    tone: Schema.Literals(['Success', 'Warning', 'Error', 'Info']),
  },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster

      return (toast: {
        readonly id: string
        readonly title: string
        readonly description: Option.Option<string>
        readonly tone: 'Success' | 'Warning' | 'Error' | 'Info'
      }) => {
        const base = {
          id: toast.id,
          title: toast.title,
          type: toast.tone,
        }

        // A failure interrupts what the user is doing, so it is announced
        // at once instead of waiting behind the polite queue.
        const withPriority =
          toast.tone === 'Error' ? { ...base, priority: 'high' as const } : base

        return toaster.add(
          Option.isSome(toast.description)
            ? { ...withPriority, description: toast.description.value }
            : withPriority,
        )
      }
    }),
  )
}

/** Closes one toast by id, e.g. after its action navigated away. */
export class DismissToast extends Command.Service<DismissToast>()(
  'app/DismissToast',
  { args: { id: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster

      return ({ id }: { readonly id: string }) => toaster.close(id)
    }),
  )
}

/** Writes the device-local theme choice. */
export class SaveTheme extends Command.Service<SaveTheme>()('theme/SaveTheme', {
  args: { choice: ThemeChoice, mode: ThemeMode },
}) {
  static readonly layer = this.toLayer(
    ({
      choice,
      mode,
    }: {
      readonly choice: ThemeChoice
      readonly mode: ThemeMode
    }) =>
      Effect.sync(() => {
        storeThemeChoice(choice)
        storeMode(mode)
      }),
  )
}

const hasHousehold = (session: Session): boolean => session.householdId !== null

const landingRoute = (session: Session): AppRoute =>
  hasHousehold(session) ? AppRoute.Today() : AppRoute.Household()

const isGuestRoute = AppRoute.isAnyOf(['Login', 'Register'])
const isHomeRoute = AppRoute.isAnyOf(['Home'])
const isNotFoundRoute = AppRoute.isAnyOf(['NotFound'])

const isHouseholdRoute = AppRoute.isAnyOf([
  'Today',
  'Tasks',
  'Lists',
  'List',
  'Notes',
  'Note',
  'NotesTrash',
  'Habits',
  'Calendar',
  'Budget',
  'Reminders',
  'Capture',
  'PushHealth',
])

/**
 * The screen a URL may show for the current session. Returning the route it
 * was given means "allowed"; anything else is the redirect target.
 */
const guardRoute = (
  route: AppRoute,
  session: Option.Option<Session>,
): AppRoute =>
  Option.match(session, {
    onNone: () =>
      isGuestRoute(route) || isNotFoundRoute(route) ? route : AppRoute.Login(),
    onSome: current => {
      if (isGuestRoute(route) || isHomeRoute(route)) {
        return landingRoute(current)
      }

      if (AppRoute.isAnyOf(['Household'])(route) && hasHousehold(current)) {
        return landingRoute(current)
      }

      if (isHouseholdRoute(route) && !hasHousehold(current)) {
        return AppRoute.Household()
      }

      return route
    },
  })

const navigate = (route: AppRoute) =>
  Router.replace(AppRoute, route).pipe(Command.asNoop)

const systemsPreferDark = (): boolean =>
  typeof window !== 'undefined' &&
  window.matchMedia('(prefers-color-scheme: dark)').matches

const decodeWeekStart = Schema.decodeUnknownOption(WeekStart)
const decodeDigits = Schema.decodeUnknownOption(Digits)

/** The profile values, validated, for a user who never saved preferences. */
const profilePreferences = (session: Session): Preferences => {
  const fallback = defaultPreferences(session.user.id)

  return defaultPreferences(session.user.id, {
    timeZone: resolveTimeZone(session.user.timeZone),
    weekStart: Option.getOrElse(
      decodeWeekStart(session.user.weekStart),
      () => fallback.weekStart,
    ),
    digits: Option.getOrElse(
      decodeDigits(session.user.digits),
      () => fallback.digits,
    ),
  })
}

/**
 * The preferences a signed-in page renders with. The query is the source when
 * it has answered; until then (and offline) this device's last confirmed copy
 * paints, then the profile defaults, so a slow read never swaps a page from a
 * different zone or digit style.
 */
export const preferencesFor = (
  session: Session,
  cached: Option.Option<Preferences>,
  result: AsyncResult.AsyncResult<Preferences, string>,
): Preferences => {
  const fallback = () =>
    Option.getOrElse(
      Option.filter(cached, value => value.userId === session.user.id),
      () => profilePreferences(session),
    )

  return AsyncResult.match(result, {
    onInitial: fallback,
    onFailure: fallback,
    onSuccess: ({ value }) => value,
  })
}

const Splash = <M>(h: Html.H<M>) => LoadingView(h, 'در حال آماده‌سازی…')

const ThemeToggle = <M>(h: Html.H<M>, isDark: boolean, onToggle: M) =>
  Toggle(h, {
    props: { pressed: isDark },
    onToggle: () => onToggle,
  })
    .attr('aria-label', isDark ? 'تغییر به حالت روشن' : 'تغییر به حالت تاریک')
    .attr('title', isDark ? 'تغییر به حالت روشن' : 'تغییر به حالت تاریک')
    .class('btn btn-ghost btn-sm btn-circle')
    .children(isDark ? sunIcon(h, 'size-5') : moonIcon(h, 'size-5'))

const appHead = (model: AppModel) => {
  const theme = resolvedThemeId(
    model.themeChoice,
    model.mode,
    model.isSystemDark,
  )

  return [
    Head.title(`${routeTitle(model.route)} | تالی`),
    HtmlHead.lang('fa'),
    HtmlHead.dir('rtl'),
    HtmlHead.htmlData('data-theme', theme),
  ]
}

const guestPage = <M>(
  h: Html.H<M>,
  route: AppRoute,
  onSignedIn: (session: Session) => M,
) =>
  AppRoute.match(route, {
    Login: () =>
      LoginPage(h, {
        onEmit: { SignedIn: ({ session }) => onSignedIn(session) },
        fallback: result => pageFallback(h, result),
      }),
    Register: () =>
      RegisterPage(h, {
        onEmit: { Registered: ({ session }) => onSignedIn(session) },
        fallback: result => pageFallback(h, result),
      }),
    NotFound: route => NotFoundPage(h, route.params['*']),
    Home: () => Splash(h),
    Household: () => Splash(h),
    Today: () => Splash(h),
    Tasks: () => Splash(h),
    Lists: () => Splash(h),
    List: () => Splash(h),
    Notes: () => Splash(h),
    NotesTrash: () => Splash(h),
    Note: () => Splash(h),
    Habits: () => Splash(h),
    Calendar: () => Splash(h),
    Budget: () => Splash(h),
    Reminders: () => Splash(h),
    Capture: () => Splash(h),
    Settings: () => Splash(h),
    PushHealth: () => Splash(h),
  })

/** Every app-lifetime service a signed-in page tree may read. */
type SignedInServices =
  | Sync
  | PushService
  | SessionStore
  | CredentialDeriver
  | Toaster

const signedInPage = (
  h: Html.H<AppMessage>,
  model: AppModel,
  session: Session,
  preferences: Preferences,
  route: AppRoute,
  onCompletedHousehold: (householdId: string) => AppMessage,
  onCreatedHousehold: (householdId: string) => AppMessage,
): View.Content<AppMessage, SignedInServices> =>
  AppRoute.match(route, {
    Household: () =>
      HouseholdPage(h, {
        onEmit: {
          Created: ({ householdId }) => onCreatedHousehold(householdId),
          Completed: ({ householdId }) => onCompletedHousehold(householdId),
        },
        fallback: result => pageFallback(h, result),
      }),
    Today: () =>
      TodayPage(h, {
        props: {
          preferences,
          displayName: session.user.displayName,
          householdId: session.householdId ?? undefined,
        },
        fallback: result => pageFallback(h, result),
      }),
    Tasks: () =>
      TasksPage(h, {
        // Tasks keeps its display fields in the Model, so a change to one of
        // them starts a fresh instance with the new props. Only the values
        // count: a refetch that confirms them must not drop an open dialog.
        key: `${preferences.timeZone}:${preferences.digits}`,
        props: { userId: session.user.id, preferences },
        fallback: result => pageFallback(h, result),
      }),
    Lists: () =>
      ListsPage(h, {
        onEmit: {
          CreatedList: ({ listId }) => AppMessage.OpenedList({ listId }),
          DeletedList: () => AppMessage.CompletedListDeletion(),
        },
        fallback: result => pageFallback(h, result),
      }),
    List: listRoute =>
      ListPage(h, {
        key: listRoute.params.listId,
        props: { listId: listRoute.params.listId },
        onEmit: {
          DeletedList: () => AppMessage.CompletedListDeletion(),
        },
        fallback: result => pageFallback(h, result),
      }),
    Notes: () =>
      NotesPage(h, {
        key: session.user.id,
        props: {
          preferences,
          today: model.today,
          householdId: session.householdId ?? undefined,
        },
        onEmit: {
          ClosedNote: () => AppMessage.ReturnedToNotes(),
          CreatedNote: ({ noteId }) => AppMessage.OpenedNote({ noteId }),
        },
        fallback: result => pageFallback(h, result),
      }),
    NotesTrash: () =>
      NotesTrashPage(h, {
        onEmit: {
          Restored: () => AppMessage.CompletedNoteRestore(),
        },
        fallback: result => pageFallback(h, result),
      }),
    Note: noteRoute =>
      NotesPage(h, {
        key: session.user.id,
        props: {
          noteId: noteRoute.params.noteId,
          preferences,
          today: model.today,
          householdId: session.householdId ?? undefined,
        },
        onEmit: {
          CreatedNote: ({ noteId }) => AppMessage.OpenedNote({ noteId }),
          ClosedNote: () => AppMessage.ReturnedToNotes(),
        },
        fallback: result => pageFallback(h, result),
      }),
    Habits: () =>
      HabitsPage(h, {
        // The Model carries the display fields, so a change to one of them
        // re-keys the page and re-initializes them.
        key: `${preferences.timeZone}:${preferences.weekStart}:${preferences.digits}`,
        props: { preferences },
        fallback: result => pageFallback(h, result),
      }),
    Calendar: ({ search }) =>
      CalendarPage(h, {
        key: JSON.stringify(search),
        props: { preferences, ...search },
        fallback: result => pageFallback(h, result),
      }),
    Budget: () =>
      BudgetPage(h, {
        key: `${preferences.timeZone}:${preferences.weekStart}:${preferences.digits}`,
        props: { preferences },
        fallback: result => pageFallback(h, result),
      }),
    Reminders: () =>
      RemindersPage(h, {
        fallback: result => pageFallback(h, result),
      }),
    Capture: () =>
      CapturePage(h, {
        props: {
          userId: session.user.id,
          timeZone: preferences.timeZone,
          digits: preferences.digits,
          today: model.today,
        },
        fallback: result => pageFallback(h, result),
      }),
    Settings: () =>
      SettingsPage(h, {
        props: {
          email: session.user.email,
          themeChoice: model.themeChoice,
          mode: model.mode,
        },
        onEmit: {
          PickedTheme: ({ choice }) => AppMessage.PickedThemeChoice({ choice }),
          PickedMode: ({ mode: picked }) =>
            AppMessage.PickedThemeMode({ mode: picked }),
          RequestedSignOut: () => AppMessage.RequestedSignOut(),
          SavedPassword: () => AppMessage.CompletedPasswordChange(),
          FailedPassword: ({ message }) =>
            AppMessage.FailedPasswordChange({ message }),
        },
        fallback: result => pageFallback(h, result),
      }),
    PushHealth: () =>
      PushHealthPage(h, {
        fallback: result => pageFallback(h, result),
      }),
    NotFound: route => NotFoundPage(h, route.params['*']),
    Home: () => Splash(h),
    Login: () => Splash(h),
    Register: () => Splash(h),
  })

const AppDefinition = Html.component({
  name: 'App',
  props: AppProps,
  model: AppModel,
  message: AppMessage,
  queries: {
    // One fetch for every display page. Signed-out routes disable it, and a
    // sign-in re-arms it through the Model's session.
    preferences: {
      query: PreferencesQuery,
      args: ({ model }) => (Option.isSome(model.session) ? {} : undefined),
    },
  },
}).make({
  init: $ => {
    const model: AppModel = {
      route: $.props.route,
      session: $.props.session,
      cachedPreferences: $.props.cachedPreferences,
      today: $.props.today,
      isSidebarCollapsed: false,
      isMoreOpen: false,
      isAccountOpen: false,
      isSigningOut: false,
      themeChoice: readStoredThemeChoice(),
      mode: readStoredMode(),
      isSystemDark: systemsPreferDark(),
    }

    const target = guardRoute(model.route, model.session)
    const isAllowed = Equal.equals(target, model.route)

    const next = isAllowed ? model : { ...model, route: target }

    // A session from the device cache paints at once; `/auth/me` confirms it
    // behind the first frame instead of in front of it.
    const started = Option.match(model.session, {
      onNone: () => $.set(next),
      onSome: session =>
        $.set(next).run(
          StartSync.make({
            userId: session.user.id,
            hasHousehold: hasHousehold(session),
          }),
          VerifySession.make(),
        ),
    })

    return isAllowed ? started : started.run(navigate(target))
  },

  update: {
    ChangedRoute: ($, { route }) => {
      const target = guardRoute(route, $.model.session)

      if (!Equal.equals(target, route)) {
        return $.set({ ...$.model, route: target }).run(navigate(target))
      }

      return $.evolve({ route })
    },

    ChangedSystemScheme: ($, { dark }) => $.evolve({ isSystemDark: dark }),

    ChangedToday: ($, { today }) => $.evolve({ today }),

    ToggledSidebar: $ =>
      $.evolve({ isSidebarCollapsed: !$.model.isSidebarCollapsed }),

    RequestedOpenMore: $ => $.evolve({ isMoreOpen: true }),
    RequestedCloseMore: $ => $.evolve({ isMoreOpen: false }),
    RequestedOpenAccount: $ => $.evolve({ isAccountOpen: true }),
    RequestedCloseAccount: $ => $.evolve({ isAccountOpen: false }),

    RequestedOpenSettings: $ =>
      $.evolve({ isAccountOpen: false }).run(
        AppNavigation.Settings.push().pipe(Command.asNoop),
      ),

    PickedThemeChoice: ($, { choice }) =>
      $.evolve({ themeChoice: choice }).run(
        SaveTheme.make({ choice, mode: $.model.mode }),
      ),

    PickedThemeMode: ($, { mode }) =>
      $.evolve({ themeChoice: 'auto', mode }).run(
        SaveTheme.make({ choice: 'auto', mode }),
      ),

    OpenedList: ($, { listId }) =>
      $.run(
        AppNavigation.List.push({ params: { listId } }).pipe(Command.asNoop),
      ),

    OpenedNote: ($, { noteId }) =>
      $.run(
        AppNavigation.Note.push({ params: { noteId } }).pipe(Command.asNoop),
      ),

    ReturnedToNotes: $ =>
      $.run(AppNavigation.Notes.push().pipe(Command.asNoop)),

    CompletedNoteRestore: $ =>
      $.run(
        Notify.make({
          id: 'note-restored',
          title: 'یادداشت بازگردانده شد',
          description: Option.none(),
          tone: 'Success',
        }),
      ),

    CompletedListDeletion: $ =>
      $.run(navigate(AppRoute.Lists())).run(
        Notify.make({
          id: 'list-deleted',
          title: 'فهرست حذف شد',
          description: Option.none(),
          tone: 'Success',
        }),
      ),

    CompletedPasswordChange: $ =>
      $.run(
        Notify.make({
          id: 'password-changed',
          title: 'گذرواژه تغییر کرد',
          description: Option.none(),
          tone: 'Success',
        }),
      ),

    FailedPasswordChange: ($, { message }) =>
      $.run(
        Notify.make({
          id: 'password-failed',
          title: 'تغییر گذرواژه ناموفق بود',
          description: Option.some(message),
          tone: 'Error',
        }),
      ),

    SignedIn: ($, { session }) =>
      $.set({
        ...$.model,
        session: Option.some(session),
        route: landingRoute(session),
      })
        .run(SaveSession.make({ session }))
        .run(
          StartSync.make({
            userId: session.user.id,
            hasHousehold: hasHousehold(session),
          }),
        )
        .run(navigate(landingRoute(session))),

    // The server's profile replaces the cached one. Another account behind
    // the cookie reopens sync for it; a changed household moves the gate.
    VerifiedSession: ($, { session }) =>
      Option.match($.model.session, {
        onNone: () => $.model,
        onSome: current => {
          if (Equal.equals(current, session)) {
            return $.model
          }

          const route = guardRoute($.model.route, Option.some(session))

          const next = $.set({
            ...$.model,
            session: Option.some(session),
            route,
          })

          const synced =
            current.user.id === session.user.id
              ? next.run(
                  SetSyncHousehold.make({
                    hasHousehold: hasHousehold(session),
                  }),
                )
              : next.run(
                  StartSync.make({
                    userId: session.user.id,
                    hasHousehold: hasHousehold(session),
                  }),
                )

          return Equal.equals(route, $.model.route)
            ? synced
            : synced.run(navigate(route))
        },
      }),

    CompletedHousehold: ($, { householdId }) => {
      const session = Option.match($.model.session, {
        onNone: () => Option.none<Session>(),
        onSome: current => Option.some({ ...current, householdId }),
      })

      const next = {
        ...$.model,
        session,
        route: AppRoute.Today(),
      }

      return $.set(next)
        .run(
          ...Option.match(session, {
            onNone: () => [] as const,
            onSome: current =>
              [
                SaveSession.make({ session: current }),
                SetSyncHousehold.make({
                  hasHousehold: hasHousehold(current),
                }),
              ] as const,
          }),
        )
        .run(navigate(AppRoute.Today()))
    },

    // Creating a house saves it with the session right away (so a reload lands
    // inside the app) and points sync at it, but leaves the Model's session
    // household-less until «ادامه به امروز» (`CompletedHousehold`): the guard
    // sends a member away from Household, and the card with the invite code
    // only exists there.
    CreatedHousehold: ($, { householdId }) =>
      Option.match($.model.session, {
        onNone: () => $.model,
        onSome: current =>
          $.run(
            SaveSession.make({ session: { ...current, householdId } }),
            SetSyncHousehold.make({ hasHousehold: true }),
          ),
      }),

    RequestedSignOut: $ =>
      $.evolve({ isSigningOut: true, isAccountOpen: false }).run(
        SignOut.make(),
      ),

    CompletedSignOut: $ =>
      $.set({
        ...$.model,
        session: Option.none(),
        cachedPreferences: Option.none(),
        isSigningOut: false,
        route: AppRoute.Login(),
      })
        .run(StopSync.make())
        .run(navigate(AppRoute.Login())),

    // Local writes and the outbox stay in this user's IndexedDB mirror;
    // `StopSync` only closes it, and signing back in as the same user reopens
    // it and pushes what was queued.
    ExpiredSession: $ =>
      $.set({
        ...$.model,
        session: Option.none(),
        isAccountOpen: false,
        route: AppRoute.Login(),
      })
        .run(ClearSession.make(), StopSync.make())
        .run(navigate(AppRoute.Login()))
        .run(
          Notify.make({
            id: 'session-expired',
            title: 'نشست شما به پایان رسید',
            description: Option.some(
              'دوباره وارد شوید؛ تغییرهای این دستگاه پس از ورود همگام می‌شوند.',
            ),
            tone: 'Warning',
          }),
        ),

    ToggledTheme: $ => {
      const current = resolvedThemeId(
        $.model.themeChoice,
        $.model.mode,
        $.model.isSystemDark,
      )

      const choice = current === HOUSE_DARK ? HOUSE_LIGHT : HOUSE_DARK
      const mode = choice === HOUSE_DARK ? 'dark' : 'light'

      return $.evolve({ themeChoice: choice, mode }).run(
        SaveTheme.make({ choice, mode }),
      )
    },

    ClickedToastOpen: ($, { id }) =>
      Option.match(createdToastTarget(id), {
        onNone: () => $.model,
        onSome: route => $.run(navigate(route)).run(DismissToast.make({ id })),
      }),
  },

  subscriptions: ({ model, queries }) => [
    Router.subscription(AppRoute, model.route, route =>
      AppMessage.ChangedRoute({ route }),
    ),
    Option.isSome(model.session) &&
      Subscription.make('app/session-expiry', sessionExpiry),
    // The system scheme can change while the app is open (a phone switching
    // at sunset, or the OS settings), so it is watched, not sampled once.
    HtmlSubscription.onMediaQuery('(prefers-color-scheme: dark)', dark =>
      AppMessage.ChangedSystemScheme({ dark }),
    ),
    // An installed PWA outlives midnight; Capture's default date must not.
    // The household zone is the preferences', like every page's.
    Subscription.make(
      'app/today',
      [timeZoneOf(model, queries.preferences), model.today],
      ([timeZone, today]) =>
        Stream.tick('1 minute').pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map(now => todayInZone(new Date(now), timeZone)),
          Stream.filter(next => next !== today),
          Stream.map(next => AppMessage.ChangedToday({ today: next })),
        ),
    ),
  ],

  head: ({ model }) => appHead(model),

  view: (h, model) => {
    const theme = resolvedThemeId(
      model.themeChoice,
      model.mode,
      model.isSystemDark,
    )

    const isDark = theme === HOUSE_DARK
    const themeToggle = ThemeToggle(h, isDark, AppMessage.ToggledTheme())
    const target = guardRoute(model.route, model.session)
    const isAllowed = Equal.equals(target, model.route)

    if (!isAllowed) {
      return Toasts(h, {
        children: Standalone(h, {
          actions: themeToggle,
          children: Splash(h),
        }),
      })
    }

    return Option.match(model.session, {
      onNone: () =>
        Toasts(h, {
          children: Standalone(h, {
            actions: themeToggle,
            children: guestPage(h, model.route, session =>
              AppMessage.SignedIn({ session }),
            ),
          }),
        }),

      onSome: session => {
        const preferences = preferencesFor(
          session,
          model.cachedPreferences,
          h.queries.preferences,
        )

        const actions = h.div.class('flex min-w-0 items-center gap-1').children(
          SyncStatus(h),
          themeToggle,
          AccountMenu(h, {
            open: model.isAccountOpen,
            displayName: session.user.displayName,
            isSigningOut: model.isSigningOut,
            onOpen: AppMessage.RequestedOpenAccount(),
            onClose: AppMessage.RequestedCloseAccount(),
            onPick: (item: AccountItem) =>
              item === 'settings'
                ? AppMessage.RequestedOpenSettings()
                : AppMessage.RequestedSignOut(),
          }),
        )

        // The page tree's services stay checked here; the mount layers in
        // main.ts provide each one.
        const page = signedInPage(
          h,
          model,
          session,
          preferences,
          model.route,
          householdId => AppMessage.CompletedHousehold({ householdId }),
          householdId => AppMessage.CreatedHousehold({ householdId }),
        )

        if (AppRoute.isAnyOf(['Household'])(model.route)) {
          return Toasts(h, {
            children: Standalone(h, { actions, children: page }),
          })
        }

        return Toasts(h, {
          onAction: id => AppMessage.ClickedToastOpen({ id }),
          children: Shell(h, {
            actions,
            content: page,
            isSidebarCollapsed: model.isSidebarCollapsed,
            activeSection: sectionForRoute(model.route),
            moreMenu: MoreMenu(h, {
              open: model.isMoreOpen,
              activeSection: sectionForRoute(model.route),
              onOpen: AppMessage.RequestedOpenMore(),
              onClose: AppMessage.RequestedCloseMore(),
            }),
            onToggleSidebar: AppMessage.ToggledSidebar(),
          }),
        })
      },
    })
  },
})

export const App = AppDefinition.pipe(
  Component.provide([
    SaveSession.layer,
    SignOut.layer,
    VerifySession.layer,
    ClearSession.layer,
    SaveTheme.layer,
    StartSync.layer,
    SetSyncHousehold.layer,
    StopSync.layer,
    Notify.layer,
    DismissToast.layer,
    PreferencesQuery.layer,
  ]),
)

/** The zone `today` is counted in: the signed-in user's preferences. */
const timeZoneOf = (
  model: Pick<AppModel, 'session' | 'cachedPreferences'>,
  result: AsyncResult.AsyncResult<Preferences, string>,
): string =>
  Option.match(model.session, {
    onNone: () => 'Asia/Tehran',
    onSome: session =>
      preferencesFor(session, model.cachedPreferences, result).timeZone,
  })

/**
 * Props read before the first render, so the guard never flashes. A session
 * cached on this device is used as is, so an installed app opened offline (or
 * on a slow link) paints without waiting for `/auth/me`; the root verifies it
 * afterwards. Only a device with no cached session waits for the server.
 */
export const appProps: Effect.Effect<
  AppProps,
  never,
  Router.Router | SessionStore
> = Effect.gen(function* () {
  const route = yield* Router.currentRoute(AppRoute)
  const store = yield* SessionStore
  const cached = yield* store.cached

  const session = Option.isSome(cached) ? cached : yield* store.restore

  const cachedPreferences = yield* Effect.sync(() =>
    Option.flatMap(session, current => readCachedPreferences(current.user.id)),
  )

  const now = yield* Clock.currentTimeMillis

  const model = { session, cachedPreferences }

  return {
    route,
    session,
    cachedPreferences,
    today: todayInZone(new Date(now), timeZoneOf(model, AsyncResult.initial())),
  }
})
