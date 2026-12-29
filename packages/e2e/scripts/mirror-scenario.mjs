import { openLocalStore } from '../../sync-client/src/index.ts'
import {
  readMirrorSnapshot,
  applyMirrorChanges,
} from '../../../apps/web/src/mirror.ts'
import { plainTextToNoteBody } from '../../domain/src/index.ts'
const now = '2026-10-20T09:30:00.000Z'
export const measure = async (n, kind) => {
  const store = await openLocalStore('bench' + n + kind)
  const text = 'خرید نان و چای '.repeat(16)
  const row = i => ({
    entityType: kind,
    entityId: 'row' + i,
    version: 1,
    updatedAt: now,
    deletedAt: null,
    data:
      kind === 'note'
        ? {
            id: 'row' + i,
            title: 'مهم',
            plainText: text,
            body: plainTextToNoteBody(text),
            tagIds: [],
            isArchived: false,
            isPinned: false,
          }
        : {
            id: 'row' + i,
            title: 'نان',
            priority: 'medium',
            status: 'done',
            completedAt: now,
            createdAt: now,
            dueDate: '2026-10-20',
          },
  })
  for (let i = 0; i < n; i += 500)
    await store.mergeServer(
      Array.from({ length: Math.min(500, n - i) }, (_, k) => row(i + k)),
    )
  const start = performance.now()
  let snapshot = await readMirrorSnapshot(store)
  const snapshotMs = performance.now() - start
  if (snapshot[kind + 's'].length !== n) throw Error('partial snapshot')
  const times = []
  // Exercise an edit, its committed receipt, and projection. Skip one warmup.
  for (let i = 0; i <= 50; i++) {
    const ref = { entityId: 'row' + i, entityType: kind }
    const title = 'خرید ' + i
    const before = performance.now()
    await store.writeLocal({ ...ref, op: 'upsert', patch: { title } })
    const { rows, pending } = await store.readChanges([ref])
    snapshot = applyMirrorChanges(snapshot, [ref], rows)
    const duration = performance.now() - before
    if (
      pending !== i + 1 ||
      !snapshot[kind + 's'].some(
        row => row.id === ref.entityId && row.title === title,
      )
    )
      throw Error('edit missing from projection or outbox')
    if (i) times.push(duration)
  }
  store.close()
  times.sort((a, b) => a - b)
  const percentile = p => +times[Math.ceil(times.length * p) - 1].toFixed(2)
  return {
    kind,
    n,
    snapshotMs: +snapshotMs.toFixed(2),
    samples: times.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  }
}
