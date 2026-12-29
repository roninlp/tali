# What was tested

[Review](README.md) · [Interface audit](tali-ux-review.md) · [Runnable probes](reproduce.sh) · [Raw timings](warm-reads.txt)

The review covers the application and its own packages, deployment declaration, migrations, tests, decisions and runbooks at 7ece2bc0. It uses synthetic data. This was an architectural and product assessment with targeted runtime experiments. It did not enumerate every line, audit third-party source, use production accounts, run a deployed load test or make changes to production. No application source changes are part of the deliverable.

## Baseline

- Installed with `pnpm install --frozen-lockfile`. No lockfile change. Workspace typecheck passed 14/14 tasks. The production web build completed. The JS estimate sums the entry and modulepreload JS files explicitly named in the generated HTML, gzipping each separately. Route chunks loaded later, CSS, font, headers and network time are outside it.
- `pnpm test` completed all nine workspace test tasks without cache hits. 1,584 tests passed and 25 Capture model evaluation cases skipped. This includes service, workerd, browser-model and randomized conflict suites. No live model or push-provider evaluation was performed.
- `E2E_STAGE=reviewclean E2E_BROWSER_CHANNEL=chrome pnpm test:e2e` passed 18/18 with the stock seed on the local Alchemy stack, including the seed itself. The wrapper logged a child exit during teardown. Playwright and the top-level command returned success. The separate first run shared its synthetic home with a note navigation probe. It passed 17/18, with the populated Notes axe failure below.
- No physical phone, on-device keyboard, assistive technology or real household week was tested. The desktop timings below do not establish phone UX or a production throughput ceiling.

## Repeat the service and storage measurements

From repository root on the reviewed checkout with its frozen dependencies installed, run the following. Chrome is optional for the first command. The second runs the same service checks plus the native IndexedDB benchmark.

```bash
bash docs/reviews/tali-7ece2bc0/reproduce.sh
CHROME_PATH=/usr/bin/google-chrome-stable bash docs/reviews/tali-7ece2bc0/reproduce.sh --browser
```

The script borrows fixture declarations above the first suite in the budget tests, writes two temporary test files and removes them on exit. Run it separately from workspace test discovery and typecheck. It is a diagnostic runner pinned to these fixture declarations, not a regression suite. A green diagnostic run means the scenarios executed. Read the observations below to judge correctness.

| Scenario | Observed | Regression assertion to add |
|---|---|---|
| Close while a partner posts an expense | Applied, then closed with 400,000 spent and 700,000 deposited against 1,000,000 allocated | Exactly one operation wins on its original revision. The other must refresh or explicitly rebase before committing. |
| Restore deposit, withdrawal, replacement deposit, original deposit removed | Source balance 20, replay stopped at `savings_pot_negative` | Restore every valid final balance, reinstall triggers and reject a subsequent excessive withdrawal. |
| Save the letter ن repeated in a one-paragraph document | 100 saved and backed up. 16,000 saved, dump rejected a row above 60,000 bytes. | Recover the precise title, body, extracted text and search index after a full round trip, including quotes and mixed scripts. |
| 500 expired one-offs still configured for advance reminders, then one due | Three ticks produced 0, 0, 0. Removing one older row produced 1. | Guarantee bounded progress and exactly one due reminder under concurrent discovery. |
| Repeated changes to one note | 100 feed records, 100 copies of latest version 100, 469,426 raw JSON bytes. Replacing only the items array with one final row yielded 23,629 bytes. | Same cursor, removals and final mirror with one hydrated item. Include a visibility flip and hard purge before optimizing. |

SQL probes use the application's API services, Node SQLite with real migrations, FakeD1 and FakeR2. The interleaving pauses the actual final close batch, runs a second SyncService push on the same database, then releases the close batch. This demonstrates a permitted ordering without estimating how often it happens in production. The recovery probe directly seeds valid ledger states. The long-note probe uses NoteService and the real backup runner. Repeated-note bytes measure a serialized service result, before HTTP compression. The one-item version is a size calculation, not an implemented protocol change.

| Open-month expenses in a push | Applied | SQL statements including batch members | Statements inside one batch | Month status checks |
|---:|---:|---:|---:|---:|
| 1 | 1 | 8 | 3 | 1 |
| 50 | 50 | 204 | 150 | 50 |
| 200 | 200 | 812 | 600 | 200 |

Each expense uses the same date and a generated category ID, following the open-month service fixture. Counts exclude HTTP authentication. A fake batch does not establish a deployed D1 request limit or execution time.

## Browser measurements

Chrome 159.0.8154.112, Linux desktop, headless, no artificial throttling, isolated origin, local requests intercepted for the benchmark. The raw sample set was collected after the standard unit tests and the first end-to-end run ended. Reset the database by using a fresh browser context for each benchmark run. Each dataset uses its own store.

1. Seed via the actual `mergeServer` in chunks of 500 with completed tasks or notes containing 16 repetitions of a short Persian shopping phrase. No pending queue. Only the indicated type is populated.
2. Warm each operation once. Measure seven iterations and select the fourth sorted value. A full pass runs pending count, failed count, mirror snapshot and pending reads concurrently. The smaller operation runs pending count and the touched type's fields. These are the functions used by Sync, measured outside its scheduler.
3. Results include structured cloning, decoding and snapshot projection. They exclude the initial write, query subscriptions, layout and network work. The scaling signal is more portable than the individual timings. The 100 ms goal belongs to end-to-end interaction latency, so confirm feedback separately on a phone.

A [second run](repeat-reads.txt) of the packaged diagnostic measured 231 ms at 1,000 tasks and 1,345 ms at 5,000. For notes the corresponding medians were 308 ms and 1,655 ms. The difference between runs reinforces measuring on target devices. The table and chart use the first isolated run throughout.

## Independent note navigation check

Use an existing note in the real local stack. In this run the note started with an empty title and body `original`. Fill one field, wait the indicated interval, activate the editor's in-app link back to /notes, allow 1.2 s, and reopen the same URL with a fresh document. Check the actual input value. The wait before navigation is nominal and includes browser scheduling overhead.

| Input | Wait before leaving | Reopened value |
|---|---:|---|
| title-40 | 40 ms | empty |
| body-40 | 40 ms | original |
| title-1200 | 1,200 ms | title-1200 |
| body-1200 | 1,200 ms | body-1200 |

The independent [fixture traces](tali-ux-evidence/notes-probes.txt) isolate command dispatch at 40 and 260 ms and show the stale title patch. The remote rename used a simulated update. Only the navigation test above used the real local persistence stack.

**Populated accessibility check.** With this note in the seed household, the standard axe check reported serious `label-content-name-mismatch` on `.text-error`. The [visible button](../../../apps/web/src/app/pages/notes.ts#L818) says «حذف» while its accessible name says «انتقال به سطل زباله». Include the visible label in the accessible name, e.g. «حذف یادداشت و انتقال به سطل زباله». Test populated cards and editor states. The stock run has no note row at that point.

## Design study

The [interactive concept](concept.html) pairs two mobile states for comparison. The composer is shown expanded. Try several list items, a Persian-digit expense after selecting a category, and a private multiline note, then edit the sample checklist or return to its searchable library. A check at 320, 390 and 728 CSS px exercised all four modes, repeat list entry, opening the library and adding a checklist row. The prototype uses example destinations, ephemeral in-memory values and the repository font. It has no production writes, sync, complete navigation, rich editor persistence or user analytics. It demonstrates a proposed interaction, not completed app behavior.
