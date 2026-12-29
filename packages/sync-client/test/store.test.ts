import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vite-plus/test'
import { uuidV7 } from '@tali/domain'
import { openLocalStore } from '../src/local-store/store'
import type { LocalStore, ServerRow } from '../src/local-store/types'

const freshUser = (): string => `user-${uuidV7()}`

const open = async (userId: string): Promise<LocalStore> =>
  openLocalStore(userId)

const writeName = (
  store: LocalStore,
  entityId: string,
  name: string,
  now = new Date().toISOString(),
) =>
  store.writeLocal({
    entityType: 'listItem',
    entityId,
    op: 'upsert',
    patch: { name },
    now,
  })

const serverRow = (
  entityId: string,
  version: number,
  name: string,
): ServerRow => ({
  entityType: 'listItem',
  entityId,
  version,
  updatedAt: '2026-10-19T08:00:00.000Z',
  deletedAt: null,
  data: { name },
})

describe('local store', () => {
  it('writes the mirror row and the outbox entry together', async () => {
    const store = await open(freshUser())
    const id = uuidV7()

    const row = await writeName(store, id, 'خرید نان')

    expect(row.entityId).toBe(id)
    expect(row.version).toBe(0)
    expect(row.deletedAt).toBeNull()
    expect(row.data).toEqual({ name: 'خرید نان' })

    expect(await store.list('listItem')).toHaveLength(1)
    const pending = await store.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      entityType: 'listItem',
      entityId: id,
      baseVersion: 0,
      op: 'upsert',
      patch: { name: 'خرید نان' },
    })
    expect(pending[0]!.clientMutationId).toMatch(/^[0-9a-f-]{36}$/)

    store.close()
  })

  it('survives a reload: a new connection sees the write and its queued mutation', async () => {
    const userId = freshUser()
    const id = uuidV7()

    const first = await open(userId)
    await writeName(first, id, 'تمرین صبح')
    first.close()

    const second = await open(userId)
    const rows = await second.list('listItem')
    const pending = await second.pending()

    expect(rows.map(row => row.data.name)).toEqual(['تمرین صبح'])
    expect(pending).toHaveLength(1)
    expect(pending[0]!.entityId).toBe(id)
    second.close()
  })

  it('folds unsent upserts for one row without inventing a server version', async () => {
    const store = await open(freshUser())
    const id = uuidV7()

    await writeName(store, id, 'اول', '2026-10-20T09:00:00.000Z')
    const [first] = await store.pending()
    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      patch: { done: true },
      now: '2026-10-20T09:00:01.000Z',
    })

    const [row] = await store.list('listItem')
    expect(row!.version).toBe(0)
    expect(row!.data).toEqual({ name: 'اول', done: true })

    // Neither write invents a server version: the folded entry still
    // references the last version the client saw (0), and the push engine
    // rewrites any later anchor from the result of this one (sync-protocol
    // §4.1/§4.3).
    const pending = await store.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      seq: first!.seq,
      clientMutationId: first!.clientMutationId,
      baseVersion: 0,
      op: 'upsert',
      patch: { name: 'اول', done: true },
      clientUpdatedAt: '2026-10-20T09:00:01.000Z',
      sent: false,
    })
    store.close()
  })

  it('records the pre-edit value of each patched field as the base', async () => {
    const store = await open(freshUser())
    const id = uuidV7()

    // A create has no row to be based on.
    await writeName(store, id, 'اول')
    expect((await store.pending())[0]!.base).toBeUndefined()
    const [created] = await store.pending()
    await store.markSent([created!.clientMutationId])
    await store.ack([created!.clientMutationId], [serverRow(id, 1, 'اول')])

    // An edit of a synced row records what the row said before it; a field
    // the row lacks is based on `null`.
    await writeName(store, id, 'دوم')
    expect((await store.pending())[0]!.base).toEqual({ name: 'اول' })

    // Folding keeps the earliest base of a field and adds newly touched ones.
    await writeName(store, id, 'سوم')
    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      patch: { done: true },
    })
    const pending = await store.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      patch: { name: 'سوم', done: true },
      base: { name: 'اول', done: null },
    })
    store.close()
  })

  it('keeps an entry without a base base-less when a later edit folds in', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await writeName(store, id, 'اول')
    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      patch: { done: true },
    })
    const pending = await store.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]!.base).toBeUndefined()
    store.close()
  })

  it('keeps the chain serial once an entry has been sent', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await writeName(store, id, 'اول', '2026-10-20T09:00:00.000Z')
    const [first] = await store.pending()

    // A push may already have applied this entry; its patch is frozen.
    await store.markSent([first!.clientMutationId])
    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      patch: { done: true },
      now: '2026-10-20T09:00:01.000Z',
    })

    const pending = await store.pending()
    expect(pending).toHaveLength(2)
    expect(pending[0]).toMatchObject({
      clientMutationId: first!.clientMutationId,
      patch: { name: 'اول' },
      sent: true,
    })
    expect(pending[1]).toMatchObject({
      op: 'upsert',
      patch: { done: true },
      baseVersion: 0,
      sent: false,
    })
    store.close()
  })

  it('reads only the head of the outbox: one entry per entity, up to the limit', async () => {
    const store = await open(freshUser())
    const first = uuidV7()
    const second = uuidV7()
    const third = uuidV7()

    await writeName(store, first, 'اول')
    const [sent] = await store.pending()
    await store.markSent([sent!.clientMutationId])
    // A second link for the first entity must not consume one of the slots.
    await writeName(store, first, 'بعدی')
    await writeName(store, second, 'دوم')
    await writeName(store, third, 'سوم')

    const head = await store.pendingBatch(2)
    expect(head.map(entry => entry.entityId)).toEqual([first, second])
    expect(head[0]!.clientMutationId).toBe(sent!.clientMutationId)
    // The rest of the queue waits for the next iteration.
    expect(await store.pendingCount()).toBe(4)
    store.close()
  })

  it('stops cursor reads at the limit instead of scanning the whole queue', async () => {
    const store = await open(freshUser())
    for (let index = 0; index < 500; index += 1) {
      await writeName(store, uuidV7(), `آیتم ${index}`)
    }

    const continued = vi.spyOn(IDBCursor.prototype, 'continue')
    try {
      const head = await store.pendingBatch(200)
      expect(head).toHaveLength(200)
      // 199 continues read the 200 selected records; a full scan is 499.
      expect(continued.mock.calls.length).toBe(199)
    } finally {
      continued.mockRestore()
    }
    store.close()
  })

  it('marks only the given ids, returns them as stored, and is idempotent', async () => {
    const store = await open(freshUser())
    const first = uuidV7()
    const second = uuidV7()
    const third = uuidV7()
    await writeName(store, first, 'اول')
    await writeName(store, second, 'دوم')
    await writeName(store, third, 'سوم')
    const [a, b, c] = (await store.pending()).map(
      entry => entry.clientMutationId,
    )

    const marked = await store.markSent([a!, c!])
    expect(marked.map(entry => entry.clientMutationId)).toEqual([a, c])
    // The return value is the authoritative entry, not just its id: the engine
    // pushes what this returns because a write may have folded in since the read.
    expect(marked[0]).toMatchObject({
      entityId: first,
      op: 'upsert',
      patch: { name: 'اول' },
      sent: true,
    })

    const after = await store.pending()
    expect(after.map(entry => [entry.clientMutationId, entry.sent])).toEqual([
      [a, true],
      [b, false],
      [c, true],
    ])

    // Idempotent: an already-sent id comes back unchanged, never dropped.
    const again = await store.markSent([a!])
    expect(again).toHaveLength(1)
    expect(again[0]).toMatchObject({ clientMutationId: a, sent: true })
    expect(await store.pendingCount()).toBe(3)

    // An unknown id is ignored rather than winning an entry.
    expect(await store.markSent([uuidV7()])).toHaveLength(0)
    store.close()
  })

  it("does not fold a write into another entity's entry", async () => {
    const store = await open(freshUser())
    const first = uuidV7()
    const second = uuidV7()

    await writeName(store, first, 'یکی')
    await writeName(store, second, 'دیگری')

    const pending = await store.pending()
    expect(pending.map(entry => entry.entityId)).toEqual([first, second])
    expect(pending.map(entry => entry.patch)).toEqual([
      { name: 'یکی' },
      { name: 'دیگری' },
    ])
    store.close()
  })

  it('keeps delete and the empty-patch habit restore serial', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    const now = (second: number) => `2026-10-20T09:00:0${second}.000Z`

    await store.writeLocal({
      entityType: 'habit',
      entityId: id,
      op: 'upsert',
      patch: { title: 'کتاب' },
      now: now(0),
    })
    await store.writeLocal({
      entityType: 'habit',
      entityId: id,
      op: 'delete',
      patch: {},
      now: now(1),
    })
    // The undo the screen queues: an empty upsert the engine repairs through
    // `RestoreHabit`. Folding it would erase the signal it is recognised by.
    await store.writeLocal({
      entityType: 'habit',
      entityId: id,
      op: 'upsert',
      patch: {},
      deletedAt: null,
      now: now(2),
    })
    // An edit right after the undo must not swallow it either.
    await store.writeLocal({
      entityType: 'habit',
      entityId: id,
      op: 'upsert',
      patch: { title: 'ورزش' },
      now: now(3),
    })

    const pending = await store.pending()
    expect(pending.map(entry => entry.op)).toEqual([
      'upsert',
      'delete',
      'upsert',
      'upsert',
    ])
    expect(pending.map(entry => entry.patch)).toEqual([
      { title: 'کتاب' },
      {},
      {},
      { title: 'ورزش' },
    ])
    store.close()
  })

  it('soft-deletes with a tombstone and hides the row from lists', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await writeName(store, id, 'حذف‌شدنی')

    const deleted = await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'delete',
      patch: {},
    })

    expect(deleted.deletedAt).not.toBeNull()
    expect(await store.list('listItem')).toHaveLength(0)
    expect(await store.get('listItem', id)).toMatchObject({
      deletedAt: deleted.deletedAt,
    })

    const pending = await store.pending()
    expect(pending.at(-1)).toMatchObject({ op: 'delete', entityId: id })
    store.close()
  })

  it('merges server rows but never clobbers a row with a pending mutation', async () => {
    const store = await open(freshUser())
    const queued = uuidV7()
    const clean = uuidV7()
    await writeName(store, queued, 'ویرایش محلی')

    const server = (id: string, name: string): ServerRow => ({
      entityType: 'listItem',
      entityId: id,
      version: 4,
      updatedAt: new Date().toISOString(),
      deletedAt: null,
      data: { name },
    })

    const applied = await store.mergeServer([
      server(queued, 'نسخه‌ی سرور'),
      server(clean, 'از سرور'),
    ])

    expect(applied).toBe(1)
    expect((await store.get('listItem', queued))!.data).toEqual({
      name: 'ویرایش محلی',
    })
    expect((await store.get('listItem', clean))!.data).toEqual({
      name: 'از سرور',
    })
    store.close()
  })

  it('applies incoming rows whose entities have no queued entry', async () => {
    const store = await open(freshUser())
    const queuedNote = uuidV7()
    await store.writeLocal({
      entityType: 'note',
      entityId: queuedNote,
      op: 'upsert',
      patch: { title: 'محلی' },
    })

    const incoming = uuidV7()
    const applied = await store.mergeServer([
      {
        entityType: 'note',
        entityId: incoming,
        version: 2,
        updatedAt: '2026-10-20T09:00:00.000Z',
        deletedAt: null,
        data: { title: 'از سرور' },
      },
    ])

    expect(applied).toBe(1)
    expect((await store.get('note', incoming))!.data).toEqual({
      title: 'از سرور',
    })
    // The pending entry belongs to another entity, so it protects only that row.
    expect((await store.get('note', queuedNote))!.data).toEqual({
      title: 'محلی',
    })
    store.close()
  })

  it('acks queued mutations and adopts the authoritative row', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await writeName(store, id, 'پیش‌نویس')
    const [entry] = await store.pending()

    const authoritative: ServerRow = {
      entityType: 'listItem',
      entityId: id,
      version: 7,
      updatedAt: '2026-10-19T08:00:00.000Z',
      deletedAt: null,
      data: { name: 'پیش‌نویس', done: false, order: 0 },
    }
    await store.ack([entry!.clientMutationId], [authoritative])

    expect(await store.pending()).toHaveLength(0)
    expect(await store.get('listItem', id)).toMatchObject({
      version: 7,
      updatedAt: authoritative.updatedAt,
    })
    // `ack` never moves the pull cursor: a push's `seq` is not contiguous with
    // what this device has pulled (a remote change in between would be lost).
    expect(await store.cursor()).toBe(0)
    await store.setCursor(41)
    expect(await store.cursor()).toBe(41)

    // The next local edit uses the server version as its concurrency anchor.
    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      patch: { done: true },
    })
    expect((await store.pending())[0]!.baseVersion).toBe(7)
    store.close()
  })

  it('marks a rejected push and clears the marker on a later result', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await writeName(store, id, 'پیش‌نویس')
    const [entry] = await store.pending()
    const at = '2026-10-20T09:00:00.000Z'

    await store.ack(
      [entry!.clientMutationId],
      [],
      [
        {
          entityType: 'listItem',
          entityId: id,
          code: 'InvalidPatch',
          message: 'The patch value for "name" is not valid',
          at,
          clientMutationId: entry!.clientMutationId,
        },
      ],
    )

    expect(await store.pending()).toHaveLength(0)
    expect(await store.failedCount()).toBe(1)
    expect((await store.listFailed()).map(row => row.entityId)).toEqual([id])
    expect((await store.get('listItem', id))!.syncError).toEqual({
      code: 'InvalidPatch',
      message: 'The patch value for "name" is not valid',
      at,
      clientMutationId: entry!.clientMutationId,
    })

    // A newer local edit is not proof that the rejected fields reached the
    // server, so it keeps the marker.
    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      patch: { done: true },
    })
    expect((await store.get('listItem', id))!.syncError).not.toBeUndefined()

    // A later applied result resolves the entity and clears the marker even
    // when it carries no authoritative row to put.
    await store.ack([], [], [], [{ entityType: 'listItem', entityId: id }])
    expect((await store.get('listItem', id))!.syncError).toBeUndefined()
    expect(await store.failedCount()).toBe(0)
    store.close()
  })

  it('clears a stale marker when a pull replaces the row', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await writeName(store, id, 'محلی')
    const [entry] = await store.pending()
    await store.ack(
      [entry!.clientMutationId],
      [],
      [
        {
          entityType: 'listItem',
          entityId: id,
          code: 'UniqueViolation',
          message: 'UNIQUE constraint failed',
          at: '2026-10-20T09:00:00.000Z',
          clientMutationId: entry!.clientMutationId,
        },
      ],
    )
    expect((await store.get('listItem', id))!.syncError).not.toBeUndefined()

    await store.mergeServer([
      {
        entityType: 'listItem',
        entityId: id,
        version: 5,
        updatedAt: '2026-10-20T09:01:00.000Z',
        deletedAt: null,
        data: { name: 'از سرور', done: false, order: 0 },
      },
    ])

    const replaced = await store.get('listItem', id)
    expect(replaced).toMatchObject({ version: 5, data: { name: 'از سرور' } })
    expect(replaced!.syncError).toBeUndefined()
    store.close()
  })

  it('requeues a failed row from current data with a fresh identity and anchor', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await store.mergeServer([
      {
        entityType: 'listItem',
        entityId: id,
        version: 4,
        updatedAt: '2026-10-20T09:00:00.000Z',
        deletedAt: null,
        data: { name: 'مانده', done: true, order: 2 },
      },
    ])
    await store.ack(
      [],
      [],
      [
        {
          entityType: 'listItem',
          entityId: id,
          code: 'AttributionLimit',
          message: 'attribution budget exhausted',
          at: '2026-10-20T09:00:01.000Z',
          clientMutationId: uuidV7(),
        },
      ],
    )

    const retried = await store.retryFailed('listItem', id)

    expect(retried!.syncError).toBeUndefined()
    expect((await store.get('listItem', id))!.syncError).toBeUndefined()
    const pending = await store.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      baseVersion: 4,
      patch: { name: 'مانده', done: true, order: 2 },
      sent: false,
    })
    expect(pending[0]!.clientMutationId).toMatch(/^[0-9a-f-]{36}$/)
    store.close()
  })

  it('removes a mirror row the server no longer shows, without queueing a mutation', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await store.mergeServer([
      {
        entityType: 'listItem',
        entityId: id,
        version: 3,
        updatedAt: new Date().toISOString(),
        deletedAt: null,
        data: { name: 'خصوصی شد' },
      },
    ])

    await store.removeFromMirror('listItem', id)

    expect(await store.get('listItem', id)).toBeUndefined()
    expect(await store.list('listItem')).toHaveLength(0)
    // A visibility flip is not a local delete: nothing is queued to push.
    expect(await store.pending()).toHaveLength(0)
    store.close()
  })

  it('keeps a row with queued edits when the server stops showing it', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await writeName(store, id, 'ساخته‌شده آفلاین')

    await store.removeFromMirror('listItem', id)

    // The push is still queued: if the server refuses it, the marker needs
    // this row; if it lands, the server row replaces it.
    expect(await store.get('listItem', id)).toMatchObject({
      data: { name: 'ساخته‌شده آفلاین' },
    })
    expect(await store.pending()).toHaveLength(1)
    store.close()
  })

  it('clears the mirror for a re-bootstrap but keeps rows with queued edits', async () => {
    const store = await open(freshUser())
    const synced = uuidV7()
    const unsynced = uuidV7()
    await store.mergeServer([serverRow(synced, 2, 'همگام')])
    await writeName(store, unsynced, 'هنوز ارسال نشده')

    await store.clearMirror()

    expect(await store.get('listItem', synced)).toBeUndefined()
    expect(await store.get('listItem', unsynced)).toMatchObject({
      data: { name: 'هنوز ارسال نشده' },
    })
    expect(await store.pending()).toHaveLength(1)
    store.close()
  })

  it('skips a stale server row older than the mirror, but adopts an equal or newer one', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    await store.ack([], [serverRow(id, 5, 'تازه')])

    expect(await store.mergeServer([serverRow(id, 4, 'کهنه')])).toBe(0)
    expect(await store.get('listItem', id)).toMatchObject({
      version: 5,
      data: { name: 'تازه' },
    })

    expect(await store.mergeServer([serverRow(id, 5, 'همان نسخه')])).toBe(1)
    expect(await store.mergeServer([serverRow(id, 6, 'جدیدتر')])).toBe(1)
    expect(await store.get('listItem', id)).toMatchObject({
      version: 6,
      data: { name: 'جدیدتر' },
    })
    store.close()
  })

  it('re-anchors a queued edit on the version its predecessor was acked at', async () => {
    const store = await open(freshUser())
    const id = uuidV7()
    const other = uuidV7()
    await writeName(store, id, 'اول')
    const [first] = await store.pending()
    await store.markSent([first!.clientMutationId])
    // Queued while the first edit was in flight: it cannot fold, and it still
    // only knows the anchor the first one had.
    await writeName(store, id, 'دوم')
    await writeName(store, other, 'دیگری')

    await store.ack([first!.clientMutationId], [serverRow(id, 7, 'اول')])

    expect((await store.get('listItem', id))?.data.name).toBe('دوم')
    const queued = await store.pending()
    expect(queued.map(entry => [entry.entityId, entry.baseVersion])).toEqual([
      [id, 7],
      [other, 0],
    ])

    // A result without an authoritative row re-anchors through its version.
    await store.markSent([queued[0]!.clientMutationId])
    await writeName(store, id, 'سوم')
    await store.ack(
      [queued[0]!.clientMutationId],
      [],
      [],
      [{ entityType: 'listItem', entityId: id, version: 8 }],
    )
    expect(
      (await store.pending()).map(entry => [entry.entityId, entry.baseVersion]),
    ).toEqual([
      [other, 0],
      [id, 8],
    ])
    store.close()
  })

  it('moves the cursor forward only', async () => {
    const store = await open(freshUser())
    expect(await store.cursor()).toBe(0)
    await store.setCursor(12)
    await store.setCursor(3)
    expect(await store.cursor()).toBe(12)
    store.close()
  })

  it('keeps drafts across a reload', async () => {
    const userId = freshUser()
    const first = await open(userId)
    await first.saveDraft('today.quickAdd.title', 'نیمه‌نوشته')
    first.close()

    const second = await open(userId)
    expect(await second.readDraft('today.quickAdd.title')).toBe('نیمه‌نوشته')
    await second.clearDraft('today.quickAdd.title')
    expect(await second.readDraft('today.quickAdd.title')).toBeUndefined()
    second.close()
  })

  it('keeps soft-deleted rows in trash and restores them in place', async () => {
    const store = await open(freshUser())
    const id = uuidV7()

    await writeName(store, id, 'قابل بازیابی')
    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'delete',
      patch: {},
    })

    expect(await store.list('listItem')).toHaveLength(0)
    const trash = await store.listTrashed('listItem')
    expect(trash.map(row => row.entityId)).toEqual([id])
    expect(trash[0]!.deletedAt).not.toBeNull()
    // The tab-off mutation carries the same intent to the server.
    expect((await store.pending()).map(entry => entry.op)).toEqual([
      'upsert',
      'delete',
    ])

    await store.writeLocal({
      entityType: 'listItem',
      entityId: id,
      op: 'upsert',
      patch: {},
      deletedAt: null,
    })
    expect((await store.list('listItem')).map(row => row.entityId)).toEqual([
      id,
    ])
    expect(await store.listTrashed('listItem')).toHaveLength(0)
    store.close()
  })

  it('isolates mirrors per user', async () => {
    const a = await open(freshUser())
    const b = await open(freshUser())
    await writeName(a, uuidV7(), 'کاربر الف')

    expect(await a.list('listItem')).toHaveLength(1)
    expect(await b.list('listItem')).toHaveLength(0)
    a.close()
    b.close()
  })

  it('clears every store', async () => {
    const store = await open(freshUser())
    await writeName(store, uuidV7(), 'پاک‌شدنی')
    await store.saveDraft('d', 'v')
    await store.setCursor(4)

    await store.clear()

    expect(await store.list('listItem')).toHaveLength(0)
    expect(await store.pending()).toHaveLength(0)
    expect(await store.readDraft('d')).toBeUndefined()
    expect(await store.cursor()).toBe(0)
    store.close()
  })
})

describe('uuidV7', () => {
  it('sets the version and variant bits and sorts by timestamp', () => {
    const earlier = uuidV7(1_700_000_000_000)
    const later = uuidV7(1_700_000_000_001)

    expect(earlier[14]).toBe('7')
    expect(['8', '9', 'a', 'b']).toContain(earlier[19])
    expect(earlier < later).toBe(true)
  })
})

it('atomically preserves a lost body as one private recovery note across retries', async () => {
  const store = await open(freshUser())
  const id = uuidV7()
  const remote: ServerRow = {
    ...serverRow(id, 2, ''),
    entityType: 'note',
    data: {
      title: 'shared',
      body: 'remote',
      visibility: 'shared',
      tagIds: ['secret'],
    },
  }
  await store.mergeServer([
    { ...remote, version: 1, data: { ...remote.data, body: 'base' } },
  ])
  await store.writeLocal({
    entityType: 'note',
    entityId: id,
    op: 'upsert',
    patch: { body: 'mine', plainText: 'mine' },
  })
  const [entry] = await store.pending()
  await store.ack([entry!.clientMutationId], [remote])
  await store.ack([entry!.clientMutationId], [remote])
  expect((await store.get('note', id))?.data.body).toBe('remote')
  expect(await store.list('note')).toHaveLength(2)
  expect(await store.pending()).toMatchObject([
    {
      patch: {
        body: 'mine',
        visibility: 'private',
        tagIds: [],
        ownerId: store.userId,
      },
    },
  ])
  store.close()
})

it('upgrades a populated v1 store with pending and failed writes intact', async () => {
  const user = freshUser()
  const id = uuidV7()
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('tali.mirror.v1.' + user, 1)
    req.onupgradeneeded = () => {
      const mirror = req.result.createObjectStore('mirror', {
        keyPath: ['entityType', 'entityId'],
      })
      mirror.createIndex('byEntityType', 'entityType')
      mirror.put({
        ...serverRow(id, 1, 'local'),
        syncError: { code: 'InvalidPatch' },
      })
      const queue = req.result.createObjectStore('outbox', {
        keyPath: 'seq',
        autoIncrement: true,
      })
      queue.createIndex('byClientMutationId', 'clientMutationId', {
        unique: true,
      })
      queue.createIndex('byEntity', ['entityType', 'entityId'])
      queue.add({
        entityId: id,
        entityType: 'listItem',
        clientMutationId: uuidV7(),
        patch: { name: 'local' },
      })
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      req.result.close()
      resolve()
    }
  })
  const store = await open(user)
  expect(await store.failedCount()).toBe(1)
  expect(await store.pendingCount()).toBe(1)
  expect((await store.listFailed())[0]?.data.name).toBe('local')
  store.close()
})
