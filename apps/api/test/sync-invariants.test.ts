import { describe, expect, it } from 'vite-plus/test'
import { Effect, Layer } from 'effect'
import {
  type SyncEntityType,
  type SyncPushEntry,
  type SyncPushResult,
  uuidV7,
} from '@tali/domain'
import { SyncService, SyncServiceLive } from '../src/sync-service.js'
import { makeHarnessCore, type HarnessEnv } from './harness.js'

/**
 * The aggregate invariants on `/sync/push`, the path the web writes almost
 * everything through. The checks are the domain's `validateTask` /
 * `validateEvent` / `validateListItem` — the same functions the RPC services
 * call — so a push can no longer store what an RPC call would refuse. A
 * violating upsert is rejected per entry (`InvalidPatch`); deletes never run
 * the checks, and a row stored before a rule existed stays editable.
 */

const HOUSEHOLD = 'household-a'
const USER_A = 'user-a'

const makeHarness = () =>
  makeHarnessCore(({ d1 }: HarnessEnv) =>
    SyncServiceLive.pipe(Layer.provide(d1)),
  )

type Harness = ReturnType<typeof makeHarness>

const push = (
  harness: Harness,
  entries: ReadonlyArray<SyncPushEntry>,
  timeZone?: string,
): Promise<ReadonlyArray<SyncPushResult>> =>
  harness.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      const response = yield* sync.push({
        userId: USER_A,
        householdId: HOUSEHOLD,
        entries,
        ...(timeZone === undefined ? {} : { timeZone }),
      })
      return response.results
    }),
  )

const entry = (
  entityType: SyncEntityType,
  entityId: string,
  patch: Record<string, unknown>,
  input: {
    readonly baseVersion?: number
    readonly op?: 'upsert' | 'delete'
  } = {},
): SyncPushEntry => ({
  clientMutationId: uuidV7(),
  entityType,
  entityId,
  baseVersion: input.baseVersion ?? 0,
  op: input.op ?? 'upsert',
  patch,
  clientUpdatedAt: new Date().toISOString(),
})

const rejected = { _tag: 'rejected', code: 'InvalidPatch' }
const applied = { _tag: 'applied' }

const rowOf = (h: Harness, table: string, id: string) =>
  h.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined

const timed = {
  _tag: 'timed',
  start: '2026-10-21T10:00:00.000Z',
  end: '2026-10-21T11:00:00.000Z',
}

describe('task invariants on push', () => {
  it('rejects a due instant and an all-day date together, and unreal values', async () => {
    const h = makeHarness()
    const task = (patch: Record<string, unknown>) =>
      entry('task', uuidV7(), {
        title: 'کار',
        timeZone: 'Asia/Tehran',
        ...patch,
      })

    const results = await push(h, [
      task({ dueAt: '2026-10-21T10:00:00.000Z', dueDate: '2026-10-21' }),
      task({ dueAt: 'tomorrow morning' }),
      task({ dueDate: '2026-02-30' }),
      task({ dueDate: '2026-13-45' }),
      task({ dueDate: '2026-10-21' }),
    ])

    expect(results.slice(0, 4)).toMatchObject([
      rejected,
      rejected,
      rejected,
      rejected,
    ])
    expect(results[4]).toMatchObject(applied)
  })

  it('stores a due instant in canonical UTC', async () => {
    const h = makeHarness()
    const id = uuidV7()

    const [result] = await push(h, [
      entry('task', id, {
        title: 'تماس',
        timeZone: 'Asia/Tehran',
        dueAt: '2026-10-21T13:30:00+03:30',
      }),
    ])

    expect(result).toMatchObject(applied)
    expect(rowOf(h, 'tasks', id)!.due_at).toBe('2026-10-21T10:00:00.000Z')
  })

  it("gives a task without a zone the pusher's preference zone, like the RPC create", async () => {
    const h = makeHarness()
    const id = uuidV7()

    await push(
      h,
      [entry('task', id, { title: 'خرید', dueDate: '2026-10-21' })],
      'Asia/Tehran',
    )

    expect(rowOf(h, 'tasks', id)!.time_zone).toBe('Asia/Tehran')
  })

  it('keeps a row stored before the rule editable, but never lets an edit break it', async () => {
    const h = makeHarness()
    const id = uuidV7()
    await push(h, [
      entry('task', id, {
        title: 'قدیمی',
        timeZone: 'Asia/Tehran',
        dueAt: '2026-10-21T10:00:00.000Z',
      }),
    ])
    // A row an earlier push stored with both due fields.
    h.db
      .prepare("UPDATE tasks SET due_date = '2026-10-21' WHERE id = ?")
      .run(id)

    const [rename] = await push(h, [
      entry('task', id, { title: 'قدیمی، تازه' }, { baseVersion: 1 }),
    ])
    expect(rename).toMatchObject({ ...applied, version: 2 })

    const [broken] = await push(h, [
      entry('task', id, { dueAt: 'garbage' }, { baseVersion: 2 }),
    ])
    expect(broken).toMatchObject(rejected)
  })

  it('still lands a delete-only tombstone', async () => {
    const h = makeHarness()
    const [result] = await push(h, [
      entry('task', uuidV7(), {}, { op: 'delete' }),
    ])
    expect(result).toMatchObject(applied)
  })
})

describe('event invariants on push', () => {
  it('rejects an end before the start, a malformed timing and a duplicate exception', async () => {
    const h = makeHarness()
    const event = (patch: Record<string, unknown>) =>
      entry('event', uuidV7(), { title: 'قرار', ...patch })

    const results = await push(h, [
      event({
        timing: {
          _tag: 'timed',
          start: '2026-10-21T11:00:00.000Z',
          end: '2026-10-21T10:00:00.000Z',
        },
      }),
      event({ timing: { _tag: 'timed', start: 'soon', end: 'later' } }),
      event({ timing: 'tomorrow' }),
      event({ timing: { _tag: 'allDay', date: '2026-02-30' } }),
      event({
        timing: timed,
        recurrence: {
          frequency: 'weekly',
          interval: 1,
          end: { _tag: 'never' },
        },
        exceptions: [0, 1].map(() => ({
          id: uuidV7(),
          instanceId: '2026-10-28',
          action: 'delete',
          overrides: null,
          createdAt: '2026-10-20T09:00:00.000Z',
        })),
      }),
      event({ timing: timed }),
    ])

    // A malformed timing is refused, never silently turned all-day.
    expect(results.slice(0, 5)).toMatchObject([
      rejected,
      rejected,
      rejected,
      rejected,
      rejected,
    ])
    expect(results[5]).toMatchObject(applied)
  })

  it('drops the exceptions when an edit moves the occurrence keys, unless it sets them', async () => {
    const h = makeHarness()
    const exceptions = [
      {
        id: uuidV7(),
        instanceId: '2026-10-28',
        action: 'delete',
        overrides: null,
        createdAt: '2026-10-20T09:00:00.000Z',
      },
    ]
    const series = async (): Promise<string> => {
      const id = uuidV7()
      await push(h, [
        entry('event', id, {
          title: 'کلاس',
          timing: timed,
          timeZone: 'Asia/Tehran',
          recurrence: {
            frequency: 'weekly',
            interval: 1,
            end: { _tag: 'never' },
          },
          exceptions,
        }),
      ])
      return id
    }
    const storedExceptions = (id: string) =>
      JSON.parse(rowOf(h, 'events', id)!.exceptions as string)

    // A later hour on the same days keeps every key.
    const later = await series()
    await push(h, [
      entry(
        'event',
        later,
        {
          timing: {
            _tag: 'timed',
            start: '2026-10-21T12:00:00.000Z',
            end: '2026-10-21T13:00:00.000Z',
          },
        },
        { baseVersion: 1 },
      ),
    ])
    expect(storedExceptions(later)).toEqual(exceptions)

    // Wednesday → Thursday, or a new zone, moves them: cleared.
    const shifted = await series()
    await push(h, [
      entry(
        'event',
        shifted,
        {
          timing: {
            _tag: 'timed',
            start: '2026-10-22T10:00:00.000Z',
            end: '2026-10-22T11:00:00.000Z',
          },
        },
        { baseVersion: 1 },
      ),
    ])
    expect(storedExceptions(shifted)).toEqual([])
    const zoned = await series()
    await push(h, [
      entry('event', zoned, { timeZone: 'Europe/Berlin' }, { baseVersion: 1 }),
    ])
    expect(storedExceptions(zoned)).toEqual([])

    // The web's writes carry the list: what the patch sets stands.
    const explicit = await series()
    await push(h, [
      entry(
        'event',
        explicit,
        { timeZone: 'Europe/Berlin', exceptions },
        { baseVersion: 1 },
      ),
    ])
    expect(storedExceptions(explicit)).toEqual(exceptions)
  })
})

describe('list item invariant on push', () => {
  it('rejects a nameless or blank-named item, and still lands a tombstone', async () => {
    const h = makeHarness()
    const id = uuidV7()

    const results = await push(h, [
      entry('listItem', uuidV7(), { done: true }),
      entry('listItem', id, { name: 'نان' }),
      entry('listItem', uuidV7(), {}, { op: 'delete' }),
    ])
    expect(results).toMatchObject([rejected, applied, applied])

    const [blank] = await push(h, [
      entry('listItem', id, { name: '   ' }, { baseVersion: 1 }),
    ])
    expect(blank).toMatchObject(rejected)
    expect(rowOf(h, 'list_items', id)!.name).toBe('نان')
  })
})
