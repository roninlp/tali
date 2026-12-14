# Effect UI migration

**Status:** complete. Every screen runs on Effect UI, the Foldkit modules and
their dependencies are deleted, every route page is a lazy chunk, the
preferences read is shared at the root, and the workspace gates are green
(`typecheck`, `test`, `lint`, `format`, `build`). The app package is
`apps/web` / `@tali/web`.

The app was ported from Foldkit 0.170 (Effect 4.1) to **Effect 4.2**, which
ships Effect UI inside the `effect` package itself. URLs, Persian copy, the RTL
document, the CSS tokens, the HTTP/RPC clients, and the local-first sync
semantics are unchanged.

## Version and imports

Effect UI is part of `effect@4.2`:

- `effect/ui` — `Command`, `Component`, `Query`, `Route`, `Router`, `UiSchema`, `Subscription`, `Mount`, `View`.
- `effect/ui/kit` — the headless control kit.
- `effect/ui/html` — `Html`, `HtmlHead`, `BrowserHost`, `BrowserRouter`, `HtmlCommand`, `HtmlSubscription`.
- `effect/ui/testing`, `effect/ui/html/testing` — `Story`, `Scene`, `HtmlPlay`, `TestHost`.
- `effect/vitest` — the test bindings.
- `effect/devtools` — the development tracer client (wired in `src/app/devtools.ts`).

`effect` is catalogued at `~4.2.0` in `pnpm-workspace.yaml`.
`experimental-api-usage` is off for `src/app/**` in
`packages/lint-config/oxlint/effect-typed.ts` because Effect UI is still marked
experimental.

## Architecture

| Concern | Implementation |
| --- | --- |
| Mount | `src/app/main.ts` — `BrowserHost.mount` with `BrowserRouter`, `SessionStore`, `Sync`, `PushService`, `Toaster`, `CredentialDeriver`, and the dev-only `effect/devtools` tracer |
| Root | `src/app/App.ts` — route, session, guard, theme, chrome, `today`, sync start/stop, head, one shared `PreferencesQuery` |
| Code splitting | `src/app/App.ts` — one `Component.lazy` per route page, with a loading/failure fallback; the shell, guard, theme and preferences stay eager |
| Routes | `src/app/routes.ts` — `Route.union` with the legacy URLs |
| Session | `src/app/session.ts` — `SessionStore` restores from `/auth/me`, falls back to the cached profile, clears on `Unauthorized`; restored in `appProps` before first render |
| Credentials | `src/app/credentials.ts` — `CredentialDeriver` (argon2id in prod, fast fake in tests) |
| Sync | `src/app/data/sync.ts` — app-lifetime `Sync` service over `@tali/sync-client` with a `SubscriptionRef<SyncSnapshot>`, cadence loop, online/visibility/focus listeners, and `Sync.write`; `MirrorQuery` (`Query.StreamService`) is the page-facing read |
| Preferences | `src/app/data/preferences.ts` — `PreferencesQuery` + cache/patch service. The root owns one query (disabled while signed out) and passes the resolved `Preferences` to Today/Tasks/Habits/Calendar; Settings keeps the editable query |
| Push | `src/app/data/push.ts` — `PushService` snapshot/stream plus enable/disable/refresh/drain; provided once at mount |
| Chrome | `src/app/components/` — `Shell` (`NavigationLinks`), account `Menu`, mobile `Popover`, theme `Toggle`, sync pill, `ToastProvider` + `ToasterRelay` |
| Controls | `src/app/ui/` — house `actionButton`, `textField`/`textAreaField`, shared Jalali `JalaliPicker` + `ConfirmDialog`, page chrome, icons |

Pages read the mirror with `MirrorQuery` and write with a page-local
`Command.Service` whose Layer yields `Sync` and calls `Sync.write`; writes
refresh the mirror and wake a pass. Reads that are not the mirror are
`Query.Service`s over the existing `src/lib/**` HTTP clients.

## DevTools

Effect 4.2 ships `effect/devtools` as an NDJSON tracer client (spans, span
events, metric snapshots) over `ws://localhost:34437`; it is not a bundled DOM
inspector. `src/app/devtools.ts` exports `devToolsLayer(enabled)`, which is
`Layer.empty` when disabled and otherwise dynamically imports the package and
installs `DevTools.layer()`. `src/app/main.ts` gates it behind a statically
false `import.meta.env.DEV` in production, so production builds emit no
DevTools chunk and the test hosts stay inert.

To use it, run a workbench that speaks the protocol on port 34437 (the package
exposes the server half as `DevToolsServer.run`; it does not bundle a UI or MCP
server), start `pnpm --filter @tali/web dev`, and use the app. The client
retries every second, so start order does not matter. `src/app/devtools.test.ts`
covers the layer switch; the manual check is the workbench showing Command,
Query and Subscription spans.

## Screens

| Route | Component | Notes |
| --- | --- | --- |
| `/login`, `/register`, `/household` | `pages/{login,register,household}.ts` | `Field`/`Input`/`Button`, session events, invite-code panel |
| `/today` | `pages/today.ts` | dashboard from the mirror plus `GET /today`, floating create overlay for task/habit/event/occasion/note |
| `/tasks` | `pages/tasks.ts` | day-bucket board, filters/sort with saved per-user view, create/edit dialogs, picker, confirm |
| `/lists`, `/lists/:id` | `pages/lists.ts` | index + detail, items, reorder via menu actions, edit dialogs |
| `/notes`, `/notes/:id`, `/notes/trash` | `pages/notes.ts` | index with tag filter + debounced search, editor with autosave subscription, trash restore/retry |
| `/habits` | `pages/habits.ts` | tap-to-cycle logging, streaks/rates, monthly heatmap, presets |
| `/calendar` | `pages/calendar.ts` | Jalali week/month grids, event/occasion editing, recurring-scope prompt, planning panel |
| `/reminders` | `pages/reminders.ts` | ledger `Query`, Done/Snooze/Dismiss commands, visibility switch, service-worker action subscription |
| `/capture` | `pages/capture.ts` | free-text dissect/commit flow, local draft, history query, Jalali pickers |
| `/settings` | `pages/settings.ts` | theme gallery + mode, display preferences, password change, push panel, sign out |
| `/push-health` | `pages/push-health.ts` | VAPID/permission/subscription/last-action diagnostics |
| `*` | `ui/not-found.ts` | catch-all |

## Tests

The component and app suites run on `@effect/vitest`; the framework-free
modules keep plain Vitest suites:

- `src/app/App.play.test.ts` — guard, lazy page loads and sign-in flows on
  `TestHost`.
- `src/app/devtools.test.ts` — the DevTools layer switch.
- One suite per page (`*.story.test.ts`, some with `HtmlScene`) plus shared
  picker/confirm tests.
- The framework-free modules keep their existing suites: `src/lib/**`,
  `src/mirror`, `src/habits-model`, `src/lists-model`, `src/page/*-model`,
  `src/page/tasks-view-cache`.

Every suite fakes the services it touches; no test hits argon2id, the network,
or a service-worker registration. The mirror-write and `Sync` suites run
against `fake-indexeddb`.

## Known gaps

These are behavioural deltas from the Foldkit app, not missing wiring:

- **Today** — the week strip navigates days (today merges the server read model;
  every other day is mirror-only), quick-add is inline with an undo bar, and
  `c` / `j` / `k` / Space are the keyboard cursor. The section-order editor
  still lives in Settings rather than on the page; create forms cover the
  common fields (no task tags/description, no habit custom icon, no
  event/occasion visibility editing).
- **Tasks** — drag-to-board is replaced by move buttons; quick-add and inline
  editing became dialogs; inline project/tag creation is not ported; the undo
  is an inline row rather than a toast.
- **Notes** — leaving a note within the 120 ms draft / 700 ms save debounce can
  lose the mirror save (the draft usually survives); no trash purge action
  (server-owned); no Ctrl+K/Alt+N shortcuts or focus-on-load.
- **Habits** — no undo toast after delete.
- **Calendar** — no phone-only month agenda; task titles are not links (no task
  detail route); ETag/304 handling is replaced by the query cache; the legacy
  scope-id minting command was folded into the commit.
- **Lists** — reorder is menu-based (no drag); checking is undone by clicking
  again instead of an undo toast; a new list uses manual order/bottom placement
  rather than the user's saved placement.
- **Reminders** — the tab-return re-read is owned by the sync service's
  visibility handling rather than a page subscription; the per-row snooze
  listbox is one page-level `Select`.
- **Settings/Push** — the dev-only copy button in the health panel is not
  ported; the page reads preferences from the server rather than priming from
  the cache.
- **ToggleGroup** — it can leak `any`/`unknown` requirement types into plain
  view functions; the reminders view switch and some segmented controls use
  `aria-pressed` buttons instead.

## Follow-ups

All five port follow-ups are done:

- **Rename — done.** `apps/web-foldkit` → `apps/web` and `@tali/web-foldkit` →
  `@tali/web`, across the root scripts, `vite.config.ts`, the app, `@tali/e2e`,
  `infra/alchemy.run.ts`, `apps/api/src/push-routes.ts`, docs and the lockfile.
  Route URLs, environment values and deployed bindings are unchanged. The
  lockfile's remaining `foldkit` mention is `@alchemy.run/domain`'s optional
  peer, not an installed app dependency.
- **DevTools — done.** `src/app/devtools.ts` installs the `effect/devtools`
  tracer only in development; production emits no DevTools chunk and the tests
  stay inert. A workbench on `ws://localhost:34437` shows Command/Query/
  Subscription spans. `effect/devtools` ships the server protocol
  (`DevToolsServer.run`) but no UI or MCP server, so no extra MCP entry is
  configured.
- **Package splitting — done.** Every route page is a `Component.lazy` import
  with a loading/failure fallback. The main entry chunk is **207.06 kB
  (73.94 kB gzip)**, down from the recorded ~600 kB (203 kB gzip). Each page
  has its own chunk — Calendar 72.82/18.68, Notes 54.18/14.59, Today
  46.22/13.08, Tasks 36.28/9.84, Habits 34.81/10.93, Capture 33.85/10.06,
  Lists 33.68/8.84, Settings 18.09/5.40, Reminders 11.42/4.47 — plus the small
  guest/login/register/household chunks. `effect/ui` is not forced into a
  `manualChunks` vendor chunk.
- **Preferences-aware pages — done.** The root declares one `PreferencesQuery`
  (disabled while signed out) and passes the resolved `Preferences` to Today,
  Tasks, Habits and Calendar. The profile values paint while the read is in
  flight; Tasks and Habits re-key when a preference changes, and Calendar/Today
  read props directly. Settings keeps its editable query and PushHealth is
  unchanged.
- **Vendored Foldkit source — done.** `repos/foldkit` and the Foldkit devtools
  MCP entry are removed. `docs/plans/foldkit-migration.md` is marked as the
  historical record.
- **Vendored Effect source — refreshed.** `repos/effect` is the upstream
  `effect@4.2.0` tag (it was 4.0.5), so the API reference, kit sources, tests
  and `ai-docs/src/90_ui` match the installed runtime.
- **4.2 kit adoption — done.** The kit barrel now has 55 modules; the app uses
  the 4.2 additions where they own real behaviour: `Form` (novalidate and
  first-invalid focus), `NavigationMenu` (the phone "more" panel, with
  `closeOnClick`), `DirectionProvider` (RTL at both shells), `RadioGroup` /
  `ToggleGroup` (choice chips and segmented switches), `Fieldset`, `Collapsible`
  (disclosures), `DialogTrigger`, `SortableList` (manual list reorder),
  `NumberField` (steppers), `Meter` vs `Progress` (measurement vs completion),
  and `ConfirmDialog` for every destructive action. `Calendar`, `DatePicker`,
  `DateField` and `RangeCalendar` stay unused: they hardcode the Gregorian
  calendar, and the app's Jalali grids keep their own arithmetic while adopting
  the kit calendar's grid/roving-focus contract.
- **Sync and root idioms — done.** `Sync` drives connectivity and visibility
  from `Query.Connectivity` / `Query.Visibility` (test-host drivable), merges
  snapshot writes with `SubscriptionRef.update`, backs off on failures, bounds
  a pass with `timeoutOrElse`, and keeps one buffered wake. The root watches
  the system colour scheme with `HtmlSubscription.onMediaQuery`, rolls `today`
  over at midnight, compares guarded routes with `Equal`, and keeps
  `Router.navigable` out of the module every page imports.

**Open follow-ups:** none. The behavioural gaps above are deliberate
remaining deltas from the port, not missing wiring.

## Verify

```sh
pnpm --filter @tali/web typecheck
pnpm --filter @tali/web test
pnpm --filter @tali/web build
pnpm lint
pnpm format
```
