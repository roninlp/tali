import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { AppRoute } from '../routes'
import {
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
    label: 'کپچر',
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
  'Calendar',
  'Tasks',
  'Habits',
  'Lists',
  'Notes',
  'Reminders',
  'Capture',
  'Settings',
]

export const MOBILE_PRIMARY_SECTIONS: ReadonlyArray<AppSection> = [
  'Today',
  'Tasks',
  'Calendar',
  'Notes',
]

/** The sections the phone tab bar hides behind its "more" popover. */
export const MORE_SECTIONS: ReadonlyArray<AppSection> = [
  'Habits',
  'Lists',
  'Reminders',
  'Capture',
  'Settings',
]

const SECTION_BY_ROUTE: Partial<Record<AppRoute['_tag'], AppSection>> = {
  Today: 'Today',
  Tasks: 'Tasks',
  Lists: 'Lists',
  List: 'Lists',
  Notes: 'Notes',
  NotesTrash: 'Notes',
  Note: 'Notes',
  Habits: 'Habits',
  Calendar: 'Calendar',
  Reminders: 'Reminders',
  Capture: 'Capture',
  Settings: 'Settings',
}

export const sectionForRoute = (route: AppRoute): AppSection | undefined =>
  SECTION_BY_ROUTE[route._tag]
