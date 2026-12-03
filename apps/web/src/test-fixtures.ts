import type { DisplayFields } from './preferences-model'
import { Session } from './session'

/**
 * Stable ids and a signed-in session for tests.
 *
 * The legacy Foldkit app kept a large fixture module here; the Effect UI suites
 * only need an id and a session, so the Foldkit couplings are gone.
 */
export const USER_ID = '0192f0a0-0000-7000-8000-000000000001'
export const HOUSEHOLD_ID = '0192f0a0-0000-7000-8000-000000000002'
export const TODAY_NOW = Date.parse('2026-10-30T09:30:00.000Z')

export const DISPLAY: DisplayFields = {
  timeZone: 'Asia/Tehran',
  weekStart: 'saturday',
  digits: 'persian',
}

export const sessionWithHousehold: Session = Session.make({
  user: {
    id: USER_ID,
    email: 'owner@example.com',
    displayName: 'مالک',
    ...DISPLAY,
  },
  householdId: HOUSEHOLD_ID,
})
