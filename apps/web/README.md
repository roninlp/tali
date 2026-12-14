# @tali/web

Tali's frontend, built with [Effect UI](https://ui.effect.website) — the Elm
Architecture on Effect, with `effect/ui/kit` for the controls — plus Vite and
Tailwind CSS v4.

This is the single web client: the shell, the RTL document, the local-first
sync engine, and every feature screen. It was ported from Foldkit to Effect 4.2
(`effect/ui`); the migration record lives in
[`docs/plans/effect-ui-migration.md`](../../docs/plans/effect-ui-migration.md).

## Run it

From the repo root:

```sh
pnpm install
pnpm dev              # full stack; this app comes up on http://localhost:3001
```

For frontend-only work, run this app on its own:

```sh
pnpm dev:web          # http://localhost:3001
```

The port is pinned in `vite.config.ts`; the api Worker owns :8787. The dev
server proxies the api Worker's routes to :8787, so auth and sync need the full
`pnpm dev` stack (or a separately running api Worker).

Other scripts:

```sh
pnpm --filter @tali/web typecheck
pnpm --filter @tali/web test
pnpm --filter @tali/web build
```

Lint and format run workspace-wide from the root: `pnpm lint`, `pnpm format`
(or `vp check` for both).

## AI-assisted development

- `AGENTS.md` — this package's notes for coding agents.
- `node_modules/effect/AGENTS.md` — Effect UI's own guide, shipped with the
  installed Effect 4.2 release.
- `../../docs/plans/effect-ui-migration.md` — architecture, the Foldkit →
  Effect UI mapping, and the known gaps.
- `../../repos/` — vendored reference repositories. Read-only; never import
  from them.

## Structure

```
src/app/main.ts        Entry: BrowserHost + platform Layers
src/app/App.ts         Root: route, session guard, theme, chrome, sync start/stop
src/app/routes.ts      Typed route union
src/app/data/          App-lifetime services: sync engine, mirror query,
                       preferences, push
src/app/components/    Shell, navigation, account/more menus, toasts, sync pill
src/app/pages/         Today, Tasks, Lists, Notes, Habits, Calendar, Reminders,
                       Capture, Settings, PushHealth, Login, Register, Household
src/app/ui/            Kit primitives (button, field, picker, confirm), icons,
                       page chrome
src/lib/               Framework-free HTTP/RPC clients, write helpers, push
src/sync/              IndexedDB mirror connection helpers (open/close/describe)
src/ui/                Framework-free Stream helpers (the screen clock)
src/mirror.ts          Mirror row projection shared by every local-first screen
src/*-model.ts         Pure models outside a single page (habits, lists,
                       preferences); session.ts and household-summary.ts are
                       the Model shapes of the session and household
src/page/              Pure screen projections (*-model.ts) and the /tasks
                       view cache
src/styles.css         Tailwind v4 theme tokens and shared primitives
worker.ts              Deployed Worker: serves the assets and proxies /api/*
```

The runtime stays separate from the pure definitions, so tests can import the
application without booting a browser runtime.

## Scaffold provenance

Originally generated with `create-foldkit-app@latest` (Foldkit 0.170 /
Effect 4.1) and migrated to Effect 4.2's built-in Effect UI. The URLs, the
Persian copy, the RTL document, the CSS tokens, and the HTTP/RPC clients are
unchanged by the migration.
