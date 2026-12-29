#!/usr/bin/env bash
# Diagnostic measurements pinned to 7ece2bc0. These print observations, not pass/fail assertions.
# Run from the repository root with the frozen dependencies installed.
set -euo pipefail
test -f apps/api/test/budget-service.test.ts
scratch=$(mktemp -d)
scenario=
load=
remove_review_files() {
  if [[ -n "$scenario" ]]; then rm -f -- "$scenario"; fi
  if [[ -n "$load" ]]; then rm -f -- "$load"; fi
  rm -rf -- "$scratch"
}
trap remove_review_files EXIT
export REVIEW_OUTPUT="$scratch/results"
# Borrow the package's own migrated SQLite and service fixture setup.
scenario=$(mktemp apps/api/test/review-cases-XXXXXX.test.ts)
load=$(mktemp apps/api/test/review-counts-XXXXXX.test.ts)
for target in "$scenario" "$load"; do
  cat > "$target" <<'REPORT'
import { appendFileSync } from 'node:fs'
const record = (...args) => appendFileSync(process.env.REVIEW_OUTPUT, JSON.stringify(args) + '\n')
REPORT
done
sed '/^describe(/,$d' apps/api/test/budget-service.test.ts >> "$scenario"
sed '/^const seedClosedMonth/,$d' apps/api/test/budget-sync.test.ts >> "$load"
cat >> "$scenario" <<'CASES'
import { NoteService, NoteServiceLive } from '../src/note-service.js'
import {
  OccasionService,
  OccasionServiceLive,
} from '../src/occasion-service.js'
import { ReminderServiceLive } from '../src/reminder-service.js'
import { runD1Backup } from '../src/d1-backup.js'
import { dumpDatabase } from '../src/d1-dump.js'
import { dumpLayer } from '../src/d1-backup.js'
import { Effect } from 'effect'
import { FakeR2 } from './fake-r2.js'
import { DatabaseSync as SQLite } from 'node:sqlite'

it('settlement under a concurrent expense', async () => {
  const h = makeHarness()
  const { expenseId, groupId, potId } = seedBasicMonth(h.db)
  const expense = amount =>
    seedTransaction(h.db, {
      id: uuidV7(),
      amount,
      categoryId: expenseId,
      date: budgetMonthRange(MONTH).start,
    })
  expense(300000)
  await h.svc(s =>
    s.moveLeftover(
      viewer(),
      {
        monthKey: MONTH,
        expectedFingerprint: fingerprintOf(h.db, MONTH),
        clientMutationId: 'move',
        groupId,
        potId,
      },
      NOW,
    ),
  )
  const batch = h.fake.batch.bind(h.fake)
  h.fake.batch = async stmts => {
    h.fake.batch = batch
    const response = await h.sync(s =>
      s.push({
        householdId: HOUSEHOLD,
        userId: 'user-b',
        timeZone: TZ,
        entries: [
          {
            clientMutationId: uuidV7(),
            entityId: uuidV7(),
            entityType: 'budgetTransaction',
            op: 'upsert',
            baseVersion: 0,
            patch: {
              amount: 100000,
              categoryId: expenseId,
              date: budgetMonthRange(MONTH).start,
              note: null,
              createdAt: NOW,
            },
            clientUpdatedAt: NOW,
          },
        ],
      }),
    )
    record('concurrent push', response.results[0]._tag)
    return batch(stmts)
  }
  const result = await h
    .svc(s =>
      s.closeMonth(
        viewer(),
        {
          monthKey: MONTH,
          expectedFingerprint: fingerprintOf(h.db, MONTH),
          clientMutationId: 'close',
        },
        NOW,
      ),
    )
    .catch(e => e)
  record(
    'CLOSE',
    result.rows?.[0]?.status ?? result._tag,
    h.db.prepare('select sum(amount) spent from budget_transactions').get(),
    h.db.prepare('select sum(amount) deposited from savings_entries').get(),
  )
})
it('round-trip a valid pot', async () => {
  const h = makeHarness()
  const { potId } = seedBasicMonth(h.db)
  const add = (id, kind, amount) =>
    h.db
      .prepare(
        'insert into savings_entries (id,pot_id,kind,amount,owner_id,household_id,created_at,updated_at) values (?,?,?,?,?,?,?,?)',
      )
      .run(id, potId, kind, amount, USER_A, HOUSEHOLD, NOW, NOW)
  add('a', 'deposit', 100)
  add('b', 'withdrawal', 80)
  add('c', 'deposit', 100)
  h.db.prepare("update savings_entries set deleted_at=? where id='a'").run(NOW)
  const dump = await Effect.runPromise(
    Effect.provide(dumpDatabase, dumpLayer(h.fake.asD1Database())),
  )
  const restored = new SQLite(':memory:')
  try {
    restored.exec(dump.sql)
    record('RESTORE ok')
  } catch (e) {
    record('RESTORE error', e.message)
  }
})
it('backup real note', async () => {
  const h = makeServiceHarness(
    ({ d1 }) =>
      Layer.mergeAll(NoteServiceLive, SyncServiceLive).pipe(Layer.provide(d1)),
    NoteService,
  )
  const id = uuidV7()
  await h.svc(s => s.create(viewer(), { id, clientMutationId: 'new' }, NOW))
  for (const n of [100, 16000]) {
    const body = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'ن'.repeat(n) }] },
      ],
    }
    const saved = await h.svc(s =>
      s.save(
        viewer(),
        {
          id,
          clientMutationId: 'save' + n,
          baseVersion: n === 100 ? 1 : 2,
          body,
        },
        NOW,
      ),
    )
    record(
      'NOTE',
      saved.plainText.length,
      await runD1Backup(
        { DB: h.fake.asD1Database(), BACKUP_BUCKET: new FakeR2() },
        NOW,
      )
        .then(() => 'backup OK')
        .catch(e => e.message),
    )
  }
})
it('occasions after the first page', async () => {
  const h = makeServiceHarness(
    ({ d1 }) =>
      Layer.mergeAll(
        OccasionServiceLive,
        ReminderServiceLive,
        SyncServiceLive,
      ).pipe(Layer.provide(d1)),
    OccasionService,
  )
  const add = h.db.prepare(
    "insert into occasions(id,title,owner_id,household_id,origin_date,yearly,advance_reminder_days,created_at,updated_at) values (?,'تولد',?,?,?,0,1,?,?)",
  )
  for (let i = 0; i < 500; i++)
    add.run(uuidV7(), USER_A, HOUSEHOLD, '2025-01-01', NOW, NOW)
  add.run(uuidV7(), USER_A, HOUSEHOLD, '2026-10-21', NOW, NOW)
  const tick = () =>
    h
      .svc(s =>
        s.materialiseDue({
          range: { from: '2026-10-19', to: '2026-10-22' },
          limit: 1,
        }),
      )
      .then(x => x.length)
  record('OCCASIONS', await tick(), await tick(), await tick())
  h.db.exec('delete from occasions where rowid=1')
  record('AFTER removing first', await tick())
})
CASES
cat >> "$load" <<'COUNTS'
it('count statements', async () => {
  for (const size of [1, 50, 200]) {
    const h = makeHarness()
    const scope = { userId: USER_A, householdId: HOUSEHOLD }
    const x = await push(h, {
      ...scope,
      entries: Array.from({ length: size }, () =>
        entry({
          entityType: 'budgetTransaction',
          entityId: uuidV7(),
          baseVersion: 0,
          patch: {
            amount: 12000,
            categoryId: uuidV7(),
            date: '2026-10-20',
            note: null,
            createdAt: NOW,
          },
        }),
      ),
    })
    record(
      size,
      x.results.filter(r => r._tag === 'applied').length,
      h.fake.statementCalls,
      h.fake.batchStatementCounts,
      h.fake.executedSql.filter(s => s.includes('FROM budget_months')).length,
    )
  }
})
it('measure repeat edits pull', async () => {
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
  record(
    'repeated note',
    page.items.length,
    page.items[0]?.version,
    Buffer.byteLength(JSON.stringify(page)),
    Buffer.byteLength(JSON.stringify({ ...page, items: page.items.slice(-1) })),
  )
})
COUNTS
pnpm --filter @tali/api exec vp test run --project service "$(basename "$scenario")" "$(basename "$load")"
cat "$REVIEW_OUTPUT"
if [[ "${1:-}" != "--browser" ]]; then exit 0; fi

# Optional desktop Chrome measurements. Network requests are intercepted in the isolated context.
export REVIEW_BUNDLE="$scratch/bench.js"
node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/bin/esbuild --bundle --minify --platform=browser --loader=ts --outfile="$REVIEW_BUNDLE" <<'BENCH'
import { openLocalStore } from './packages/sync-client/src/index.ts'
import { readMirrorSnapshot, readMirrorFields } from './apps/web/src/mirror.ts'
import { plainTextToNoteBody } from './packages/domain/src/index.ts'
const now = '2026-10-20T09:30:00.000Z'
window.bench = async (n, kind) => {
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
  const read = () =>
    Promise.all([
      store.pendingCount(),
      store.failedCount(),
      readMirrorSnapshot(store),
      store.pending(),
    ])
  const fields = () =>
    Promise.all([store.pendingCount(), readMirrorFields(store, [kind])])
  const result = { kind, n }
  for (const [name, fn] of Object.entries({ snapshot: read, fields })) {
    const times = []
    for (let i = 0; i < 8; i++) {
      const start = performance.now()
      const value = await fn()
      if (i === 0 && name === 'snapshot' && value[2][kind + 's'].length !== n)
        throw Error('wrong count')
      if (i) times.push(+(performance.now() - start).toFixed(1))
    }
    result[name] = times.sort((a, b) => a - b)
  }
  store.close()
  return result
}
BENCH
node <<'MEASURE'
const { chromium } = require(
  process.cwd() + '/packages/e2e/node_modules/@playwright/test',
)
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome-stable',
    headless: true,
  })
  try {
    const p = await browser.newPage()
    await p.route('**/*', r =>
      r.fulfill({ contentType: 'text/html', body: '<body></body>' }),
    )
    await p.goto('https://bench.invalid')
    await p.addScriptTag({ path: process.env.REVIEW_BUNDLE })
    console.log(browser.version())
    for (const k of ['task', 'note'])
      for (const n of [100, 1000, 5000])
        console.log(
          JSON.stringify(
            await p.evaluate(([n, k]) => window.bench(n, k), [n, k]),
          ),
        )
  } finally {
    await browser.close()
  }
})()
MEASURE
