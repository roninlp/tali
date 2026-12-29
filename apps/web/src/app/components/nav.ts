import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { AppRoute } from '../routes'
import {
  budgetIcon,
  calendarIcon,
  habitsIcon,
  listsIcon,
  notesIcon,
  remindersIcon,
  settingsIcon,
  sparklesIcon,
  tasksIcon,
  todayIcon,
} from '../ui/icons'

/**
 * The navigation table shared by the sidebar, the phone tab bar, and the
 * "more" popover. The labels and icons are the Foldkit app's, unchanged.
 */
export type AppSection =
  | 'Today'
  | 'Calendar'
  | 'Budget'
  | 'Tasks'
  | 'Habits'
  | 'Lists'
  | 'Notes'
  | 'Reminders'
  | 'Capture'
  | 'Settings'

export type IconView = <M>(h: Html.H<M>, className: string) => View.Content<M>

export type NavItem = Readonly<{
  section: AppSection
  href: string
  label: string
  icon: IconView
}>

export const NAV_ITEMS: Readonly<Record<AppSection, NavItem>> = {
  Today: {
    section: 'Today',
    href: AppRoute.Today.href(),
    label: 'امروز',
    icon: todayIcon,
  },
  Calendar: {
    section: 'Calendar',
    href: AppRoute.Calendar.href(),
    label: 'تقویم',
    icon: calendarIcon,
  },
  Budget: {
    section: 'Budget',
    href: AppRoute.Budget.href(),
    label: 'بودجه',
    icon: budgetIcon,
  },
  Tasks: {
    section: 'Tasks',
    href: AppRoute.Tasks.href(),
    label: 'کارها',
    icon: tasksIcon,
  },
  Habits: {
    section: 'Habits',
    href: AppRoute.Habits.href(),
    label: 'عادت‌ها',
    icon: habitsIcon,
  },
  Lists: {
    section: 'Lists',
    href: AppRoute.Lists.href(),
    label: 'فهرست‌ها',
    icon: listsIcon,
  },
  Notes: {
    section: 'Notes',
    href: AppRoute.Notes.href(),
    label: 'یادداشت‌ها',
    icon: notesIcon,
  },
  Reminders: {
    section: 'Reminders',
    href: AppRoute.Reminders.href(),
    label: 'یادآورها',
    icon: remindersIcon,
  },
  Capture: {
    section: 'Capture',
    href: AppRoute.Capture.href(),
    label: 'ثبت از متن',
    icon: sparklesIcon,
  },
  Settings: {
    section: 'Settings',
    href: AppRoute.Settings.href(),
    label: 'تنظیمات',
    icon: settingsIcon,
  },
}

export const DESKTOP_SECTIONS: ReadonlyArray<AppSection> = [
  'Today',
  'Tasks',
  'Calendar',
  'Reminders',
  'Lists',
  'Notes',
  'Budget',
  'Habits',
  'Capture',
  'Settings',
]

const MOBILE_PRIMARY: ReadonlyArray<AppSection> = [
  'Today',
  'Tasks',
  'Calendar',
  'Notes',
]

/** The four destinations the phone tab bar keeps in view. */
export const MOBILE_PRIMARY_SECTIONS: ReadonlyArray<AppSection> = MOBILE_PRIMARY

/** The sections the phone tab bar hides behind its "more" panel. */
export const MORE_SECTIONS: ReadonlyArray<AppSection> = DESKTOP_SECTIONS.filter(
  section => !MOBILE_PRIMARY.includes(section),
)

export const sectionForRoute = (route: AppRoute): AppSection | undefined => {
  const section: AppSection | undefined = AppRoute.match(route, {
    Today: () => 'Today' as const,
    Tasks: () => 'Tasks' as const,
    Lists: () => 'Lists' as const,
    List: () => 'Lists' as const,
    Notes: () => 'Notes' as const,
    NotesTrash: () => 'Notes' as const,
    Note: () => 'Notes' as const,
    Habits: () => 'Habits' as const,
    Calendar: () => 'Calendar' as const,
    Budget: () => 'Budget' as const,
    Reminders: () => 'Reminders' as const,
    Capture: () => 'Capture' as const,
    Settings: () => 'Settings' as const,
    Home: () => undefined,
    Login: () => undefined,
    Register: () => undefined,
    Household: () => undefined,
    PushHealth: () => undefined,
    NotFound: () => undefined,
  })

  return section
}
