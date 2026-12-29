import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vite-plus/test'
import { Effect, Layer } from 'effect'
import {
  uuidV7,
  type HouseholdId,
  type SyncEntityRow,
  type SyncEntityType,
  type SyncBootstrapResponse,
  type SyncPullResponse,
  type SyncPushEntry,
  type UserId,
} from '@tali/domain'
import { SyncRepo, SyncRepoLive } from '@tali/sql'
import {
  NoteSearchService,
  NoteSearchServiceLive,
} from '../src/note-search-service.js'
import {
  FEED_RETENTION_MS,
  MAX_ISOLATION_BATCHES,
  SyncService,
  SyncServiceLive,
} from '../src/sync-service.js'
import { makeHarnessCore, nonRejected, type HarnessEnv } from './harness.js'

/**
 * The sync-engine suite: #18's two-device convergence for the dummy aggregate,
 * extended by #34 to the per-entity registry (Task alongside the legacy
 * listItem), plus visibility/authorization, dedupe, CAS and bootstrap.
 *
 * These run the real service + repository SQL against SQLite (D1's engine),
 * through a D1-shaped batch so atomicity and `last_insert_rowid()` behave like
 * production. "Devices" are independent cursors/outboxes hitting the same
 * server, which is exactly what two browsers do.
 */

const NOW = (): string => new Date().toISOString()
const PAST = '2020-01-01T00:00:00.000Z'
const FUTURE = (): string => new Date(Date.now() + 60_000).toISOString()

const HOUSEHOLD = 'household-a' as HouseholdId
const USER_A = 'user-a' as UserId
const USER_B = 'user-b' as UserId
const HOUSEHOLD_B = 'household-b' as HouseholdId
const USER_C = 'user-c' as UserId

const serviceLayer = ({ d1 }: HarnessEnv) =>
  Layer.mergeAll(NoteSearchServiceLive, SyncServiceLive, SyncRepoLive).pipe(
    Layer.provide(d1),
  )

const makeHarness = () => makeHarnessCore(serviceLayer)

type Harness = ReturnType<typeof makeHarness>

const pull = (
  harness: Harness,
  input: {
    readonly userId: string
    readonly householdId: string
    readonly cursor: number
    readonly limit?: number
    readonly epoch?: string
  },
): Promise<SyncPullResponse> =>
  harness.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      return yield* sync.pull(input)
    }),
  )

const push = (
  harness: Harness,
  input: {
    readonly userId: string
    readonly householdId: string
    readonly entries: ReadonlyArray<SyncPushEntry>
  },
) =>
  harness.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      return yield* sync.push(input)
    }),
  )

const bootstrap = (
  harness: Harness,
  input: {
    readonly userId: string
    readonly householdId: string
    readonly offset?: number
    readonly pageToken?: string
    readonly limit?: number
  },
): Promise<SyncBootstrapResponse> =>
  harness.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      return yield* sync.bootstrap(input)
    }),
  )

const entry = (input: {
  readonly entityType?: SyncEntityType
  readonly entityId: string
  readonly baseVersion: number
  readonly patch?: Record<string, unknown>
  readonly op?: 'upsert' | 'delete'
  readonly at?: string
  readonly clientMutationId?: string
  readonly base?: Record<string, unknown>
}): SyncPushEntry => ({
  clientMutationId: input.clientMutationId ?? uuidV7(),
  entityType: input.entityType ?? 'listItem',
  entityId: input.entityId,
  baseVersion: input.baseVersion,
  op: input.op ?? 'upsert',
  patch: input.patch ?? {},
  ...(input.base === undefined ? {} : { base: input.base }),
  clientUpdatedAt: input.at ?? NOW(),
})

/**
 * Run the nightly feed prune at `now` — the write `GET /sync/pull` used to do
 * on every poll. The aged-feed tests drive it explicitly so the pull stays
 * read-only.
 */
const pruneFeed = (harness: Harness, now = new Date()): Promise<void> =>
  harness.run(
    Effect.gen(function* () {
      const sync = yield* SyncRepo
      yield* sync.prune(
        new Date(now.getTime() - FEED_RETENTION_MS).toISOString(),
      )
    }),
  )

/**
 * A full-size push chunk of listItems, with the listed positions replaced by
 * tasks whose project parent does not exist — permanent FK constraint
 * failures. Task and listItem share a dependency rank, so input order (and
 * therefore the position under test) is preserved.
 */
const isolationChunk = (count: number, poisonAt: ReadonlyArray<number>) => {
  const poisoned = new Set(poisonAt)
  const ids = Array.from({ length: count }, () => uuidV7())
  const entries = ids.map((entityId, index) =>
    poisoned.has(index)
      ? entry({
          entityType: 'task',
          entityId,
          baseVersion: 0,
          patch: { title: `poison-${index}`, projectId: uuidV7() },
        })
      : entry({ entityId, baseVersion: 0, patch: { name: `ok-${index}` } }),
  )
  return { ids, entries }
}

const itemOf = (page: SyncPullResponse, entityId: string) =>
  page.items.find(item => item.entityId === entityId)

const feedCount = (db: DatabaseSync): number =>
  (
    db.prepare('SELECT COUNT(*) AS n FROM change_feed').get() as {
      readonly n: number
    }
  ).n

const appliedCount = (db: DatabaseSync): number =>
  (
    db.prepare('SELECT COUNT(*) AS n FROM applied_mutations').get() as {
      readonly n: number
    }
  ).n

/** The stored search row, exactly as FTS5 holds it (folded values). */
const noteIndex = (
  db: DatabaseSync,
  noteId: string,
): { readonly searchTitle: string; readonly searchBody: string } | undefined =>
  db
    .prepare(
      'SELECT search_title AS searchTitle, search_body AS searchBody FROM notes_fts WHERE note_id = ?',
    )
    .get(noteId) as
    | { readonly searchTitle: string; readonly searchBody: string }
    | undefined

/** Note ids the search service returns, scoped like the UI's viewer. */
const searchNotes = (
  harness: Harness,
  query: string,
): Promise<ReadonlyArray<string>> =>
  harness.run(
    Effect.gen(function* () {
      const search = yield* NoteSearchService
      const result = yield* search.search(
        { userId: USER_A, householdId: HOUSEHOLD },
        query,
      )
      return result.hits.map(hit => hit.id)
    }),
  )

/** Insert a note through the push path (the way the web app writes). */
const insertNote = (
  harness: Harness,
  id: string,
  input?: { readonly title?: string; readonly plainText?: string },
) =>
  push(harness, {
    userId: USER_A,
    householdId: HOUSEHOLD,
    entries: [
      entry({
        entityType: 'note',
        entityId: id,
        baseVersion: 0,
        patch: {
          title: input?.title ?? 'خرید',
          plainText: input?.plainText ?? 'نان و پنیر',
          body: { type: 'doc' },
        },
      }),
    ],
  })

/** A device as the client engine models it: a cursor plus a mirror. */
interface Device {
  readonly userId: string
  cursor: number
  readonly mirror: Map<string, SyncEntityRow>
}

const device = (userId: string): Device => ({
  userId,
  cursor: 0,
  mirror: new Map(),
})

/** One client reconcile pass: pull every page, merge it, advance the cursor. */
const syncDevice = async (harness: Harness, current: Device): Promise<void> => {
  for (;;) {
    const page = await pull(harness, {
      userId: current.userId,
      householdId: HOUSEHOLD,
      cursor: current.cursor,
    })
    for (const item of page.items) current.mirror.set(item.entityId, item)
    for (const removed of page.removed) current.mirror.delete(removed.entityId)
    current.cursor = page.nextCursor
    if (!page.hasMore) return
  }
}

describe('sync engine', () => {
  it('converges two devices after offline edits on both sides', async () => {
    const h = makeHarness()
    const a = device(USER_A)
    const b = device(USER_B)
    const id = uuidV7()

    // Device A creates while offline, then pushes and syncs.
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 0,
          patch: { name: 'خرید نان', done: false, order: 0 },
        }),
      ],
    })
    await syncDevice(h, a)
    await syncDevice(h, b)
    expect(a.mirror.get(id)?.data.name).toBe('خرید نان')
    expect(b.mirror.get(id)?.data.name).toBe('خرید نان')

    // A renames offline; B checks it off offline. Neither has seen the other.
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: id, baseVersion: 1, patch: { name: 'نان تازه' } }),
      ],
    })
    const bResult = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [entry({ entityId: id, baseVersion: 1, patch: { done: true } })],
    })
    const bConflict = nonRejected(bResult)
    expect(bConflict._tag).toBe('conflict')
    expect(bConflict.seq).toBeGreaterThan(0)

    // Each device pulls the delta from its own cursor (a push never advances
    // the cursor — see the client engine), then renders the same bytes.
    await syncDevice(h, a)
    await syncDevice(h, b)

    const fromA = a.mirror.get(id)
    const fromB = b.mirror.get(id)
    expect(fromA).toEqual(fromB)
    expect(fromA?.data).toMatchObject({ name: 'نان تازه', done: true })
    expect(fromA?.version).toBe(3)
    expect(a.cursor).toBe(b.cursor)
  })

  it('never reports applied when a concurrent writer wins the compare-and-set', async () => {
    const h = makeHarness()
    const id = uuidV7()
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: id, baseVersion: 0, patch: { name: 'اول' } }),
      ],
    })
    const before = feedCount(h.db)

    // Simulate the race the pre-read cannot see: another writer commits after
    // our pre-read (baseVersion 1) but before our batch.
    h.fake.beforeBatch = () => {
      h.fake.beforeBatch = undefined
      h.db
        .prepare(
          'UPDATE list_items SET version = version + 1, name = ?, updated_at = ? WHERE id = ?',
        )
        .run('نوشته‌ی همسر', NOW(), id)
    }

    const mutation = entry({
      entityId: id,
      baseVersion: 1,
      patch: { name: 'نوشته‌ی من' },
      at: FUTURE(),
    })
    await expect(
      push(h, { userId: USER_A, householdId: HOUSEHOLD, entries: [mutation] }),
    ).rejects.toMatchObject({ _tag: 'SyncContended' })

    // The losing push wrote no feed entry and no ledger row, so it is safe to retry.
    expect(feedCount(h.db)).toBe(before)
    expect(appliedCount(h.db)).toBe(1)

    // The retry resolves against fresh state instead of silently dropping the edit.
    const retry = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [mutation],
    })
    const retryConflict = nonRejected(retry)
    expect(retryConflict._tag).toBe('conflict')
    expect(retryConflict.item?.data.name).toBe('نوشته‌ی من')
    expect(feedCount(h.db)).toBe(before + 1)
  })

  it('resolves same-field races by field-level LWW against the row updatedAt', async () => {
    const h = makeHarness()
    const id = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: id, baseVersion: 0, patch: { name: 'اول' } }),
      ],
    })

    // A's stale edit is older than the row's server updatedAt: it loses.
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 1,
          patch: { name: 'قدیمی' },
          at: PAST,
        }),
      ],
    })

    // B's stale edit is newer: it wins the same field.
    const winner = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 1,
          patch: { name: 'تازه' },
          at: FUTURE(),
        }),
      ],
    })
    expect(winner.results[0]?._tag).toBe('conflict')

    // A third stale, older edit loses and writes no feed entry.
    const before = feedCount(h.db)
    const loser = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 1,
          patch: { name: 'خیلی قدیمی' },
          at: PAST,
        }),
      ],
    })
    const loserResult = nonRejected(loser)
    expect(loserResult._tag).toBe('conflict')
    expect(loserResult.seq).toBe(0)
    expect(feedCount(h.db)).toBe(before)

    const page = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(itemOf(page, id)?.data.name).toBe('تازه')
  })

  it('makes delete win over a concurrent edit (tombstone + recoverable trash)', async () => {
    const h = makeHarness()
    const id = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: id, baseVersion: 0, patch: { name: 'حذف‌شدنی' } }),
      ],
    })

    // B edits while A deletes; the edit is applied first.
    await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 1,
          patch: { name: 'ویرایش' },
          at: FUTURE(),
        }),
      ],
    })
    const deleted = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [entry({ entityId: id, baseVersion: 2, op: 'delete' })],
    })
    expect(deleted.results[0]?._tag).toBe('applied')

    // An offline edit arriving after the tombstone never resurrects the row.
    const resurrect = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 2,
          patch: { name: 'بازگشت' },
          at: FUTURE(),
        }),
      ],
    })
    expect(resurrect.results[0]?._tag).toBe('tombstone')

    const page = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(itemOf(page, id)?.deletedAt).not.toBeNull()
  })

  it('dedupes a replayed push: same mutation id, one feed entry', async () => {
    const h = makeHarness()
    const id = uuidV7()
    const mutation = entry({
      entityId: id,
      baseVersion: 0,
      patch: { name: 'یک‌بار' },
    })

    const first = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [mutation],
    })
    const before = feedCount(h.db)
    const replay = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [mutation],
    })

    const firstResult = nonRejected(first)
    const replayResult = nonRejected(replay)
    expect(firstResult._tag).toBe('applied')
    expect(replayResult._tag).toBe('alreadyApplied')
    expect(replayResult.seq).toBe(firstResult.seq)
    expect(feedCount(h.db)).toBe(before)
  })

  it('scopes the feed to the household and keeps a private row from the spouse', async () => {
    const h = makeHarness()
    const shared = uuidV7()
    const priv = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: shared, baseVersion: 0, patch: { name: 'مشترک' } }),
        entry({
          entityId: priv,
          baseVersion: 0,
          patch: { name: 'خصوصی', visibility: 'private' },
        }),
      ],
    })

    const forB = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(forB.entries.map(item => item.entityId)).toEqual([shared])
    expect(forB.items.map(item => item.entityId)).toEqual([shared])
    // ADR-0011: a row private from creation never reaches the spouse, not
    // even as a removal id (a flip to private still does; see below).
    expect(forB.removed).not.toContainEqual({
      entityType: 'listItem',
      entityId: priv,
    })

    const forA = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(forA.entries.map(item => item.entityId)).toEqual([shared, priv])
    expect(forA.removed).toHaveLength(0)

    // A different household never sees this feed at all.
    const other = uuidV7()
    await push(h, {
      userId: USER_C,
      householdId: HOUSEHOLD_B,
      entries: [
        entry({
          entityId: other,
          baseVersion: 0,
          patch: { name: 'خانه‌ی دیگر' },
        }),
      ],
    })
    const scoped = await pull(h, {
      userId: USER_C,
      householdId: HOUSEHOLD_B,
      cursor: 0,
    })
    expect(scoped.entries.map(item => item.entityId)).toEqual([other])
  })

  it("refuses to write rows outside the pusher's household (including unclaimed rows)", async () => {
    const h = makeHarness()
    const foreign = uuidV7()
    const legacy = uuidV7()
    const now = NOW()

    h.db.exec(`
      INSERT INTO list_items
        (id, name, version, created_at, updated_at, deleted_at,
         owner_id, visibility, household_id)
      VALUES
        ('${foreign}', 'خانه‌ی دیگر', 1, '${now}', '${now}', NULL,
         '${USER_C}', 'shared', '${HOUSEHOLD_B}'),
        ('${legacy}', 'پیش از سینک', 1, '${now}', '${now}', NULL,
         '', 'shared', NULL)
    `)
    const before = feedCount(h.db)

    for (const entityId of [foreign, legacy]) {
      for (const op of ['upsert', 'delete'] as const) {
        await expect(
          push(h, {
            userId: USER_A,
            householdId: HOUSEHOLD,
            entries: [
              entry({ entityId, baseVersion: 1, op, patch: { name: 'نفوذ' } }),
            ],
          }),
        ).rejects.toMatchObject({ _tag: 'SyncEntityForbidden' })
      }
    }

    expect(feedCount(h.db)).toBe(before)
  })

  it('paginates pull and resumes exactly at the last returned seq', async () => {
    const h = makeHarness()
    const ids = [uuidV7(), uuidV7(), uuidV7()]
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: ids.map(entityId =>
        entry({ entityId, baseVersion: 0, patch: { name: entityId } }),
      ),
    })

    const first = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
      limit: 2,
    })
    expect(first.entries).toHaveLength(2)
    expect(first.hasMore).toBe(true)

    const second = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: first.nextCursor,
      limit: 2,
    })
    expect(second.entries).toHaveLength(1)
    expect(second.hasMore).toBe(false)
    expect([
      ...first.entries.map(item => item.entityId),
      ...second.entries.map(item => item.entityId),
    ]).toEqual(ids)
  })

  it('flags a cursor older than the 90-day feed window and bootstraps live rows', async () => {
    const h = makeHarness()
    const old = uuidV7()
    const recent = uuidV7()
    const longAgo = new Date(
      Date.now() - 100 * 24 * 60 * 60 * 1000,
    ).toISOString()

    // A row whose feed entry is already outside the retained window (seq 1).
    h.db.exec(`
      INSERT INTO list_items
        (id, name, version, created_at, updated_at, deleted_at,
         owner_id, visibility, household_id)
      VALUES
        ('${old}', 'کهنه', 1, '${longAgo}', '${longAgo}', NULL,
         '${USER_A}', 'shared', '${HOUSEHOLD}')
    `)
    h.db.exec(`
      INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
      VALUES
        ('${HOUSEHOLD}', 'listItem', '${old}', 'upsert', 1, '${longAgo}', '${USER_A}', 'shared')
    `)

    // A recent push lands at seq 2; the nightly prune leaves seq 2 as the
    // oldest row (a pull no longer prunes).
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: recent, baseVersion: 0, patch: { name: 'تازه' } }),
      ],
    })
    await pruneFeed(h)

    const stale = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(stale.resetRequired).toBe(true)
    expect(stale.entries).toHaveLength(0)
    expect(stale.nextCursor).toBe(0)

    const boot = await h.run(
      Effect.gen(function* () {
        const sync = yield* SyncService
        return yield* sync.bootstrap({
          userId: USER_B,
          householdId: HOUSEHOLD,
          offset: 0,
          limit: 500,
        })
      }),
    )
    // Bootstrap recovers the aged-out live row as well as the recent one.
    expect(boot.items.map(item => item.entityId).sort()).toEqual(
      [old, recent].sort(),
    )
    expect(boot.cursor).toBe(2)

    // The client can then continue incrementally from the bootstrap cursor.
    const next = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: boot.cursor,
    })
    expect(next.resetRequired).toBe(false)
    expect(next.entries).toHaveLength(0)
  })

  it('pages bootstrap by the global order across registry chunks', async () => {
    const h = makeHarness()
    const taskEarly = uuidV7()
    const noteMiddle = uuidV7()
    const taskThird = uuidV7()
    const occasionFourth = uuidV7()
    const noteFifth = uuidV7()
    const taskLast = uuidV7()
    const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`

    // Rows are spread across three compound-SELECT chunks (tasks, notes,
    // occasions) and interleaved in time. A per-chunk `LIMIT limit + 1`
    // instead of the page-end prefix would drop the last rows here.
    h.db.exec(`
      INSERT INTO tasks (id, title, owner_id, household_id, created_at, updated_at, version)
      VALUES
        ('${taskEarly}', 'اول', '${USER_A}', '${HOUSEHOLD}', '${at(1)}', '${at(1)}', 1),
        ('${taskThird}', 'سوم', '${USER_A}', '${HOUSEHOLD}', '${at(3)}', '${at(3)}', 1),
        ('${taskLast}', 'ششم', '${USER_A}', '${HOUSEHOLD}', '${at(6)}', '${at(6)}', 1);
      INSERT INTO notes (id, title, owner_id, household_id, created_at, updated_at, version)
      VALUES
        ('${noteMiddle}', 'دوم', '${USER_A}', '${HOUSEHOLD}', '${at(2)}', '${at(2)}', 1),
        ('${noteFifth}', 'پنجم', '${USER_A}', '${HOUSEHOLD}', '${at(5)}', '${at(5)}', 1);
      INSERT INTO occasions
        (id, title, owner_id, household_id, origin_date, created_at, updated_at, version)
      VALUES
        ('${occasionFourth}', 'چهارم', '${USER_A}', '${HOUSEHOLD}', '2026-01-04',
         '${at(4)}', '${at(4)}', 1)
    `)

    const second = await bootstrap(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      offset: 1,
      limit: 1,
    })
    expect(second.items.map(item => item.entityId)).toEqual([noteMiddle])
    expect(second.nextOffset).toBe(2)
    expect(second.hasMore).toBe(true)

    // Walk every offset: proves the per-chunk prefix is deep enough for a
    // page that starts past each chunk's first few rows.
    const expected = [
      taskEarly,
      noteMiddle,
      taskThird,
      occasionFourth,
      noteFifth,
      taskLast,
    ]
    const seen: Array<string> = []
    for (let offset = 0; offset < expected.length; offset += 1) {
      const page = await bootstrap(h, {
        userId: USER_A,
        householdId: HOUSEHOLD,
        offset,
        limit: 1,
      })
      seen.push(...page.items.map(item => item.entityId))
      expect(page.nextOffset).toBe(offset + 1)
      expect(page.hasMore).toBe(offset < expected.length - 1)
    }
    expect(seen).toEqual(expected)
  })

  it('still requires a reset when every feed entry is outside the window', async () => {
    const h = makeHarness()
    const first = uuidV7()
    const second = uuidV7()
    const longAgo = new Date(
      Date.now() - 100 * 24 * 60 * 60 * 1000,
    ).toISOString()

    // The entire feed has aged out: without a retained high-water marker the
    // cursor's staleness would be undetectable and those rows silently missing.
    h.db.exec(`
      INSERT INTO list_items
        (id, name, version, created_at, updated_at, deleted_at,
         owner_id, visibility, household_id)
      VALUES
        ('${first}', 'اول', 1, '${longAgo}', '${longAgo}', NULL,
         '${USER_A}', 'shared', '${HOUSEHOLD}'),
        ('${second}', 'دوم', 1, '${longAgo}', '${longAgo}', NULL,
         '${USER_A}', 'shared', '${HOUSEHOLD}')
    `)
    h.db.exec(`
      INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
      VALUES
        ('${HOUSEHOLD}', 'listItem', '${first}', 'upsert', 1, '${longAgo}', '${USER_A}', 'shared'),
        ('${HOUSEHOLD}', 'listItem', '${second}', 'upsert', 1, '${longAgo}', '${USER_A}', 'shared')
    `)

    await pruneFeed(h)
    const stale = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(stale.resetRequired).toBe(true)

    const boot = await h.run(
      Effect.gen(function* () {
        const sync = yield* SyncService
        return yield* sync.bootstrap({
          userId: USER_B,
          householdId: HOUSEHOLD,
          offset: 0,
          limit: 500,
        })
      }),
    )
    expect(boot.items.map(item => item.entityId).sort()).toEqual(
      [first, second].sort(),
    )
    expect(boot.cursor).toBe(2)

    // Bootstrapping once is enough: the retained marker keeps it from looping.
    const next = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: boot.cursor,
    })
    expect(next.resetRequired).toBe(false)
    expect(next.entries).toHaveLength(0)
  })

  it('does not prune the feed on a pull: an aged row survives the poll', async () => {
    const h = makeHarness()
    const old = uuidV7()
    const recent = uuidV7()
    const longAgo = new Date(
      Date.now() - 100 * 24 * 60 * 60 * 1000,
    ).toISOString()

    // A feed row outside the 90-day window, exactly the shape the poll used to
    // delete on every request (two DELETEs per poll).
    h.db.exec(`
      INSERT INTO list_items
        (id, name, version, created_at, updated_at, deleted_at,
         owner_id, visibility, household_id)
      VALUES
        ('${old}', 'کهنه', 1, '${longAgo}', '${longAgo}', NULL,
         '${USER_A}', 'shared', '${HOUSEHOLD}')
    `)
    h.db.exec(`
      INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
      VALUES
        ('${HOUSEHOLD}', 'listItem', '${old}', 'upsert', 1, '${longAgo}', '${USER_A}', 'shared')
    `)
    // The old poll also pruned `applied_mutations`; this aged row must survive
    // too, or a replay guard would silently lose its window.
    h.db.exec(`
      INSERT INTO applied_mutations
        (client_mutation_id, household_id, entity_type, entity_id,
         server_version, seq, created_at)
      VALUES
        ('aged-mutation', '${HOUSEHOLD}', 'listItem', '${old}', 1, 1, '${longAgo}')
    `)
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: recent, baseVersion: 0, patch: { name: 'تازه' } }),
      ],
    })

    const feedRowsBefore = feedCount(h.db)
    expect(feedRowsBefore).toBe(2)

    const page = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(page.resetRequired).toBe(false)
    expect(page.entries.map(item => item.entityId)).toEqual([old, recent])

    // The 100-day-old row is still there after the pull: a poll only reads.
    expect(
      (
        h.db
          .prepare('SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = ?')
          .get(old) as { readonly n: number }
      ).n,
    ).toBe(1)
    expect(feedCount(h.db)).toBe(feedRowsBefore)
    expect(
      (
        h.db
          .prepare(
            "SELECT COUNT(*) AS n FROM applied_mutations WHERE client_mutation_id = 'aged-mutation'",
          )
          .get() as { readonly n: number }
      ).n,
    ).toBe(1)
    expect(appliedCount(h.db)).toBe(2)
  })

  // ── #34: the registry, exercised through Task alongside listItem ───────────

  it('converges a Task edited offline on both devices', async () => {
    const h = makeHarness()
    const a = device(USER_A)
    const b = device(USER_B)
    const id = uuidV7()

    // A creates the task offline and pushes it.
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 0,
          patch: { title: 'خرید هدیه', dueDate: '2026-10-22' },
        }),
      ],
    })
    await syncDevice(h, a)
    await syncDevice(h, b)
    expect(a.mirror.get(id)?.data.status).toBe('todo')
    expect(b.mirror.get(id)?.data.title).toBe('خرید هدیه')

    // A renames offline; B completes it offline. Neither has seen the other.
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 1,
          patch: { title: 'خرید کادو' },
        }),
      ],
    })
    const bResult = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 1,
          patch: { status: 'done' },
          at: FUTURE(),
        }),
      ],
    })
    const bConflict = nonRejected(bResult)
    expect(bConflict._tag).toBe('conflict')
    expect(bConflict.item?.data.status).toBe('done')
    // The completion stamp is server-side and part of the synced row.
    expect(bConflict.item?.data.completedAt).toEqual(expect.any(String))

    await syncDevice(h, a)
    await syncDevice(h, b)

    const fromA = a.mirror.get(id)
    const fromB = b.mirror.get(id)
    expect(fromA).toEqual(fromB)
    // Field-level LWW: A's rename and B's completion both survive.
    expect(fromA?.data).toMatchObject({ title: 'خرید کادو', status: 'done' })
    expect(fromA?.version).toBe(3)
    expect(a.cursor).toBe(b.cursor)
  })

  it('lets a task completion beat a concurrent rename (done-wins)', async () => {
    const h = makeHarness()
    const id = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 0,
          patch: { title: 'اول' },
        }),
      ],
    })
    await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 1,
          patch: { status: 'done' },
          at: FUTURE(),
        }),
      ],
    })
    // A's rename is *newer* than the completion but must not reopen the task.
    const rename = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 1,
          patch: { title: 'دوم' },
          at: new Date(Date.now() + 120_000).toISOString(),
        }),
      ],
    })
    const renameResult = nonRejected(rename)
    expect(renameResult._tag).toBe('conflict')
    expect(renameResult.item?.data).toMatchObject({
      title: 'دوم',
      status: 'done',
    })

    // Replying against the current version can still reopen it (not a conflict).
    const reopen = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 3,
          patch: { status: 'todo' },
        }),
      ],
    })
    const reopenResult = nonRejected(reopen)
    expect(reopenResult._tag).toBe('applied')
    expect(reopenResult.item?.data.status).toBe('todo')
    expect(reopenResult.item?.data.completedAt).toBeNull()
  })

  it('authorizes Task rows: private owner-only, shared household-wide, foreign unwritable', async () => {
    const h = makeHarness()
    const shared = uuidV7()
    const priv = uuidV7()
    const foreign = uuidV7()
    const now = NOW()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: shared,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
        entry({
          entityType: 'task',
          entityId: priv,
          baseVersion: 0,
          patch: { title: 'خصوصی', visibility: 'private' },
        }),
      ],
    })
    h.db.exec(`
      INSERT INTO tasks (id, title, owner_id, household_id, created_at, updated_at, version)
      VALUES ('${foreign}', 'خانه‌ی دیگر', '${USER_C}', '${HOUSEHOLD_B}', '${now}', '${now}', 1)
    `)

    const forB = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      forB.items
        .filter(item => item.entityType === 'task')
        .map(item => item.entityId),
    ).toEqual([shared])
    // Private from creation: not even its id reaches the other member.
    expect(forB.removed).not.toContainEqual({
      entityType: 'task',
      entityId: priv,
    })

    const boot = await h.run(
      Effect.gen(function* () {
        const sync = yield* SyncService
        return yield* sync.bootstrap({
          userId: USER_B,
          householdId: HOUSEHOLD,
          offset: 0,
          limit: 500,
        })
      }),
    )
    expect(
      boot.items
        .filter(item => item.entityType === 'task')
        .map(item => item.entityId),
    ).toEqual([shared])

    // A spouse's private task is not writable.
    for (const op of ['upsert', 'delete'] as const) {
      await expect(
        push(h, {
          userId: USER_B,
          householdId: HOUSEHOLD,
          entries: [
            entry({
              entityType: 'task',
              entityId: priv,
              baseVersion: 1,
              op,
              patch: { title: 'نفوذ' },
            }),
          ],
        }),
      ).rejects.toMatchObject({ _tag: 'SyncEntityForbidden' })
    }

    // A shared task is.
    const edit = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: shared,
          baseVersion: 1,
          patch: { title: 'از سوی همسر' },
        }),
      ],
    })
    const editResult = nonRejected(edit)
    expect(editResult._tag).toBe('applied')
    expect(editResult.item?.data.title).toBe('از سوی همسر')

    // A row in another household is never writable, even when shared.
    await expect(
      push(h, {
        userId: USER_A,
        householdId: HOUSEHOLD,
        entries: [
          entry({
            entityType: 'task',
            entityId: foreign,
            baseVersion: 1,
            patch: { title: 'نفوذ' },
          }),
        ],
      }),
    ).rejects.toMatchObject({ _tag: 'SyncEntityForbidden' })

    // B's own private task exists for B only.
    const own = uuidV7()
    await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: own,
          baseVersion: 0,
          patch: { title: 'مال من', visibility: 'private' },
        }),
      ],
    })
    const forA = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(forA.items.map(item => item.entityId)).not.toContain(own)
  })

  it('returns a retryable conflict when a Task loses the compare-and-set', async () => {
    const h = makeHarness()
    const id = uuidV7()
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: id,
          baseVersion: 0,
          patch: { title: 'اول' },
        }),
      ],
    })
    const before = feedCount(h.db)

    // Another writer commits after our pre-read (baseVersion 1) but before our batch.
    h.fake.beforeBatch = () => {
      h.fake.beforeBatch = undefined
      h.db
        .prepare(
          'UPDATE tasks SET version = version + 1, title = ?, updated_at = ? WHERE id = ?',
        )
        .run('نوشته‌ی همسر', NOW(), id)
    }

    const mutation = entry({
      entityType: 'task',
      entityId: id,
      baseVersion: 1,
      patch: { title: 'نوشته‌ی من' },
      at: FUTURE(),
    })
    await expect(
      push(h, { userId: USER_A, householdId: HOUSEHOLD, entries: [mutation] }),
    ).rejects.toMatchObject({ _tag: 'SyncContended' })
    expect(feedCount(h.db)).toBe(before)

    const retry = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [mutation],
    })
    const retryConflict = nonRejected(retry)
    expect(retryConflict._tag).toBe('conflict')
    expect(retryConflict.item?.data.title).toBe('نوشته‌ی من')
    expect(feedCount(h.db)).toBe(before + 1)
  })

  it('hydrates every registered aggregate on pull and bootstrap', async () => {
    const h = makeHarness()
    const ids: Record<string, string> = {
      task: uuidV7(),
      project: uuidV7(),
      tag: uuidV7(),
      list: uuidV7(),
      listItem: uuidV7(),
      note: uuidV7(),
      event: uuidV7(),
    }
    const patches: Record<string, Record<string, unknown>> = {
      task: { title: 'کار', dueDate: '2026-10-22' },
      project: { title: 'خانه' },
      tag: { name: 'فوری' },
      list: { title: 'هفتگی' },
      listItem: { name: 'شیر', done: false, order: 0 },
      note: { title: 'ایده', body: { type: 'doc' }, plainText: 'ایده' },
      event: {
        title: 'قرار',
        timing: { _tag: 'allDay', date: '2026-10-22' },
        timeZone: 'Asia/Tehran',
      },
    }
    const types = Object.keys(ids) as ReadonlyArray<SyncEntityType>

    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: types.map(entityType =>
        entry({
          entityType,
          entityId: ids[entityType]!,
          baseVersion: 0,
          patch: patches[entityType]!,
        }),
      ),
    })
    expect(result.results.every(entry => entry._tag === 'applied')).toBe(true)
    // Every entry of the push lands in ONE D1 batch (§4.2).
    expect(h.fake.batchCalls).toBe(1)

    const page = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    for (const entityType of types) {
      const item = page.items.find(row => row.entityType === entityType)
      expect(item?.entityId).toBe(ids[entityType])
    }
    const task = page.items.find(row => row.entityType === 'task')
    expect(task?.data).toMatchObject({
      title: 'کار',
      status: 'todo',
      priority: 'medium',
      timeZone: 'UTC',
    })
    const note = page.items.find(row => row.entityType === 'note')
    expect(note?.data.body).toEqual({ type: 'doc' })
    const list = page.items.find(row => row.entityType === 'list')
    expect(list?.data).toMatchObject({
      title: 'هفتگی',
      sort: 'manual',
      checkedPlacement: 'bottom',
    })

    const boot = await h.run(
      Effect.gen(function* () {
        const sync = yield* SyncService
        return yield* sync.bootstrap({
          userId: USER_A,
          householdId: HOUSEHOLD,
          offset: 0,
          limit: 500,
        })
      }),
    )
    expect(boot.items.map(item => item.entityType).sort()).toEqual(
      [...types].sort(),
    )
  })

  it('speaks the real ListItem wire shape and writes only the real columns', async () => {
    const h = makeHarness()
    const id = uuidV7()
    const listId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 0,
          patch: { name: 'نان', done: true, order: 3 },
        }),
      ],
    })
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 0,
          patch: { title: 'فهرست' },
        }),
      ],
    })
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityId: id,
          baseVersion: 1,
          patch: { done: false, listId },
        }),
      ],
    })

    const page = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    const item = page.items.find(row => row.entityId === id)
    // The wire payload is the aggregate's own vocabulary: name/done/order.
    expect(item?.data).toMatchObject({
      name: 'نان',
      done: false,
      order: 3,
      listId,
    })

    const row = h.db
      .prepare(
        'SELECT name, done, ordering, checked_at, list_id FROM list_items WHERE id = ?',
      )
      .get(id) as {
      readonly name: string
      readonly done: number
      readonly ordering: number
      readonly checked_at: string | null
      readonly list_id: string | null
    }
    expect(row).toMatchObject({
      name: 'نان',
      done: 0,
      ordering: 3,
      checked_at: null,
      list_id: listId,
    })
  })

  it("chunks IN lookups below D1's bound-parameter ceiling", async () => {
    const h = makeHarness()
    // More refs than one statement may bind: the dedupe pre-read, the entity
    // hydration and a full pull/bootstrap page all build `IN` lists.
    const ids = Array.from({ length: 150 }, () => uuidV7())

    const pushed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: ids.map(entityId =>
        entry({ entityId, baseVersion: 0, patch: { name: entityId } }),
      ),
    })
    expect(pushed.results).toHaveLength(ids.length)
    expect(pushed.results.every(result => result._tag === 'applied')).toBe(true)

    const page = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
      limit: 500,
    })
    expect(page.items).toHaveLength(ids.length)

    const boot = await h.run(
      Effect.gen(function* () {
        const sync = yield* SyncService
        return yield* sync.bootstrap({
          userId: USER_A,
          householdId: HOUSEHOLD,
          offset: 0,
          limit: 500,
        })
      }),
    )
    expect(boot.items).toHaveLength(ids.length)
    expect(new Set(boot.items.map(item => item.entityId)).size).toBe(ids.length)
  })

  it('rejects an entity type with no registry definition', async () => {
    // Every current `ItemType` now has a registry entry (occasion was the last
    // one), so this guards the seam a future aggregate crosses: its enum value
    // can exist on the wire before its definition lands. The cast models that
    // pre-registration state; the service must still refuse it, not fall
    // through to a missing definition.
    const h = makeHarness()
    await expect(
      push(h, {
        userId: USER_A,
        householdId: HOUSEHOLD,
        entries: [
          entry({
            entityType: 'attachment' as SyncEntityType,
            entityId: uuidV7(),
            baseVersion: 0,
            patch: { title: 'پیوست' },
          }),
        ],
      }),
    ).rejects.toMatchObject({
      _tag: 'UnsupportedSyncEntity',
      entityType: 'attachment',
    })
  })

  it('guards patch values and rejects an insert the aggregate cannot accept', async () => {
    const h = makeHarness()

    // A value that fails its field guard is dropped, not written: the default applies.
    const guarded = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: { title: 'کار', status: 'archived', ownerId: 'someone-else' },
        }),
      ],
    })
    const guardedResult = nonRejected(guarded)
    expect(guardedResult._tag).toBe('applied')
    expect(guardedResult.item?.data).toMatchObject({
      status: 'todo',
      ownerId: USER_A,
    })

    // A task cannot exist without a title (FR-TASK-01); the schema rejects it
    // as a *per-entry* rejection, so the valid entry in the same push applies.
    const before = feedCount(h.db)
    const valid = uuidV7()
    const rejected = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: { title: '' },
        }),
        entry({
          entityType: 'listItem',
          entityId: valid,
          baseVersion: 0,
          patch: { name: 'سالم' },
        }),
      ],
    })
    expect(rejected.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'InvalidPatch',
    })
    const validResult = nonRejected(rejected, 1)
    expect(validResult._tag).toBe('applied')
    expect(validResult.item?.data.name).toBe('سالم')
    expect(feedCount(h.db)).toBe(before + 1)
  })

  // ── M4: one unappliable entry must not wedge the outbox chunk ──────────────

  it('rejects a duplicate live tag name without wedging the rest of the push', async () => {
    const h = makeHarness()
    const existing = uuidV7()
    const duplicate = uuidV7()

    // The spouse's tag is already live in the household.
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'tag',
          entityId: existing,
          baseVersion: 0,
          patch: { name: 'فوری' },
        }),
      ],
    })
    const beforeFeed = feedCount(h.db)
    const beforeApplied = appliedCount(h.db)

    const mutation = entry({
      entityType: 'tag',
      entityId: duplicate,
      baseVersion: 0,
      patch: { name: 'فوری' },
    })
    const healthy = uuidV7()
    const result = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        mutation,
        entry({
          entityType: 'listItem',
          entityId: healthy,
          baseVersion: 0,
          patch: { name: 'سالم' },
        }),
      ],
    })

    // The duplicate tag is rejected on its own; the healthy entry still applies.
    expect(result.results).toHaveLength(2)
    expect(result.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'UniqueViolation',
      entityId: duplicate,
    })
    expect(result.results[1]?._tag).toBe('applied')
    expect(result.results[1]?.entityId).toBe(healthy)
    // Exactly one feed row and one ledger row came from the healthy entry.
    expect(feedCount(h.db)).toBe(beforeFeed + 1)
    expect(appliedCount(h.db)).toBe(beforeApplied + 1)
    // The duplicate id never landed; the spouse's row is still the only tag.
    expect(
      (
        h.db.prepare('SELECT COUNT(*) AS n FROM tags').get() as {
          readonly n: number
        }
      ).n,
    ).toBe(1)

    // Replaying the rejected entry is a no-op, and the next pass is not wedged.
    const replay = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [mutation],
    })
    expect(replay.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'UniqueViolation',
    })
    expect(feedCount(h.db)).toBe(beforeFeed + 1)
    expect(appliedCount(h.db)).toBe(beforeApplied + 1)

    const after = uuidV7()
    const next = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: after,
          baseVersion: 0,
          patch: { name: 'بعدی' },
        }),
      ],
    })
    expect(next.results[0]?._tag).toBe('applied')
  })

  it('orders parents before children so a project+task push succeeds in one batch', async () => {
    const h = makeHarness()
    const projectId = uuidV7()
    const taskId = uuidV7()

    // The task arrives first in the request but its FK parent is also here.
    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 0,
          patch: { title: 'کار', projectId },
        }),
        entry({
          entityType: 'project',
          entityId: projectId,
          baseVersion: 0,
          patch: { title: 'خانه' },
        }),
      ],
    })

    expect(result.results.map(row => row._tag)).toEqual(['applied', 'applied'])
    // Ordering inside the one batch is what makes the FK satisfiable.
    expect(h.fake.batchCalls).toBe(1)
    const task = h.db
      .prepare('SELECT project_id FROM tasks WHERE id = ?')
      .get(taskId) as { readonly project_id: string }
    expect(task.project_id).toBe(projectId)
  })

  it('rejects a task whose project parent is missing instead of failing the request', async () => {
    const h = makeHarness()
    const taskId = uuidV7()
    const healthy = uuidV7()
    const before = feedCount(h.db)

    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 0,
          patch: { title: 'یتیم', projectId: uuidV7() },
        }),
        entry({
          entityType: 'listItem',
          entityId: healthy,
          baseVersion: 0,
          patch: { name: 'سالم' },
        }),
      ],
    })

    expect(result.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'ForeignKeyViolation',
      entityId: taskId,
    })
    expect(result.results[1]?._tag).toBe('applied')
    expect(feedCount(h.db)).toBe(before + 1)
    expect(
      (
        h.db
          .prepare('SELECT COUNT(*) AS n FROM tasks WHERE id = ?')
          .get(taskId) as { readonly n: number }
      ).n,
    ).toBe(0)
  })

  // ── M4 follow-up: bounded bisection, not an O(entries) isolation sweep ─────

  it('isolates one poison entry among 200 within MAX_ISOLATION_BATCHES', async () => {
    const h = makeHarness()

    // The happy path is unchanged: a full chunk still commits in one batch.
    const healthy = Array.from({ length: 200 }, () => uuidV7())
    const happy = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: healthy.map(entityId =>
        entry({ entityId, baseVersion: 0, patch: { name: entityId } }),
      ),
    })
    expect(happy.results.every(result => result._tag === 'applied')).toBe(true)
    expect(h.fake.batchCalls).toBe(1)

    h.fake.batchCalls = 0
    const beforeFeed = feedCount(h.db)
    const beforeApplied = appliedCount(h.db)
    const { ids, entries } = isolationChunk(200, [100])

    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries,
    })

    expect(result.results).toHaveLength(200)
    expect(result.results[100]).toMatchObject({
      _tag: 'rejected',
      code: 'ForeignKeyViolation',
      entityId: ids[100],
    })
    expect(result.results.filter(row => row._tag === 'applied')).toHaveLength(
      199,
    )
    // Bisection needs 16 batches for one bad entry in 200 — not 201.
    expect(h.fake.batchCalls).toBe(16)
    expect(h.fake.batchCalls).toBeLessThanOrEqual(MAX_ISOLATION_BATCHES)
    expect(feedCount(h.db)).toBe(beforeFeed + 199)
    expect(appliedCount(h.db)).toBe(beforeApplied + 199)
  })

  it('isolates a poison entry in first, middle and last position', async () => {
    const h = makeHarness()

    for (const position of [0, 100, 199]) {
      h.fake.batchCalls = 0
      const { ids, entries } = isolationChunk(200, [position])
      const result = await push(h, {
        userId: USER_A,
        householdId: HOUSEHOLD,
        entries,
      })

      expect(result.results[position]).toMatchObject({
        _tag: 'rejected',
        code: 'ForeignKeyViolation',
        entityId: ids[position],
      })
      expect(result.results.filter(row => row._tag === 'applied')).toHaveLength(
        199,
      )
      expect(h.fake.batchCalls).toBeLessThanOrEqual(MAX_ISOLATION_BATCHES)
    }
  })

  it('isolates two poison entries without a per-entry sweep', async () => {
    const h = makeHarness()
    const beforeFeed = feedCount(h.db)
    const beforeApplied = appliedCount(h.db)
    const { ids, entries } = isolationChunk(200, [0, 199])

    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries,
    })

    expect(result.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'ForeignKeyViolation',
      entityId: ids[0],
    })
    expect(result.results[199]).toMatchObject({
      _tag: 'rejected',
      code: 'ForeignKeyViolation',
      entityId: ids[199],
    })
    expect(result.results.filter(row => row._tag === 'applied')).toHaveLength(
      198,
    )
    // Two bad entries at opposite ends of the chunk: 31 batches, still bounded.
    expect(h.fake.batchCalls).toBe(31)
    expect(h.fake.batchCalls).toBeLessThanOrEqual(MAX_ISOLATION_BATCHES)
    expect(feedCount(h.db)).toBe(beforeFeed + 198)
    expect(appliedCount(h.db)).toBe(beforeApplied + 198)
  })

  it('returns AttributionLimit instead of wedging when the batch budget is exhausted', async () => {
    const h = makeHarness()
    const { entries } = isolationChunk(200, [0, 100, 199])

    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries,
    })

    // The push still completes: no retryable failure, no unbounded fan-out.
    expect(result.results).toHaveLength(200)
    expect(h.fake.batchCalls).toBe(MAX_ISOLATION_BATCHES)
    expect(
      result.results.every(
        row => row._tag === 'applied' || row._tag === 'rejected',
      ),
    ).toBe(true)
    const limited = result.results.filter(
      row => row._tag === 'rejected' && row.code === 'AttributionLimit',
    )
    expect(limited.length).toBeGreaterThan(0)
    // Every entry the server said it applied is in the feed and ledger exactly once.
    const applied = result.results.filter(row => row._tag === 'applied').length
    expect(feedCount(h.db)).toBe(applied)
    expect(appliedCount(h.db)).toBe(applied)
  })

  it('propagates a non-constraint failure from the attribution path as retryable', async () => {
    const h = makeHarness()
    const { entries } = isolationChunk(200, [100])

    // The full batch fails on the poison's constraint; the very next
    // attribution batch hits a transient network failure. That must escape as
    // retryable, never as a per-entry rejection the client would ack.
    let seen = 0
    h.fake.beforeBatch = () => {
      seen += 1
      if (seen === 2)
        throw new Error('D1_ERROR: network connection lost: NETWORK')
    }

    await expect(
      push(h, { userId: USER_A, householdId: HOUSEHOLD, entries }),
    ).rejects.toMatchObject({ _tag: 'SqlError' })
    expect(feedCount(h.db)).toBe(0)
    expect(appliedCount(h.db)).toBe(0)

    h.fake.beforeBatch = undefined
    h.fake.batchCalls = 0
    const retry = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries,
    })
    expect(retry.results.filter(row => row._tag === 'applied')).toHaveLength(
      199,
    )
    expect(retry.results[100]?._tag).toBe('rejected')
    expect(h.fake.batchCalls).toBeLessThanOrEqual(MAX_ISOLATION_BATCHES)
  })

  it('replays a partially isolated push exactly once', async () => {
    const h = makeHarness()
    const { entries } = isolationChunk(200, [100])

    const first = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries,
    })
    expect(first.results.filter(row => row._tag === 'applied')).toHaveLength(
      199,
    )
    const feedAfterFirst = feedCount(h.db)
    const appliedAfterFirst = appliedCount(h.db)

    h.fake.batchCalls = 0
    const replay = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries,
    })
    expect(
      replay.results.filter(row => row._tag === 'alreadyApplied'),
    ).toHaveLength(199)
    expect(replay.results[100]).toMatchObject({
      _tag: 'rejected',
      code: 'ForeignKeyViolation',
    })
    expect(feedCount(h.db)).toBe(feedAfterFirst)
    expect(appliedCount(h.db)).toBe(appliedAfterFirst)
    // Only the rejected entry was re-attempted.
    expect(h.fake.batchCalls).toBe(2)
  })

  it('keeps a delete tombstone retryable when the row appears after the pre-read', async () => {
    const h = makeHarness()
    const id = uuidV7()

    // A `delete` for an unseen row is inserted as a tombstone. Another writer
    // creates that row between our pre-read and our batch, so the insert is
    // suppressed by ON CONFLICT DO NOTHING. That is a lost race, not an
    // unappliable entry: the retry sees the live row and deletes it.
    h.fake.beforeBatch = () => {
      h.fake.beforeBatch = undefined
      h.db
        .prepare(
          `INSERT INTO list_items
             (id, name, done, ordering, version, created_at, updated_at, deleted_at,
              household_id, owner_id, visibility, type, tag_ids)
           VALUES (?, ?, 0, 0, 1, ?, ?, NULL, ?, ?, 'shared', 'listItem', '[]')`,
        )
        .run(id, 'همسر', NOW(), NOW(), HOUSEHOLD, USER_B)
    }

    const mutation = entry({
      entityId: id,
      baseVersion: 0,
      op: 'delete',
      patch: {},
    })
    await expect(
      push(h, { userId: USER_A, householdId: HOUSEHOLD, entries: [mutation] }),
    ).rejects.toMatchObject({ _tag: 'SyncContended' })
    expect(feedCount(h.db)).toBe(0)

    // The retry resolves against the row that now exists and tombstones it,
    // instead of silently dropping the user's delete.
    const retry = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [mutation],
    })
    const retryResult = nonRejected(retry)
    expect(retryResult._tag).toBe('applied')
    expect(retryResult.item?.deletedAt).not.toBeNull()
  })

  it('keeps non-constraint failures retryable instead of rejecting the entry', async () => {
    const h = makeHarness()
    const id = uuidV7()

    // A transient D1 failure must not be isolated into a per-entry rejection:
    // that would tell the client to drop a mutation that is perfectly valid.
    h.fake.beforeBatch = () => {
      h.fake.beforeBatch = undefined
      throw new Error('D1_ERROR: network connection lost: NETWORK')
    }

    const mutation = entry({
      entityId: id,
      baseVersion: 0,
      patch: { name: 'سالم' },
    })
    await expect(
      push(h, { userId: USER_A, householdId: HOUSEHOLD, entries: [mutation] }),
    ).rejects.toMatchObject({ _tag: 'SqlError' })
    expect(feedCount(h.db)).toBe(0)
    expect(appliedCount(h.db)).toBe(0)

    const retry = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [mutation],
    })
    expect(retry.results[0]?._tag).toBe('applied')
  })

  // ── Note search index: no rewrite when the text cannot change ────────────

  it("indexes an inserted note in the write's own batch", async () => {
    const h = makeHarness()
    const id = uuidV7()
    await insertNote(h, id)

    expect(h.fake.batchStatementCounts).toEqual([5])
    expect(noteIndex(h.db, id)).toEqual({
      searchTitle: 'خرید',
      searchBody: 'نان و پنیر',
    })
    expect(await searchNotes(h, 'پنیر')).toEqual([id])
  })

  it('keeps the search row untouched for pin, tag and archive changes', async () => {
    const h = makeHarness()
    const id = uuidV7()
    await insertNote(h, id)
    const indexed = noteIndex(h.db, id)
    expect(indexed).toBeDefined()

    const tagIds = [uuidV7(), uuidV7()]
    for (const tagId of tagIds)
      h.db
        .prepare(
          'INSERT INTO tags(id,name,owner_id,household_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        )
        .run(tagId, tagId, USER_A, HOUSEHOLD, NOW(), NOW())
    const metadataChanges = [
      { patch: { isPinned: true }, column: 'is_pinned', expected: 1 },
      {
        patch: { tagIds },
        column: 'tag_ids',
        expected: JSON.stringify(tagIds),
      },
      { patch: { isArchived: true }, column: 'is_archived', expected: 1 },
    ] as const

    let baseVersion = 1
    for (const change of metadataChanges) {
      const beforeFeed = feedCount(h.db)
      h.fake.batchStatementCounts.length = 0

      const result = await push(h, {
        userId: USER_A,
        householdId: HOUSEHOLD,
        entries: [
          entry({
            entityType: 'note',
            entityId: id,
            baseVersion,
            patch: change.patch,
          }),
        ],
      })

      expect(result.results[0]?._tag).toBe('applied')
      // Row + feed + ledger. Only a tag edit needs the join replacement.
      expect(h.fake.batchStatementCounts).toEqual([
        change.column === 'tag_ids' ? 5 : 3,
      ])
      if (change.column === 'tag_ids') {
        expect(
          h.db
            .prepare('SELECT tag_id FROM item_tags WHERE item_id=?')
            .all(id)
            .map(row => row.tag_id)
            .sort(),
        ).toEqual([...tagIds].sort())
      }
      // The note row still lands and the feed still tells other devices.
      const row = h.db
        .prepare(`SELECT ${change.column} AS value FROM notes WHERE id = ?`)
        .get(id) as { readonly value: unknown }
      expect(row.value).toEqual(change.expected)
      expect(feedCount(h.db)).toBe(beforeFeed + 1)
      expect(noteIndex(h.db, id)).toEqual(indexed)

      baseVersion += 1
    }
  })

  it('re-indexes a title-only change and finds the note by the new title', async () => {
    const h = makeHarness()
    const id = uuidV7()
    await insertNote(h, id)
    h.fake.batchStatementCounts.length = 0

    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'note',
          entityId: id,
          baseVersion: 1,
          patch: { title: 'سفر' },
        }),
      ],
    })

    expect(result.results[0]?._tag).toBe('applied')
    expect(h.fake.batchStatementCounts).toEqual([5])
    expect(await searchNotes(h, 'سفر')).toEqual([id])
    expect(await searchNotes(h, 'خرید')).toEqual([])
    expect(noteIndex(h.db, id)?.searchTitle).toBe('سفر')
    // The body was merged, not dropped, so its text is still searchable.
    expect(await searchNotes(h, 'پنیر')).toEqual([id])
  })

  it('re-indexes a body-only change and finds the note by the new text', async () => {
    const h = makeHarness()
    const id = uuidV7()
    await insertNote(h, id)
    h.fake.batchStatementCounts.length = 0

    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'note',
          entityId: id,
          baseVersion: 1,
          patch: { plainText: 'بلیط هواپیما', body: { type: 'doc' } },
        }),
      ],
    })

    expect(result.results[0]?._tag).toBe('applied')
    expect(h.fake.batchStatementCounts).toEqual([5])
    expect(await searchNotes(h, 'بلیط')).toEqual([id])
    expect(await searchNotes(h, 'پنیر')).toEqual([])
    expect(noteIndex(h.db, id)?.searchBody).toBe('بلیط هواپیما')
    // The title was merged, not dropped, so its text is still searchable.
    expect(await searchNotes(h, 'خرید')).toEqual([id])
  })

  it('requires a reset for a non-zero cursor against an empty feed', async () => {
    const h = makeHarness()
    // The trash purge can remove the last feed row at ~30 days; a mirror that
    // still holds the purged row must be told to re-bootstrap.
    h.db.exec('DELETE FROM change_feed')

    const fresh = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(fresh.resetRequired).toBe(false)

    const stale = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 7,
    })
    expect(stale.resetRequired).toBe(true)
    expect(stale.entries).toEqual([])
    expect(stale.nextCursor).toBe(7)
  })
})

describe('restored database (sync epoch)', () => {
  const epochOf = (h: Harness): string =>
    (
      h.db.prepare('SELECT epoch FROM sync_meta WHERE id = 1').get() as {
        readonly epoch: string
      }
    ).epoch

  const seedOne = async (h: Harness): Promise<number> => {
    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({ entityId: uuidV7(), baseVersion: 0, patch: { name: 'شیر' } }),
      ],
    })
    return result.cursor
  }

  it('requires a reset for a cursor ahead of the newest feed row', async () => {
    const h = makeHarness()
    const seq = await seedOne(h)

    // The restored feed ends at `seq`; this device had already pulled past it.
    const ahead = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: seq + 5,
    })
    expect(ahead.resetRequired).toBe(true)
    expect(ahead.entries).toEqual([])
    expect(ahead.nextCursor).toBe(seq + 5)

    const current = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: seq,
    })
    expect(current.resetRequired).toBe(false)
  })

  it('returns the epoch from pull and bootstrap, and resets a client on a different one', async () => {
    const h = makeHarness()
    const epoch = epochOf(h)
    expect(epoch).toMatch(/^[0-9a-f]{32}$/)
    const seq = await seedOne(h)

    const boot = await bootstrap(h, { userId: USER_A, householdId: HOUSEHOLD })
    expect(boot.epoch).toBe(epoch)
    expect(boot.cursor).toBe(seq)

    const same = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
      epoch,
    })
    expect(same.resetRequired).toBe(false)
    expect(same.epoch).toBe(epoch)
    expect(same.items).toHaveLength(1)

    // A restore rotated the epoch and new writes moved the feed past the old
    // cursor: only the epoch can still tell the two histories apart.
    h.db.exec(
      'UPDATE sync_meta SET epoch = lower(hex(randomblob(16))) WHERE id = 1',
    )
    await seedOne(h)
    const stale = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: seq,
      epoch,
    })
    expect(stale.resetRequired).toBe(true)
    expect(stale.entries).toEqual([])
    expect(stale.epoch).toBe(epochOf(h))
    expect(stale.epoch).not.toBe(epoch)
  })

  it('keeps serving a client that predates the epoch (no epoch sent)', async () => {
    const h = makeHarness()
    const seq = await seedOne(h)
    h.db.exec(
      'UPDATE sync_meta SET epoch = lower(hex(randomblob(16))) WHERE id = 1',
    )
    const second = await seedOne(h)

    const legacy = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: seq,
    })
    expect(legacy.resetRequired).toBe(false)
    expect(legacy.items).toHaveLength(1)
    expect(legacy.nextCursor).toBe(second)
  })
})

describe('bootstrap keyset paging', () => {
  /** Walk every page by token; returns the ids in delivery order. */
  const walk = async (
    h: Harness,
    limit: number,
    between?: (page: number, delivered: ReadonlyArray<string>) => void,
  ): Promise<ReadonlyArray<string>> => {
    const ids: Array<string> = []
    let pageToken: string | undefined
    for (let page = 0; page < 100; page += 1) {
      const result = await bootstrap(h, {
        userId: USER_A,
        householdId: HOUSEHOLD,
        limit,
        ...(pageToken === undefined ? {} : { pageToken }),
      })
      ids.push(...result.items.map(item => item.entityId))
      if (!result.hasMore) {
        expect(result.nextPageToken).toBeUndefined()
        return ids
      }
      expect(result.nextPageToken).toBeDefined()
      pageToken = result.nextPageToken
      between?.(page, ids)
    }
    throw new Error('bootstrap never finished')
  }

  /** Tasks and notes that all share one `updated_at` (ties across tables). */
  const seedTies = (h: Harness, count: number): ReadonlyArray<string> => {
    const at = '2026-02-01T00:00:00.000Z'
    const ids: Array<string> = []
    for (let index = 0; index < count; index += 1) {
      const id = uuidV7()
      ids.push(id)
      const table = index % 2 === 0 ? 'tasks' : 'notes'
      h.db.exec(`
        INSERT INTO ${table} (id, title, owner_id, household_id, created_at, updated_at, version)
        VALUES ('${id}', 'ردیف ${index}', '${USER_A}', '${HOUSEHOLD}', '${at}', '${at}', 1)
      `)
    }
    return ids
  }

  it('returns every row exactly once across pages, ties on updated_at included', async () => {
    const h = makeHarness()
    const ids = seedTies(h, 7)
    const early = uuidV7()
    h.db.exec(`
      INSERT INTO occasions
        (id, title, owner_id, household_id, origin_date, created_at, updated_at, version)
      VALUES ('${early}', 'زودتر', '${USER_A}', '${HOUSEHOLD}', '2026-01-04',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)
    `)

    for (const limit of [1, 2, 3, 500]) {
      const seen = await walk(h, limit)
      expect(seen).toHaveLength(ids.length + 1)
      expect(new Set(seen).size).toBe(seen.length)
      expect(seen[0]).toBe(early)
      expect([...seen].sort()).toEqual([...ids, early].sort())
    }
  })

  it('does not lose a row when an earlier row is updated between page requests', async () => {
    const h = makeHarness()
    const ids = seedTies(h, 6)

    // After the first page, a row the device already received is updated
    // (it moves to the end of the order). Offset paging shifted every later
    // row one place left and skipped the one at the page boundary.
    let moved: string | undefined
    const seen = await walk(h, 2, (page, delivered) => {
      if (page !== 0) return
      moved = delivered[0]
      for (const table of ['tasks', 'notes']) {
        h.db
          .prepare(
            `UPDATE ${table} SET updated_at = '2026-03-01T00:00:00.000Z', version = 2 WHERE id = ?`,
          )
          .run(moved ?? '')
      }
    })

    expect(moved).toBeDefined()
    // Every row arrives; the updated one is delivered again at its new position.
    expect(new Set(seen)).toEqual(new Set(ids))
    expect(seen.filter(id => id === moved)).toHaveLength(2)
  })

  it('still pages by the legacy offset for clients that predate the token', async () => {
    const h = makeHarness()
    const ids = seedTies(h, 5)
    const seen: Array<string> = []
    let offset = 0
    for (;;) {
      const page = await bootstrap(h, {
        userId: USER_A,
        householdId: HOUSEHOLD,
        offset,
        limit: 2,
      })
      seen.push(...page.items.map(item => item.entityId))
      expect(page.nextOffset).toBe(offset + page.items.length)
      if (!page.hasMore) break
      offset = page.nextOffset
    }
    expect([...seen].sort()).toEqual([...ids].sort())
  })
})

describe('visibility policy (ADR-0011)', () => {
  it("rejects a patch that sets a household aggregate's fixed visibility", async () => {
    const h = makeHarness()
    const projectId = uuidV7()
    const tagId = uuidV7()

    const fixed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'project',
          entityId: projectId,
          baseVersion: 0,
          patch: { title: 'خانه', visibility: 'private' },
        }),
        entry({
          entityType: 'tag',
          entityId: tagId,
          baseVersion: 0,
          patch: { name: 'کار', visibility: 'private' },
        }),
      ],
    })
    expect(fixed.results).toMatchObject([
      { _tag: 'rejected', code: 'VisibilityFixed' },
      { _tag: 'rejected', code: 'VisibilityFixed' },
    ])

    // The same creates without a visibility apply and resolve to shared.
    const created = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'project',
          entityId: projectId,
          baseVersion: 0,
          patch: { title: 'خانه' },
        }),
        entry({
          entityType: 'tag',
          entityId: tagId,
          baseVersion: 0,
          patch: { name: 'کار' },
        }),
      ],
    })
    expect(created.results.map(result => result._tag)).toEqual([
      'applied',
      'applied',
    ])

    const page = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      page.items.find(item => item.entityId === projectId)?.data.visibility,
    ).toBe('shared')
    expect(
      page.items.find(item => item.entityId === tagId)?.data.visibility,
    ).toBe('shared')
  })

  it('acknowledges a replay without disclosing a now-private row', async () => {
    const h = makeHarness()
    const entityId = uuidV7()
    const save = (
      userId: string,
      baseVersion: number,
      patch: Record<string, unknown>,
    ) =>
      push(h, {
        userId,
        householdId: HOUSEHOLD,
        entries: [entry({ entityType: 'task', entityId, baseVersion, patch })],
      })
    await save(USER_A, 0, { title: 'مشترک' })
    const edit = entry({
      entityType: 'task',
      entityId,
      baseVersion: 1,
      patch: { title: 'ویرایش' },
    })
    const request = { userId: USER_B, householdId: HOUSEHOLD, entries: [edit] }
    expect(nonRejected(await push(h, request))._tag).toBe('applied')
    expect(
      nonRejected(
        await save(USER_A, 2, { visibility: 'private', title: 'خصوصی' }),
      )._tag,
    ).toBe('applied')
    const replay = nonRejected(await push(h, request))
    expect(replay._tag).toBe('alreadyApplied')
    expect(replay.item).toBeUndefined()
  })

  it('rejects a missing tag without writing stale note metadata', async () => {
    const h = makeHarness()
    const entityId = uuidV7()
    await insertNote(h, entityId)
    const before = feedCount(h.db)
    const result = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'note',
          entityId,
          baseVersion: 1,
          patch: { tagIds: [uuidV7()] },
        }),
      ],
    })
    expect(result.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'InvalidPatch',
    })
    expect(feedCount(h.db)).toBe(before)
  })

  it('lets only the owner un-share a shared row', async () => {
    const h = makeHarness()
    const taskId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
      ],
    })

    const flip = await push(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 1,
          patch: { visibility: 'private' },
        }),
      ],
    })
    expect(flip.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'VisibilityForbidden',
    })

    const owner = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      owner.items.find(item => item.entityId === taskId)?.data.visibility,
    ).toBe('shared')

    // The owner can un-share it; the partner's next pull removes it.
    const unshared = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 1,
          patch: { visibility: 'private' },
        }),
      ],
    })
    expect(unshared.results[0]?._tag).toBe('applied')
    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(partner.items.find(item => item.entityId === taskId)).toBeUndefined()
    expect(partner.removed).toContainEqual({
      entityType: 'task',
      entityId: taskId,
    })
  })

  it('never sends the partner a removal id for a row private from creation', async () => {
    const h = makeHarness()
    const taskId = uuidV7()
    const listId = uuidV7()
    const itemId = uuidV7()
    const habitId = uuidV7()
    const habitEntryId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 0,
          patch: { title: 'خصوصی', visibility: 'private' },
        }),
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 0,
          patch: { title: 'فهرست', visibility: 'private' },
        }),
        entry({
          entityType: 'habit',
          entityId: habitId,
          baseVersion: 0,
          patch: {
            title: 'ورزش',
            frequency: { _tag: 'daily' },
            timeZone: 'UTC',
            visibility: 'private',
          },
        }),
      ],
    })
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'شیر', listId },
        }),
        entry({
          entityType: 'habitEntry',
          entityId: habitEntryId,
          baseVersion: 0,
          patch: {
            habitId,
            localDate: '2026-10-20',
            timeZone: 'UTC',
            status: 'done',
          },
        }),
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 1,
          patch: { title: 'باز هم خصوصی' },
        }),
      ],
    })
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 2,
          op: 'delete',
        }),
      ],
    })

    const ids = [taskId, listId, itemId, habitId, habitEntryId]
    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(partner.removed).toEqual([])
    for (const id of ids) expect(JSON.stringify(partner)).not.toContain(id)

    // The owner still gets every row (the deleted task as a tombstone).
    const owner = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(owner.removed).toEqual([])
    expect(new Set(owner.items.map(item => item.entityId))).toEqual(
      new Set(ids),
    )

    // A feed row from before migration 0017 has no recorded predecessor, so
    // it keeps the old behaviour and is sent as a removal.
    h.db
      .prepare(
        "UPDATE change_feed SET prev_visibility = 'unknown' WHERE entity_id = ?",
      )
      .run(taskId)
    const legacy = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(legacy.removed).toEqual([{ entityType: 'task', entityId: taskId }])
  })

  it('removes an un-shared row once, then keeps its private edits from the partner', async () => {
    const h = makeHarness()
    const taskId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
      ],
    })
    const held = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(held.items.map(item => item.entityId)).toEqual([taskId])

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 1,
          patch: { visibility: 'private' },
        }),
      ],
    })
    const unshared = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: held.nextCursor,
    })
    expect(unshared.items).toEqual([])
    expect(unshared.removed).toEqual([{ entityType: 'task', entityId: taskId }])

    // Later private edits are private activity: no further removal ids.
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'task',
          entityId: taskId,
          baseVersion: 2,
          patch: { title: 'حالا خصوصی' },
        }),
      ],
    })
    const after = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: unshared.nextCursor,
    })
    expect(after.removed).toEqual([])
    expect(JSON.stringify(after)).not.toContain(taskId)
  })

  it("inherits a list item's visibility from its list and refuses to widen it", async () => {
    const h = makeHarness()
    const listId = uuidV7()
    const privateItem = uuidV7()
    const sharedItem = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 0,
          patch: { title: 'خصوصی', visibility: 'private' },
        }),
      ],
    })

    const widened = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: sharedItem,
          baseVersion: 0,
          patch: { name: 'نمی‌شود', listId, visibility: 'shared' },
        }),
      ],
    })
    expect(widened.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'VisibilityInherited',
    })

    const inherited = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: privateItem,
          baseVersion: 0,
          patch: { name: 'نان', listId },
        }),
      ],
    })
    expect(inherited.results[0]?._tag).toBe('applied')

    const page = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      page.items.find(item => item.entityId === privateItem)?.data.visibility,
    ).toBe('private')

    // A shared list may still carry a narrower private item.
    const sharedList = uuidV7()
    const narrowItem = uuidV7()
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: sharedList,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
      ],
    })
    const narrowed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: narrowItem,
          baseVersion: 0,
          patch: {
            name: 'خصوصی من',
            listId: sharedList,
            visibility: 'private',
          },
        }),
      ],
    })
    expect(narrowed.results[0]?._tag).toBe('applied')
    const sharedPage = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      sharedPage.items.find(item => item.entityId === narrowItem),
    ).toBeUndefined()
  })

  it("resolves a delete-only tombstone through the aggregate's policy", async () => {
    const h = makeHarness()
    const noteId = uuidV7()
    const reminderId = uuidV7()

    const deleted = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'note',
          entityId: noteId,
          baseVersion: 0,
          op: 'delete',
        }),
        entry({
          entityType: 'reminder',
          entityId: reminderId,
          baseVersion: 0,
          op: 'delete',
        }),
      ],
    })
    expect(deleted.results.map(result => result._tag)).toEqual([
      'applied',
      'applied',
    ])

    const page = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      page.items.find(item => item.entityId === noteId)?.data.visibility,
    ).toBe('private')
    expect(
      page.items.find(item => item.entityId === reminderId)?.data.visibility,
    ).toBe('private')
  })
})

describe('legacy visibility converges on the next write (ADR-0011)', () => {
  it('rewrites a legacy private household row to shared', async () => {
    const h = makeHarness()
    const projectId = uuidV7()
    const now = NOW()

    h.db
      .prepare(
        `INSERT INTO projects
        (id, type, title, owner_id, household_id, visibility, color, created_at, updated_at, version, deleted_at)
       VALUES (?, 'project', 'قدیمی', ?, ?, 'private', NULL, ?, ?, 1, NULL)`,
      )
      .run(projectId, USER_A, HOUSEHOLD, now, now)

    const pushed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'project',
          entityId: projectId,
          baseVersion: 1,
          patch: { title: 'تازه' },
        }),
      ],
    })
    expect(pushed.results[0]?._tag).toBe('applied')
    expect(
      h.db
        .prepare('SELECT visibility FROM projects WHERE id = ?')
        .get(projectId),
    ).toMatchObject({ visibility: 'shared' })

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      partner.items.find(item => item.entityId === projectId)?.data.visibility,
    ).toBe('shared')
  })

  it('rewrites a legacy private habit entry to its shared habit', async () => {
    const h = makeHarness()
    const habitId = uuidV7()
    const entryId = uuidV7()
    const now = NOW()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'habit',
          entityId: habitId,
          baseVersion: 0,
          patch: {
            title: 'عادت مشترک',
            frequency: { _tag: 'daily' },
            timeZone: 'UTC',
            visibility: 'shared',
          },
        }),
      ],
    })
    h.db
      .prepare(
        `INSERT INTO habit_entries
        (id, habit_id, owner_id, household_id, visibility, local_date, time_zone, status, created_at, updated_at, version, deleted_at)
       VALUES (?, ?, ?, ?, 'private', '2026-10-20', 'UTC', 'done', ?, ?, 1, NULL)`,
      )
      .run(entryId, habitId, USER_A, HOUSEHOLD, now, now)

    const pushed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'habitEntry',
          entityId: entryId,
          baseVersion: 1,
          patch: { status: 'partial' },
        }),
      ],
    })
    expect(pushed.results[0]?._tag).toBe('applied')
    expect(
      h.db
        .prepare('SELECT visibility FROM habit_entries WHERE id = ?')
        .get(entryId),
    ).toMatchObject({ visibility: 'shared' })

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      partner.items.find(item => item.entityId === entryId)?.data.visibility,
    ).toBe('shared')
  })
})

describe('inherited visibility is parent-gated (ADR-0011)', () => {
  const bootstrapAs = (h: ReturnType<typeof makeHarness>, userId: string) =>
    h.run(
      Effect.gen(function* () {
        const sync = yield* SyncService
        return yield* sync.bootstrap({
          userId,
          householdId: HOUSEHOLD,
          offset: 0,
          limit: 500,
        })
      }),
    )

  it("removes a habit's entries from the partner's pull and bootstrap on un-share", async () => {
    const h = makeHarness()
    const habitId = uuidV7()
    const entryId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'habit',
          entityId: habitId,
          baseVersion: 0,
          patch: {
            title: 'عادت مشترک',
            frequency: { _tag: 'daily' },
            timeZone: 'UTC',
            visibility: 'shared',
          },
        }),
      ],
    })
    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'habitEntry',
          entityId: entryId,
          baseVersion: 0,
          patch: {
            habitId,
            localDate: '2026-10-20',
            timeZone: 'UTC',
            status: 'done',
          },
        }),
      ],
    })

    const before = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      before.items.find(item => item.entityId === entryId)?.data.visibility,
    ).toBe('shared')

    const unshared = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'habit',
          entityId: habitId,
          baseVersion: 1,
          patch: { visibility: 'private' },
        }),
      ],
    })
    expect(unshared.results[0]?._tag).toBe('applied')

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      partner.items.find(item => item.entityId === entryId),
    ).toBeUndefined()
    expect(partner.removed).toContainEqual({
      entityType: 'habitEntry',
      entityId: entryId,
    })

    const boot = await bootstrapAs(h, USER_B)
    expect(boot.items.find(item => item.entityId === entryId)).toBeUndefined()
  })

  it("removes a list's items from the partner's pull and bootstrap on un-share", async () => {
    const h = makeHarness()
    const listId = uuidV7()
    const itemId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'نان', listId },
        }),
      ],
    })

    const before = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      before.items.find(item => item.entityId === itemId)?.data.visibility,
    ).toBe('shared')

    const unshared = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 1,
          patch: { visibility: 'private' },
        }),
      ],
    })
    expect(unshared.results[0]?._tag).toBe('applied')

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(partner.items.find(item => item.entityId === itemId)).toBeUndefined()
    expect(partner.removed).toContainEqual({
      entityType: 'listItem',
      entityId: itemId,
    })

    const boot = await bootstrapAs(h, USER_B)
    expect(boot.items.find(item => item.entityId === itemId)).toBeUndefined()
  })

  it('resolves a same-push habit un-share against the new parent', async () => {
    const h = makeHarness()
    const habitId = uuidV7()
    const entryId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'habit',
          entityId: habitId,
          baseVersion: 0,
          patch: {
            title: 'عادت',
            frequency: { _tag: 'daily' },
            timeZone: 'UTC',
            visibility: 'shared',
          },
        }),
      ],
    })

    const both = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'habit',
          entityId: habitId,
          baseVersion: 1,
          patch: { visibility: 'private' },
        }),
        entry({
          entityType: 'habitEntry',
          entityId: entryId,
          baseVersion: 0,
          patch: {
            habitId,
            localDate: '2026-10-20',
            timeZone: 'UTC',
            status: 'done',
          },
        }),
      ],
    })
    expect(both.results.map(result => result._tag)).toEqual([
      'applied',
      'applied',
    ])
    expect(
      h.db
        .prepare('SELECT visibility FROM habit_entries WHERE id = ?')
        .get(entryId),
    ).toMatchObject({ visibility: 'private' })

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      partner.items.find(item => item.entityId === entryId),
    ).toBeUndefined()
    expect(partner.removed).toContainEqual({
      entityType: 'habitEntry',
      entityId: entryId,
    })
  })

  it('resolves a same-push list un-share against the new parent', async () => {
    const h = makeHarness()
    const listId = uuidV7()
    const itemId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 0,
          patch: { title: 'فهرست' },
        }),
      ],
    })

    const both = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 1,
          patch: { visibility: 'private' },
        }),
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'مورد', listId },
        }),
      ],
    })
    expect(both.results.map(result => result._tag)).toEqual([
      'applied',
      'applied',
    ])
    expect(
      h.db
        .prepare('SELECT visibility FROM list_items WHERE id = ?')
        .get(itemId),
    ).toMatchObject({ visibility: 'private' })

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(partner.items.find(item => item.entityId === itemId)).toBeUndefined()
  })

  it('forces an explicitly shared orphan list item private', async () => {
    const h = makeHarness()
    const itemId = uuidV7()

    const pushed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'یتیم', visibility: 'shared' },
        }),
      ],
    })
    expect(pushed.results[0]?._tag).toBe('applied')
    expect(
      h.db
        .prepare('SELECT visibility FROM list_items WHERE id = ?')
        .get(itemId),
    ).toMatchObject({ visibility: 'private' })

    const own = await pull(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(
      own.items.find(item => item.entityId === itemId)?.data.visibility,
    ).toBe('private')

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(partner.items.find(item => item.entityId === itemId)).toBeUndefined()
    // Private from creation, so the partner never learns its id either.
    expect(partner.removed).not.toContainEqual({
      entityType: 'listItem',
      entityId: itemId,
    })
  })

  it('re-resolves the new parent when an item moves lists', async () => {
    const h = makeHarness()
    const sharedList = uuidV7()
    const privateList = uuidV7()
    const itemId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: sharedList,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
        entry({
          entityType: 'list',
          entityId: privateList,
          baseVersion: 0,
          patch: { title: 'خصوصی', visibility: 'private' },
        }),
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'مورد', listId: sharedList },
        }),
      ],
    })

    const moved = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 1,
          patch: { listId: privateList },
        }),
      ],
    })
    expect(moved.results[0]?._tag).toBe('applied')
    expect(
      h.db
        .prepare('SELECT visibility FROM list_items WHERE id = ?')
        .get(itemId),
    ).toMatchObject({ visibility: 'private' })

    const partner = await pull(h, {
      userId: USER_B,
      householdId: HOUSEHOLD,
      cursor: 0,
    })
    expect(partner.items.find(item => item.entityId === itemId)).toBeUndefined()
  })

  it("rejects clearing an item's list parent", async () => {
    const h = makeHarness()
    const listId = uuidV7()
    const itemId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: listId,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'مورد', listId },
        }),
      ],
    })

    const cleared = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 1,
          patch: { listId: null },
        }),
      ],
    })
    expect(cleared.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'ParentNotFound',
    })
    expect(
      h.db
        .prepare('SELECT visibility, list_id FROM list_items WHERE id = ?')
        .get(itemId),
    ).toMatchObject({ visibility: 'shared', list_id: listId })
  })

  it('rejects a list item that names a missing list', async () => {
    const h = makeHarness()
    const itemId = uuidV7()

    const pushed = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'یتیم', listId: uuidV7(), visibility: 'shared' },
        }),
      ],
    })
    expect(pushed.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'ParentNotFound',
    })
    expect(
      h.db.prepare('SELECT id FROM list_items WHERE id = ?').get(itemId),
    ).toBeUndefined()
  })

  it('rejects a move that asks for shared under the new private list', async () => {
    const h = makeHarness()
    const sharedList = uuidV7()
    const privateList = uuidV7()
    const itemId = uuidV7()

    await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'list',
          entityId: sharedList,
          baseVersion: 0,
          patch: { title: 'مشترک' },
        }),
        entry({
          entityType: 'list',
          entityId: privateList,
          baseVersion: 0,
          patch: { title: 'خصوصی', visibility: 'private' },
        }),
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 0,
          patch: { name: 'مورد', listId: sharedList },
        }),
      ],
    })

    const moved = await push(h, {
      userId: USER_A,
      householdId: HOUSEHOLD,
      entries: [
        entry({
          entityType: 'listItem',
          entityId: itemId,
          baseVersion: 1,
          patch: { listId: privateList, visibility: 'shared' },
        }),
      ],
    })
    expect(moved.results[0]).toMatchObject({
      _tag: 'rejected',
      code: 'VisibilityInherited',
    })
  })
})

describe('three-way field merge (§6)', () => {
  const task = (
    entityId: string,
    baseVersion: number,
    patch: Record<string, unknown>,
    options: { readonly base?: Record<string, unknown>; readonly at?: string },
  ) =>
    entry({
      entityType: 'task',
      entityId,
      baseVersion,
      patch,
      ...options,
    })

  const pushAs = (h: Harness, userId: string, entries: Array<SyncPushEntry>) =>
    push(h, { userId, householdId: HOUSEHOLD, entries })

  const seedTask = async (h: Harness): Promise<string> => {
    const id = uuidV7()
    await pushAs(h, USER_A, [
      task(id, 0, { title: 'اول', priority: 'medium' }, {}),
    ])
    return id
  }

  it('keeps an older offline edit of a field nobody else changed', async () => {
    const h = makeHarness()
    const id = await seedTask(h)

    // B changes the priority and lands first, with a correct clock.
    await pushAs(h, USER_B, [
      task(id, 1, { priority: 'high' }, { base: { priority: 'medium' } }),
    ])
    // A renamed offline earlier (an older clock), and syncs last.
    const rename = nonRejected(
      await pushAs(h, USER_A, [
        task(id, 1, { title: 'دوم' }, { base: { title: 'اول' }, at: PAST }),
      ]),
    )
    expect(rename._tag).toBe('conflict')
    expect(rename.item?.data).toMatchObject({ title: 'دوم', priority: 'high' })
  })

  it('settles a real same-field race by LWW, with a future clock clamped to now', async () => {
    const h = makeHarness()
    const id = await seedTask(h)
    await pushAs(h, USER_B, [
      task(id, 1, { title: 'ب' }, { base: { title: 'اول' } }),
    ])

    // Both changed the title: the older edit loses.
    const older = nonRejected(
      await pushAs(h, USER_A, [
        task(id, 1, { title: 'الف' }, { base: { title: 'اول' }, at: PAST }),
      ]),
    )
    expect(older._tag).toBe('conflict')
    expect(older.item?.data.title).toBe('ب')

    // A row stamped ahead of this isolate's clock (another isolate's skew):
    // a device clock further ahead still cannot beat it, because the edit
    // time is clamped to the server's now.
    h.db
      .prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
      .run(new Date(Date.now() + 30_000).toISOString(), id)
    const fast = nonRejected(
      await pushAs(h, USER_A, [
        task(
          id,
          1,
          { title: 'ساعت تند' },
          {
            base: { title: 'اول' },
            at: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ),
      ]),
    )
    expect(fast.item?.data.title).toBe('ب')
  })

  it('keeps whole-patch LWW for an entry without a base (older clients)', async () => {
    const h = makeHarness()
    const id = await seedTask(h)
    await pushAs(h, USER_B, [task(id, 1, { priority: 'high' }, {})])

    const legacy = nonRejected(
      await pushAs(h, USER_A, [task(id, 1, { title: 'دوم' }, { at: PAST })]),
    )
    expect(legacy._tag).toBe('conflict')
    expect(legacy.item?.data).toMatchObject({ title: 'اول', priority: 'high' })
  })

  it('still lets a completion win and a delete win', async () => {
    const h = makeHarness()
    const id = await seedTask(h)
    await pushAs(h, USER_B, [
      task(id, 1, { status: 'done' }, { base: { status: 'todo' } }),
    ])

    // A newer reopen-to-doing races the completion: done wins.
    const doing = nonRejected(
      await pushAs(h, USER_A, [
        task(
          id,
          1,
          { status: 'doing', title: 'سوم' },
          { base: { status: 'todo', title: 'اول' } },
        ),
      ]),
    )
    expect(doing.item?.data).toMatchObject({ status: 'done', title: 'سوم' })

    // B deletes; A's offline edit with a matching base cannot resurrect it.
    await pushAs(h, USER_B, [
      entry({ entityType: 'task', entityId: id, baseVersion: 3, op: 'delete' }),
    ])
    const revived = nonRejected(
      await pushAs(h, USER_A, [
        task(id, 3, { priority: 'low' }, { base: { priority: 'medium' } }),
      ]),
    )
    expect(revived._tag).toBe('tombstone')
  })
})

it('keeps all 100 feed facts but only one current note', async () => {
  const h = makeHarness(),
    scope = { userId: USER_A, householdId: HOUSEHOLD }
  const id = uuidV7()
  for (let i = 0; i < 100; i++) {
    const text = 'ن'.repeat(1000) + i
    await push(h, {
      ...scope,
      entries: [
        entry({
          entityType: 'note',
          entityId: id,
          baseVersion: i,
          patch: {
            title: 'a',
            body: {
              type: 'doc',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text }] },
              ],
            },
            plainText: text,
          },
        }),
      ],
    })
  }
  const page = await pull(h, { ...scope, cursor: 0 })
  expect(page.entries).toHaveLength(100)
  expect(page.items).toHaveLength(1)
  expect(page.items[0]?.version).toBe(100)
  expect(page.nextCursor).toBe(page.entries[99]?.seq)
})

it('preserves simultaneous note edits and derives search text from the chosen body', async () => {
  const h = makeHarness()
  const scope = { userId: USER_A, householdId: HOUSEHOLD }
  const id = uuidV7()
  const body = (text: string) => ({
    type: 'doc',
    content: [{ type: 'text', text }],
  })
  const save = (version: number, text: string) =>
    push(h, {
      ...scope,
      entries: [
        entry({
          entityType: 'note',
          entityId: id,
          baseVersion: version,
          patch: { body: body(text), plainText: 'wrong' },
          ...(version === 0 ? {} : { base: { body: body('original') } }),
        }),
      ],
    })
  await save(0, 'original')
  await save(1, 'first')
  await save(1, 'second')
  const page = await pull(h, { ...scope, cursor: 0 })
  expect(page.items[0]?.data).toMatchObject({
    body: body('first'),
    plainText: 'first',
  })
})

it('resumes a byte-limited pull at the first unconsumed key', async () => {
  const h = makeHarness()
  const scope = { userId: USER_A, householdId: HOUSEHOLD }
  const ids = [uuidV7(), uuidV7(), uuidV7()]
  for (const id of ids)
    await insertNote(h, id, { plainText: 'ن'.repeat(140000) })
  let cursor = 0
  for (const id of ids) {
    const page = await pull(h, { ...scope, cursor })
    expect(page.items.map(row => row.entityId)).toEqual([id])
    expect(page.hasMore).toBe(id !== ids[2])
    cursor = page.nextCursor
  }
})
