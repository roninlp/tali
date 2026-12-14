# Migrations

Plain SQL migrations for D1, applied out-of-band (D1 has no interactive
transactions, so Effect's `Migrator` cannot run here — see
`docs/research/effect-drizzle-d1.md`).

Apply locally (from `apps/api`, which owns the `DB` binding):

```sh
wrangler d1 migrations apply DB --local
```

Apply to remote:

```sh
wrangler d1 migrations apply DB --remote
```

Or apply a single file directly:

```sh
wrangler d1 execute tali-db --local --file 0001_list_items.sql
```

> **Warning: re-running an old migration by hand destroys data.** The files
> are not idempotent: `0003_credentials.sql` starts with
> `DROP TABLE IF EXISTS sessions/memberships/households/users`, so executing it
> against a populated database deletes every account and household. Only use
> `d1 execute --file` for a file the database has never applied; otherwise
> use `migrations apply`, which skips applied files.

Alchemy (see `infra/stack.ts`) also applies `packages/sql/migrations` on deploy.
