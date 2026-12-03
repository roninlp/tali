import { Schema } from 'effect'
import { Route, Router } from 'effect/ui'

/**
 * The typed route union for the Effect UI app.
 *
 * The shape matches the Foldkit app's URLs one for one, so bookmarks, the
 * service worker's notification targets, and the API Worker's document
 * bypasses keep working. `/notes/trash` sits above `/notes/:noteId` because a
 * union tries its templates in declaration order.
 */
export const AppRoute = Route.union({
  Home: Route.make('/'),
  Login: Route.make('/login'),
  Register: Route.make('/register'),
  Household: Route.make('/household'),
  Today: Route.make('/today'),
  Tasks: Route.make('/tasks'),
  Lists: Route.make('/lists'),
  List: Route.make('/lists/:listId', {
    params: { listId: Schema.String },
  }),
  Notes: Route.make('/notes'),
  NotesTrash: Route.make('/notes/trash'),
  Note: Route.make('/notes/:noteId', {
    params: { noteId: Schema.String },
  }),
  Habits: Route.make('/habits'),
  Calendar: Route.make('/calendar'),
  Reminders: Route.make('/reminders'),
  Capture: Route.make('/capture'),
  Settings: Route.make('/settings'),
  PushHealth: Route.make('/push-health'),
  NotFound: Route.make('/*'),
})

export type AppRoute = typeof AppRoute.Type

/**
 * The navigation constructors for code that knows the target tag. Kept out of
 * this module in the Foldkit app for the same reason: pages that only print
 * links don't pull the Command runner in.
 */
export const AppNavigation = Router.navigable(AppRoute)

/** The prefix a route belongs to, for screen titles and document titles. */
export const routeTitle = (route: AppRoute): string =>
  AppRoute.match(route, {
    Home: () => 'تالی',
    Login: () => 'ورود',
    Register: () => 'ساخت حساب',
    Household: () => 'خانه',
    Today: () => 'امروز',
    Tasks: () => 'کارها',
    Lists: () => 'فهرست‌ها',
    List: () => 'فهرست',
    Notes: () => 'یادداشت‌ها',
    NotesTrash: () => 'سطل یادداشت‌ها',
    Note: () => 'یادداشت',
    Habits: () => 'عادت‌ها',
    Calendar: () => 'تقویم',
    Reminders: () => 'یادآورها',
    Capture: () => 'کپچر',
    Settings: () => 'تنظیمات',
    PushHealth: () => 'وضعیت اعلان‌ها',
    NotFound: () => 'پیدا نشد',
  })
