import { Array, Option } from 'effect'

import {
  HabitEntryOutOfWindow,
  habitLogWindow,
  isHabitLogDateInWindow,
  localDateIn,
  nextHabitEntryStatus,
} from '@tali/domain'
import type { HabitEntryStatus } from '@tali/domain'
import type { LocalStore, MirrorRecord } from '@tali/sync-client'

/**
 * The daily habit tap.
 *
 * A tap is a **local-first upsert against the day**, not an insert against an
 * id: the mirror is searched for the row with the same `habitId` + `localDate`,
 * and that row's id is reused. Tapping twice therefore rewrites one mirror row
 * and queues patches against the same entity — never two rows. The status
 * cycles Done → Partial → Missed, computed before the write so the UI has the
 * whole answer offline.
 *
 * The ≤ 7-day backdating window is checked here too, before anything is
 * written: an old day throws the same typed `HabitEntryOutOfWindow` the server
 * returns, so the UI can show one message whether it is online or offline.
 */

/** The status currently mirrored for a day, or `null` when it has none. */
export const habitEntryStatusOf = (
  record: MirrorRecord | undefined,
): HabitEntryStatus | null => {
  const status = record?.data.status

  return status === 'done' || status === 'partial' || status === 'missed'
    ? status
    : null
}

/**
 * The day's row in the mirror — live **or tombstoned**.
 *
 * A tombstoned row is included on purpose: re-logging a day the user had
 * cleared must revive the same entity id (which is also what the server does),
 * not mint a second id for the same `(habit, day)`.
 */
export const findHabitEntryRecord = async (
  store: LocalStore,
  habitId: string,
  localDate: string,
): Promise<MirrorRecord | undefined> => {
  const [live, trashed] = await Promise.all([
    store.list('habitEntry'),
    store.listTrashed('habitEntry'),
  ])

  return Array.findFirst(
    [...live, ...trashed],
    record =>
      record.data.habitId === habitId && record.data.localDate === localDate,
  ).pipe(Option.getOrUndefined)
}

export interface HabitTapInput {
  readonly habitId: string
  /** The wall date being logged (`YYYY-MM-DD`). */
  readonly localDate: string
  /** The zone the tap happened in (the user's IANA zone). */
  readonly timeZone: string
  /** The answer to record; omit for the plain Done → Partial → Missed cycle. */
  readonly status?: HabitEntryStatus
  /** A client-minted id for a day that has never been logged locally. */
  readonly id: string
  readonly clientMutationId?: string
  /** The instant the tap happened, read in the Command's execute. */
  readonly now: string
}

/**
 * Apply one tap to the local mirror and queue its outbox mutation.
 *
 * Resolves only after IndexedDB commits, so a resolved call means the tap is
 * durable (and visible) even if the browser goes offline immediately after.
 */
export const tapHabitEntry = async (
  store: LocalStore,
  input: HabitTapInput,
): Promise<MirrorRecord> => {
  const today = localDateIn(input.now, input.timeZone)

  if (!isHabitLogDateInWindow(input.localDate, today)) {
    const window = habitLogWindow(today)
    throw new HabitEntryOutOfWindow({
      localDate: input.localDate,
      earliest: window.earliest,
      latest: window.latest,
    })
  }

  const current = await findHabitEntryRecord(
    store,
    input.habitId,
    input.localDate,
  )

  const status =
    input.status ?? nextHabitEntryStatus(habitEntryStatusOf(current))

  const write = {
    entityType: 'habitEntry' as const,
    entityId: current?.entityId ?? input.id,
    op: 'upsert' as const,
    patch: {
      habitId: input.habitId,
      localDate: input.localDate,
      timeZone: input.timeZone,
      status,
      // Visibility is exact inheritance: the server copies the habit's value
      // on every write and rejects a client-supplied one (`VisibilityFixed`).
    },
    // Re-logging a cleared day is an optimistic revive; the server confirms it
    // on the next push (or through the tombstone-repair path if it refuses).
    deletedAt: null,
    now: input.now,
  }

  return store.writeLocal(
    input.clientMutationId === undefined
      ? write
      : { ...write, clientMutationId: input.clientMutationId },
  )
}

/**
 * Clear one day's log: a soft delete of the `(habit, day)` row, inside the
 * same ≤ 7-day window a tap obeys. A later tap revives the same entity id
 * through `tapHabitEntry`'s tombstone lookup, so clearing never forks history.
 * A day with no live row is a no-op, not an error.
 */
export const clearHabitEntryInMirror = async (
  store: LocalStore,
  input: {
    readonly habitId: string
    readonly localDate: string
    readonly timeZone: string
    readonly now: string
  },
): Promise<void> => {
  const today = localDateIn(input.now, input.timeZone)

  if (!isHabitLogDateInWindow(input.localDate, today)) {
    const window = habitLogWindow(today)

    throw new HabitEntryOutOfWindow({
      localDate: input.localDate,
      earliest: window.earliest,
      latest: window.latest,
    })
  }

  const current = await findHabitEntryRecord(
    store,
    input.habitId,
    input.localDate,
  )

  if (current === undefined || current.deletedAt !== null) {
    return
  }

  await store.writeLocal({
    entityType: 'habitEntry',
    entityId: current.entityId,
    op: 'delete',
    patch: {},
    now: input.now,
  })
}
