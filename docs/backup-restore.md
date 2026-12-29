# Trash purge and backup restore runbook

Ticket: [#85](https://github.com/roninlp/tali/issues/85) · Decision record:
[ADR-0009](adr/0009-nightly-backup-and-trash-purge.md)

## What runs automatically

| UTC cron | Job | Entry point |
| --- | --- | --- |
| `* * * * *` | Reminder sweep (pre-existing, ADR-0005) | `scheduled()` → `runReminderSweep` |
| `17 * * * *` | Trash purge | `scheduled()` → `runTrashPurge` |
| `47 3 * * *` | D1 backup to R2 | `scheduled()` → `runD1Backup` |
| `23 4 * * *` | Read back today's R2 dump and check its manifest | `scheduled()` → `verifyD1Backup` |

The schedule lives in `packages/config` and is bound by `infra/alchemy.run.ts`.
With `TALI_BACKUPS=off` only reminders and purge run. For repeatable local
checks, invoke the scheduled route or run the tests below.

The purge hard-deletes rows whose `deletedAt` is older than
`TRASH_RETENTION_DAYS` (30) across every sync-registered aggregate, together
with their `change_feed` rows (each leaves one fresh removal row that tells
every mirror to drop it) and derived state (`notes_fts`, `item_tags`) in one D1
batch per chunk. It is bounded to 40 rows per aggregate per run and rotates the starting
aggregate hourly. Watch `oldestOverdueMs` and repeated `capped` results.
Each run logs one JSON line.

```json
{"event":"trash.purge","at":"2026-10-23T03:17:00.000Z","cutoff":"2026-09-23T03:17:00.000Z","purged":3,"entities":[{"entityType":"note","selected":3,"purged":3}],"queries":12,"capped":false}
```

The backup writes:

```text
backups/<UTC date>/<database>.sql   the importable dump (schema + rows + FTS)
backups/<UTC date>/manifest.json    size, SHA-256, table row counts, expiry
```

and keeps 14 calendar days by default (`BACKUP_RETENTION_DAYS`, including
today). An interrupted upload with no manifest (or no `.sql`) is removed as
incomplete. The manifest is written last: **a dump with no manifest is not a
usable backup**.

## Verify locally (no Cloudflare credentials)

The automated drill is the authoritative check:

```sh
pnpm --filter @tali/api exec vitest run \
  test/trash-purge.test.ts \
  test/backup.test.ts \
  test/restore-drill.test.ts
```

It covers:

- old tombstones gone from rows + feed + FTS while recent/live rows survive,
  and old tag/item joins removed;
- idempotent re-runs and the per-tick statement ceiling;
- a restored row (and its children, project/tag references) survives between
  the selection read and the batch;
- one backup + manifest per night for N nights, manifest verification and the
  retention window (including “never delete the newest complete backup”);
- a full rebuild: migrations → dump → fresh database → sync bootstrap + push +
  pull + FTS search, with a rotated sync epoch that resets a device holding
  the old one.

To drive the **real Worker** path locally, boot the stack and invoke the
scheduled handler with a real cron expression. `alchemy dev` also runs its own
cron timer at the matching minute, so this manual POST is for reproducing a
specific nominal time immediately:

```sh
pnpm dev          # api on :8787 with local D1 + local R2

# Purge (03:17 UTC)
curl -X POST "http://localhost:8787/cdn-cgi/handler/scheduled?cron=17+*+*+*+*&time=1792725420000"

# Backup (03:47 UTC)
curl -X POST "http://localhost:8787/cdn-cgi/handler/scheduled?cron=47+3+*+*+*&time=1792727220000"

# Verify the uploaded bytes (04:23 UTC)
curl -X POST "http://localhost:8787/cdn-cgi/handler/scheduled?cron=23+4+*+*+*&time=1792729380000"

# The per-minute reminder sweep still works
curl -X POST "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"

# The dev-only reminder trigger is unchanged
curl -X POST "http://localhost:8787/dev/reminders/sweep?at=2026-10-23T07:00:00.000Z"
```

The local R2 objects live under the Alchemy local state and can be inspected
with the Local Explorer or by looking for the `backups/` prefix in the local R2
gateway storage. Add `&format=json` for `{"outcome":"ok","noRetry":true}`; the
job's own result is in the dev-server log line (`trash.purge` / `d1.backup`).

## Restore from a nightly backup

The dump is a normal SQLite SQL script. Restore it into an **empty** database:
it contains the schema and data, so importing on top of an already-migrated
database will hit “table already exists”. Keeping the restore target separate
also makes the drill safe.

### 1. Find the bucket and the latest backup

The bucket name is Alchemy's physical name (check `pnpm stack:plan` / the
deployed stack output, or list buckets in the dashboard). Then:

```sh
BUCKET=<bucket-name-from-stack>

pnpm dlx wrangler r2 object list "$BUCKET" --prefix=backups/
pnpm dlx wrangler r2 object get "$BUCKET/backups/2026-10-24/manifest.json" \
  --file=/tmp/tali-backup-manifest.json
pnpm dlx wrangler r2 object get "$BUCKET/backups/2026-10-24/tali.sql" \
  --file=/tmp/tali-backup.sql
```

### 2. Verify the artefact before importing it

```sh
sha256sum /tmp/tali-backup.sql
# compare with .sha256 in /tmp/tali-backup-manifest.json
```

If the hash does not match, try the previous night. Do not restore a dump whose
manifest is missing or whose hash differs.

### 3. Import into a scratch D1 database

```sh
pnpm dlx wrangler d1 create tali-restore-drill
pnpm dlx wrangler d1 execute tali-restore-drill --remote \
  --file=/tmp/tali-backup.sql
```

The script starts with `PRAGMA defer_foreign_keys = true;` and orders tables
parents-first; that is what makes a database with foreign keys importable even
though D1 executes the file statement by statement.

### 4. Prove the restored database before pointing the app at it

```sh
pnpm dlx wrangler d1 execute tali-restore-drill --remote --command "
  SELECT
    (SELECT COUNT(*) FROM notes) AS notes,
    (SELECT COUNT(*) FROM notes_fts) AS fts_rows,
    (SELECT COUNT(*) FROM change_feed) AS feed,
    (SELECT COUNT(*) FROM __alchemy_migrations) AS migrations;
"

# Persian search must work against the restored FTS index:
pnpm dlx wrangler d1 execute tali-restore-drill --remote --command "
  SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'دارو' LIMIT 5;
"
```

The row counts should match the manifest's `tables` array. `notes_fts` is
included in the dump (folded text preserved); it is not rebuilt from `notes`.

### 5. Cut over (only after the checks pass)

Create a separate Worker environment/stage bound to the restored database, or
rename/re-point the D1 binding in `infra/alchemy.run.ts` and redeploy. Never
import over the live database: the script is not an incremental migration.

**The sync epoch must change on every restore.** A restored `change_feed`
restarts below the cursors live devices already hold, so new writes would
reuse `seq` numbers those devices have passed and they would silently miss
them (and keep rows the restore rolled back). `sync_meta.epoch` (migration
0016) names the feed history: devices send it with every pull and re-bootstrap
when it differs. The dump's last statement rotates it, so an import of a
nightly dump needs no extra step. Confirm it differs from the live database:

```sh
pnpm dlx wrangler d1 execute tali-restore-drill --remote \
  --command "SELECT epoch FROM sync_meta;"
```

Any **other** restore path (D1 Time Travel, a hand-made import, a dump taken
before migration 0016 applied) must rotate it explicitly before devices
reconnect:

```sh
pnpm dlx wrangler d1 execute <database> --remote \
  --command "UPDATE sync_meta SET epoch = lower(hex(randomblob(16)));"
```

Devices whose cursor is ahead of the restored feed's newest `seq` are reset
even without the epoch; the epoch is what still catches them once new writes
have moved the feed past their cursor.

## Deploy-only step (not exercised in this repo)

The deploy path has never been exercised here (#44: no Cloudflare credentials),
so one manual verification is required before treating the backup as
operational:

1. With an Alchemy profile/`CLOUDFLARE_API_TOKEN` available:
   ```sh
   pnpm stack:plan     # expect TaliDatabase, TaliBackups, TaliApi with 4 crons
   pnpm stack:deploy
   ```
2. Confirm in the dashboard (Worker → Settings → Triggers) that all four cron
   expressions exist, and that the Worker has an `r2_bucket` binding for
   `TaliBackups` (no public access).
3. Wait for one 03:17/03:47/04:23 UTC cycle (or temporarily use a near-future cron in
   a staging stage). Check Workers Logs for `trash.purge`, `d1.backup`
   and `d1.backup.verified`. Alert on failed invocations,
   `d1.backup.verification_failed` or no verification by 05:00 UTC. An absent
   verification can mean the cron itself never ran. A successful byte check
   still needs a separate import drill.
4. List R2 and confirm the dated `.sql` + `manifest.json` pair, then perform the
   restore steps above against a throwaway D1 database.
5. Record the deployed run (stage, date, manifest hash) on the ticket. That is
   the restore drill's deployed half; the local half is the automated test.

## Known limitations

- The provider's D1 export endpoint cannot export this database because
  `notes_fts` is an FTS5 virtual table; that is why the Worker writes the dump.
- The dump reads every table with one `SELECT *` inside **one** D1 batch, so
  it is a consistent snapshot (a batch is a single transaction), and the whole
  database is loaded into Worker memory. The product is a two-user household;
  if a table ever grows beyond Worker memory, the dump needs per-table paging
  (and a larger CPU budget) and would then have to give up the single-batch
  snapshot or rely on D1 Time Travel bookmarks instead.
- **Size ceiling.** A Worker has 128 MB. The job holds the rows and the
  rendered script together, then the script and its UTF-8 bytes (one encoding,
  reused for the upload and the SHA-256), so peak memory is roughly three times
  the `.sql` size (more, since rows as JS objects outweigh their SQL text).
  Treat a dump of about **30 MB** (the manifest's `bytes`; an estimate, not a
  measurement) as the ceiling; past that, move to per-table paging into an R2
  multipart upload before the nightly job starts failing on memory. Streaming
  the upload alone would not lift it: the single-batch read still materializes
  every row.
- `wrangler d1 execute --file` is subject to D1's statement-size limit. The dump
  splits `INSERT`s at 60 KB / 100 rows, measured in UTF-8 bytes (so Persian text
  gets the same margin). Oversized text
  cells are staged as byte chunks and reconstructed before insertion. Hex
  encoding can double their contribution to the dump. Monitor manifest bytes.
  The import checks pot balances before enabling write guards and rebuilds
  note search from the saved rows, including recoverable trash.
- Retention deletes by UTC date. A backup re-run later on the same date
  overwrites that date's pair instead of creating a second nightly copy.
