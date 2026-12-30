import { Effect, Option } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { RadioGroup, RadioGroupEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'
import { jalaliMonthOf } from '@tali/domain'

import {
  CalendarRecurrenceEnd,
  CalendarTiming,
  type CalendarEventOccurrence,
  type CalendarMonthPayload,
  type CalendarWeekPayload,
} from '../../lib/calendar-data'
import type { EventRow } from '../../lib/event-writes'
import type { MirrorSnapshot } from '../../mirror'
import { emptyMirrorSnapshot } from '../../mirror'
import { dayLabel, monthTitle, todayIn } from '../../page/calendar-model'
import { defaultPreferences } from '../../preferences-model'
import type { SyncSnapshot } from '../data/sync'
import {
  CalendarMessage,
  CalendarPageNoDeps,
  CommitCalendarEvent,
  CreateCalendarEvent,
  DeleteCalendarOccasion,
  SaveCalendarOccasion,
} from './calendar'

/**
 * Story and Scene tests for the calendar page.
 *
 * The Story drives `update` and asserts the Command a gesture issues; the
 * Scene paints the same page from written query results, so the month grid is
 * checked through the view a user actually sees.
 */

const preferences = defaultPreferences('u1', {
  timeZone: 'Asia/Tehran',
  weekStart: 'saturday',
  digits: 'persian',
})

const readySnapshot = (mirror: MirrorSnapshot): SyncSnapshot => ({
  status: 'ready',
  maybeUserId: Option.some('u1'),
  hasHousehold: true,
  isOnline: true,
  isVisible: true,
  isSyncing: false,
  isHalted: false,
  hasSyncedOnce: true,
  pending: 0,
  failed: 0,
  pendingKeys: [],
  ackedAt: 0,
  mirror,
  maybeError: Option.none(),
})

const eventRow = (overrides: Partial<EventRow> = {}): EventRow => ({
  id: 'e1',
  title: 'شام خانوادگی',
  description: null,
  location: null,
  category: null,
  color: null,
  people: [],
  timing: CalendarTiming.allDay({ date: '2026-12-05' }),
  timeZone: 'Asia/Tehran',
  recurrence: null,
  exceptions: [],
  occasionId: null,
  ownerId: 'u1',
  householdId: 'h1',
  visibility: 'shared',
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
  version: 1,
  deletedAt: null,
  hasSyncError: false,
  ...overrides,
})

const occurrence = (
  overrides: Partial<CalendarEventOccurrence> = {},
): CalendarEventOccurrence => ({
  key: 'e1',
  id: 'e1',
  instanceId: '2026-12-05',
  date: '2026-12-05',
  title: 'شام خانوادگی',
  description: null,
  location: null,
  category: null,
  color: null,
  people: [],
  timing: CalendarTiming.allDay({ date: '2026-12-05' }),
  timeZone: 'Asia/Tehran',
  projected: false,
  recurring: false,
  overridden: false,
  exceptionId: null,
  ...overrides,
})

const monthPayload = (anchor: string): CalendarMonthPayload => {
  const { year, month } = jalaliMonthOf(anchor)

  return {
    year,
    month,
    start: anchor,
    end: anchor,
    timeZone: 'Asia/Tehran',
    weekStart: 'saturday',
    tasks: [],
    events: [],
    occasions: [],
  }
}

const weekPayload = (anchor: string): CalendarWeekPayload => ({
  start: anchor,
  end: anchor,
  timeZone: 'Asia/Tehran',
  weekStart: 'saturday',
  tasks: [],
  events: [],
  occasions: [],
})

const now = Date.parse('2026-12-05T09:30:00Z')
const seededAnchor = () => todayIn('Asia/Tehran', new Date(now))

it.effect('switches to the month read and paints its grid', () =>
  Effect.gen(function* () {
    const anchor = seededAnchor()

    const scene = yield* HtmlScene.make(CalendarPageNoDeps, { preferences })

    scene
      .loaded('mirror', readySnapshot(emptyMirrorSnapshot()))
      .expect(HtmlLocator.role('heading', { name: 'تقویم' }))
      .toBeAbsent()

    scene
      .subscription('calendarClock', CalendarMessage.TickedCalendar({ now }))
      .loaded('week', weekPayload(anchor))
      .expect(HtmlLocator.role('button', { name: dayLabel(anchor, 'persian') }))
      .toExist()
      .expect(HtmlLocator.role('radio', { name: 'ماه' }))

    scene
      .childEmit(
        RadioGroup,
        'calendar-view',
        RadioGroupEvents.Picked({ value: 'month' }),
      )
      .loaded('month', monthPayload(anchor))
      .expect(
        HtmlLocator.role('list', {
          name: monthTitle(anchor, 'persian'),
        }),
      )
      .toExist()
      .expect(Locator.attr('data-calendar-month-dot', 'true'))
      .toBeAbsent()
  }),
)

it.effect('creates an event through the quick-add draft', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(CalendarPageNoDeps, { preferences })
    story
      .loaded('mirror', readySnapshot(emptyMirrorSnapshot()))
      .subscription('calendarClock', CalendarMessage.TickedCalendar({ now }))
      .loaded('week', weekPayload(seededAnchor()))

    const date = '2026-12-05'

    story
      .send(CalendarMessage.ToggledEventQuickAdd({ date, isOpen: true }))
      .send(CalendarMessage.UpdatedQuickEventTitle({ date, value: 'شام' }))
      .send(CalendarMessage.SubmittedEventQuickAdd({ date }))
      .expectExact(CreateCalendarEvent)

    assert.deepStrictEqual(story.pending[0]?.command.args, {
      draft: {
        title: 'شام',
        date,
        allDay: true,
        startTime: '09:00',
        endTime: '10:00',
      },
      timeZone: 'Asia/Tehran',
    })

    story.resolve(
      CreateCalendarEvent,
      CalendarMessage.CompletedCreateCalendarEvent({
        eventId: 'e1',
        title: 'شام',
        date,
      }),
    )

    assert.deepStrictEqual(story.model.dirtyEventIds, ['e1'])
    assert.deepStrictEqual(story.model.quickEvents, [
      {
        date,
        title: '',
        allDay: true,
        startTime: '09:00',
        endTime: '10:00',
        open: false,
      },
    ])
    assert.strictEqual(story.model.isEventBusy, false)
  }),
)

it.effect('confirms a one-off event delete and issues the scoped commit', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(CalendarPageNoDeps, { preferences })

    story.loaded(
      'mirror',
      readySnapshot({
        ...emptyMirrorSnapshot(),
        events: [eventRow()],
      }),
    )
    story
      .subscription('calendarClock', CalendarMessage.TickedCalendar({ now }))
      .loaded('week', weekPayload(seededAnchor()))

    story
      .send(CalendarMessage.OpenedEventEditor({ occurrence: occurrence() }))
      .send(CalendarMessage.ClickedDeleteEvent())

    assert.ok(Option.isSome(story.model.maybeConfirm))

    story
      .send(CalendarMessage.ConfirmedDelete())
      .expectExact(CommitCalendarEvent)

    const args = story.pending[0]?.command.args

    assert.deepStrictEqual(args, {
      occurrence: occurrence(),
      action: 'delete',
      scope: 'thisOccurrence',
      maybeDraft: Option.none(),
    })

    story.resolve(
      CommitCalendarEvent,
      CalendarMessage.CompletedCommitEventScope({
        action: 'delete',
        scope: 'thisOccurrence',
        seriesId: 'e1',
        maybeFollowingId: Option.none(),
        title: 'شام خانوادگی',
      }),
    )

    assert.ok(Option.isNone(story.model.maybeEditingEvent))
    assert.deepStrictEqual(story.model.dirtyEventIds, ['e1'])
    assert.strictEqual(story.model.announcement, 'رویداد حذف شد: شام خانوادگی')
  }),
)

it.effect('asks for a scope before deleting a recurring occurrence', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(CalendarPageNoDeps, { preferences })

    const recurring = eventRow({
      recurrence: {
        frequency: 'weekly',
        interval: 1,
        end: CalendarRecurrenceEnd.never(),
      },
    })

    story.loaded(
      'mirror',
      readySnapshot({
        ...emptyMirrorSnapshot(),
        events: [recurring],
      }),
    )
    story
      .subscription('calendarClock', CalendarMessage.TickedCalendar({ now }))
      .loaded('week', weekPayload(seededAnchor()))

    story
      .send(
        CalendarMessage.OpenedEventEditor({
          occurrence: occurrence({ recurring: true }),
        }),
      )
      .send(CalendarMessage.ClickedDeleteEvent())

    assert.ok(Option.isSome(story.model.maybePendingScope))
    assert.ok(Option.isNone(story.model.maybeConfirm))

    story
      .send(CalendarMessage.PressedConfirmEventScope())
      .expectExact(CommitCalendarEvent)

    assert.deepStrictEqual(story.pending[0]?.command.args, {
      occurrence: occurrence({ recurring: true }),
      action: 'delete',
      scope: 'thisOccurrence',
      maybeDraft: Option.none(),
    })

    story.resolve(
      CommitCalendarEvent,
      CalendarMessage.CompletedCommitEventScope({
        action: 'delete',
        scope: 'thisOccurrence',
        seriesId: 'e1',
        maybeFollowingId: Option.none(),
        title: 'شام خانوادگی',
      }),
    )

    assert.ok(Option.isNone(story.model.maybePendingScope))
  }),
)

it.effect('saves an occasion and deletes one through the confirm dialog', () =>
  Effect.gen(function* () {
    const story = yield* Story.make(CalendarPageNoDeps, { preferences })
    story
      .loaded('mirror', readySnapshot(emptyMirrorSnapshot()))
      .subscription('calendarClock', CalendarMessage.TickedCalendar({ now }))
      .loaded('week', weekPayload(seededAnchor()))

    assert.strictEqual(story.model.occasionFormOpen, false)
    story.send(CalendarMessage.ToggledOccasionForm())
    assert.strictEqual(story.model.occasionFormOpen, true)
    story
      .send(CalendarMessage.UpdatedOccasionTitle({ value: 'سالگرد' }))
      .send(
        CalendarMessage.OpenedPicker({
          target: 'occasion:originDate',
          mode: 'date',
        }),
      )
      .send(CalendarMessage.PickedPickerValue({ value: '2026-12-05' }))
      .send(CalendarMessage.SelectedOccasionAdvance({ value: '7' }))
      .send(CalendarMessage.SubmittedOccasion())
      .expectExact(SaveCalendarOccasion)

    assert.deepStrictEqual(story.pending[0]?.command.args, {
      maybeEditingId: Option.none(),
      title: 'سالگرد',
      originDate: '2026-12-05',
      yearly: true,
      maybeAdvanceDays: Option.some(7),
      timeZone: 'Asia/Tehran',
    })

    story.resolve(
      SaveCalendarOccasion,
      CalendarMessage.CompletedSaveOccasion({
        occasionId: 'o1',
        title: 'سالگرد',
        isEdit: false,
      }),
    )

    assert.strictEqual(story.model.occasionFormOpen, false)
    assert.strictEqual(
      story.model.occasionAnnouncement,
      'مناسبت «سالگرد» افزوده شد',
    )

    story.send(
      CalendarMessage.ClickedDeleteOccasion({
        occasionId: 'o1',
        title: 'سالگرد',
      }),
    )

    assert.ok(Option.isSome(story.model.maybeConfirm))

    story
      .send(CalendarMessage.ConfirmedDelete())
      .expectExact(DeleteCalendarOccasion)

    story.resolve(
      DeleteCalendarOccasion,
      CalendarMessage.CompletedDeleteOccasion({
        occasionId: 'o1',
        title: 'سالگرد',
      }),
    )

    assert.strictEqual(
      story.model.occasionAnnouncement,
      'مناسبت «سالگرد» حذف شد',
    )
  }),
)

it.effect('renders the grid in the live preference digits', () =>
  Effect.gen(function* () {
    const anchor = seededAnchor()

    const latin = defaultPreferences('u1', {
      timeZone: 'Asia/Tehran',
      weekStart: 'sunday',
      digits: 'latin',
    })

    const scene = yield* HtmlScene.make(CalendarPageNoDeps, {
      preferences: latin,
    })

    scene
      .loaded('mirror', readySnapshot(emptyMirrorSnapshot()))
      .subscription('calendarClock', CalendarMessage.TickedCalendar({ now }))
      .loaded('week', weekPayload(anchor))
      .expect(HtmlLocator.role('button', { name: dayLabel(anchor, 'latin') }))
      .toExist()
      .expect(HtmlLocator.role('radio', { name: 'ماه' }))

    scene
      .childEmit(
        RadioGroup,
        'calendar-view',
        RadioGroupEvents.Picked({ value: 'month' }),
      )
      .loaded('month', monthPayload(anchor))
      .expect(
        HtmlLocator.role('list', {
          name: monthTitle(anchor, 'latin'),
        }),
      )
      .toExist()
  }),
)
