# Implementation and release checks

The [original review](README.md) records the baseline at `7ece2bc0`. Its line references, screenshots and measurements describe that revision. This follow-up covers the working tree.

## Daily use

- [Today](../../../apps/web/src/app/pages/today.ts) starts with the date, a shared entry field and the day's agenda. The [agenda model](../../../apps/web/src/page/today-model.ts) resolves the next commitment, the remaining schedule, open work, overdue work and completions. Expand dates to navigate or go to Calendar for an event or occasion. Existing habits can be checked from a compact section. Create habits in Habits.
- [Quick entry](../../../apps/web/src/app/ui/quick-capture.ts) starts in Task. List item, Expense and Private note keep independent drafts for the current visit. The [writer](../../../apps/web/src/lib/quick-capture.ts) validates the destination and date, commits the local record and outbox, then supplies a receipt for undo. A failed submission cannot overwrite newer typing. The four defaults are a frequency hypothesis. AI Capture remains a separate review flow.
- [Notes](../../../apps/web/src/app/pages/notes.ts) keeps search, tags and results together. Each section starts with 40 rows. The [editor](../../../apps/web/src/app/pages/note-editor.ts) has a reading mode, Markdown formatting, interactive checklists, selection conversion, audience, tag creation and per-note save status. Existing unsupported rich bodies are protected against a lossy rewrite. New quick notes start private.
- A session-scoped [journal](../../../apps/web/src/lib/note-journal.ts) preserves the title, text, base fields and sequence across navigation. Only edited fields are written. A same-field sync collision can create a private recovery note without shared tags. Storage exhaustion can still defeat durable saves. Copy and retry are available in the editor.
- Calendar opens a selected day on narrow screens. Repeated habit taps complete and clear, with exceptions in a separate control. Lists group secondary actions. Budget introduces first-use setup and a monthly review. Capture, reminders, preferences and notification diagnostics give more specific errors or recovery actions.

## Data and operations

- [The mirror](../../../apps/web/src/mirror.ts) applies committed row changes by key. Tabs broadcast keys and revisions. A gap or reset requests a full snapshot. Failed rows use a sparse IndexedDB index. Visible tabs with Web Locks and BroadcastChannel share a timer lease. A local write can wake a pass immediately.
- [Sync](../../../apps/api/src/sync-service.ts) preserves feed facts, deduplicates hydrated rows and pages by a soft byte limit. One oversized item may pass to guarantee progress. A quiet home can advance across unrelated entries. Replayed acknowledgements check current access before returning data. The [registry](../../../packages/sql/src/sync-registry.ts) maps every domain type to a feature module.
- Household budget revisions cover direct and sync writes. A competing write invalidates a prepared close. Reference checks and month reads are batched. Transactions with unresolved historical categories need review before trusting monthly totals.
- The hourly purge rotates its starting aggregate. Occasion scans advance using persisted dates invalidated by edits. Dispatch concurrency is bounded. Watch `reminder.backlog` for repeated full pages, deferrals and tier age. The [overflow queue](../../adr/0015-reminder-overflow.md) spreads a burst across bounded consumer invocations.
- The backup writer stages large values in chunks. Restore checks final pot balances, installs triggers after loading, reconstructs the note index and rotates the feed epoch. An independent scheduled job verifies the R2 bytes. Follow the [restore runbook](../../backup-restore.md) for missing-job alerts and an isolated import drill.
- Production builds precache a versioned shell and lazy route assets with integrity checks. An interrupted install leaves the prior build usable. Authenticated API responses stay outside the asset cache.

## Verification on 29 December 2026

All 14 typecheck targets passed, along with formatting, lint, the web production build and the cold offline shell test. The workspace suites passed 1,630 tests. The 25 live Capture evaluations were skipped because no model key was configured. All 23 Playwright cases passed in Chrome against the local Worker stack, including the seed step. The five settlement race cases ran on local workerd. The two-device conflict suite included both randomized interleavings and a deterministic shared-note recovery case.

## Reproduce locally

Run from the repository root with dependencies installed and Chrome available.

```sh
pnpm quality
pnpm typecheck
pnpm test
pnpm --filter @tali/web build
node packages/e2e/scripts/offline-shell.mjs
node packages/e2e/scripts/measure-mirror.mjs
TALI_MEASURE=1 pnpm --filter @tali/api exec vp test run --project service sync-load.test.ts --reporter=verbose --silent=false
E2E_STAGE=review-local E2E_BROWSER_CHANNEL=chrome pnpm test:e2e
```

The [browser flow](../../../packages/e2e/tests/07-today.spec.ts) saves two tasks, three shopping items, an expense and a private note, then checks the other account. The [Notes audit](../../../packages/e2e/tests/06-a11y.spec.ts) exercises immediate navigation and reload at 0, 40, 260 and 800 ms. The production shell test includes a deliberately corrupted upgrade, offline cold launch, an unvisited route, save and reload, and width checks at 320 CSS pixels with normal and doubled text.

### Measurements and bounds

In desktop Chrome 159, 50 measured edits after one warm-up included IndexedDB write, changed-row read, queue counts and mirror projection. At 5,000 synthetic tasks, p50/p95/p99 were 3.8/5.7/8.0 ms. At 5,000 synthetic short notes they were 3.7/6.4/7.9 ms. One full snapshot took 1,000 ms and 515 ms respectively. These timings exclude rendering, keyboard input and network latency. Cold startup still scales with resident history, and local search still scans note text.

The [service workload](../../../apps/api/test/sync-load.test.ts) pushed 50 and 200 offline task creations. They used 154 and 612 SQL statements including batch members. Each wave then issued 1, 100 and 1,000 concurrent quiet-household pulls. Each poll used two SQL statements and returned 135–136 bytes of JSON. At 1,000 readers the two waves recorded p95 of 373 and 217 ms in a single process. This measures the local Effect service and SQLite fixture. It excludes login, HTTP and hosted database queuing. Statement counts include batch members and do not equal network round trips.

The updated burst fixture used 100 simultaneous daily reminders and a gateway that always accepted. Ten direct deliveries and nine queued groups finished in one simulated cron cycle. Replayed messages sent nothing. A separate three-device test recorded 300 distinct device deliveries, with no invocation exceeding ten POSTs. The workerd test verified local D1 writes and queue acknowledgements with VAPID disabled. A separate run on an isolated local Alchemy stage exercised the actual producer binding and consumer. A fresh burst of 100 valid UUIDv7 reminders produced 100 distinct ledger rows with one attempt each in the same cycle. VAPID was disabled, so those rows stayed in the inbox. Hosted queue latency and physical device delivery remain unmeasured.

## Release boundary

1. Apply [0019](../../../packages/sql/migrations/0019_budget_revisions.sql) and [0020](../../../packages/sql/migrations/0020_occasion_schedule.sql) in order before using the new Worker. Avoid concurrent older budget writers during cutover. Confirm the reminder queue binding, its consumer and all four triggers when backups are enabled. Existing IndexedDB stores upgrade in place. Preserve unsent edits.
2. On isolated infrastructure, exercise restore and reconnect, an older client and a current client, account switching, aged outboxes, a real notification gateway, and failed or missing scheduled jobs. Configure external alerts. The snapshot job still materializes the database in memory. Treat the runbook's 30 MB guideline as an estimate.
3. Before expanding beyond the current household use case, measure many active browsers against staging with realistic mixed history and synchronized bursts. Check first usable Today, local feedback, cross-device lag and delivery deadlines. Run the [two-person acceptance week](../../acceptance-week.md) with physical phones, soft keyboards and screen readers. A local simulation cannot certify those outcomes.

No remote deployment, live model call, external alert configuration, live push, infrastructure partitioning or scheduler cutover was performed.
