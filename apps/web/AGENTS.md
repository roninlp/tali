# Agent Development Notes

This app is built with [Effect UI](https://ui.effect.website) on Effect 4.2.
Read `node_modules/effect/AGENTS.md` (the guide shipped with the installed
release) and [`../../docs/plans/effect-ui-migration.md`](../../docs/plans/effect-ui-migration.md)
before writing code. The Foldkit tree and its vendored source are removed; the
historical record is [`../../docs/plans/foldkit-migration.md`](../../docs/plans/foldkit-migration.md).

## DevTools

Effect 4.2's `effect/devtools` is a tracer client, not a DOM overlay: it mirrors
span starts/ends and metric snapshots as NDJSON over a WebSocket. The entry
installs it only in development through `src/app/devtools.ts`; the dynamic
import sits behind a statically false `import.meta.env.DEV`, so production and
the test hosts get `Layer.empty` and no DevTools chunk.

To use it:

1. Start a workbench that speaks the devtools protocol and listens on
   `ws://localhost:34437` (the package default). `effect/devtools` exposes the
   server half as `DevToolsServer.run`; there is no bundled UI or MCP server in
   the package, so point it at the workbench you use locally.
2. Run `pnpm --filter @tali/web dev` and use the app. Spans named after
   Commands, Queries and Subscriptions appear in the workbench. The client
   retries every second, so start order does not matter.
3. Stop `pnpm dev`; no DevTools code is loaded in preview, build or tests.

`src/app/devtools.test.ts` covers the layer switch (disabled is exactly
`Layer.empty`, enabled builds the tracer without opening a socket).

## Project Notes

- **Monorepo location.** This package is `apps/web` in the Tali pnpm +
  Vite Task workspace. Run scripts from the repo root with
  `pnpm --filter @tali/web <script>`, or from this directory.
- **Entry and root.** `src/app/main.ts` mounts the root with
  `BrowserHost.mount` and provides only platform/lifetime Layers:
  `BrowserRouter`, `FetchHttpClient`, `SessionStore`, `Sync`, `PushService`,
  `Toaster`, `CredentialDeriver`, and the dev-only DevTools tracer.
  `src/app/App.ts` owns the route, the session, the access guard, the theme
  choice/mode, the chrome state, the `today` date, the start/stop of sync, and
  the one `PreferencesQuery` every display page shares. Pages are child
  components that emit events; the root maps those events to its own messages.
- **Code splitting.** Every route page is a `Component.lazy` import declared in
  `src/app/App.ts`; the shell, session guard, theme and preferences read stay
  eager. Page props/events are inferred from the loaded module, so call sites
  stay checked. Add a page by declaring its lazy component, then rendering it
  from `AppRoute.match` with `fallback: result => pageFallback(h, result)`.
  Never statically import a page from `App.ts`, or the bundler pulls it back
  into the entry chunk. The entry listens for `vite:preloadError` and reloads
  a failed chunk.
- **Data services.** `src/app/data/sync.ts` owns the local-first engine: one
  `SubscriptionRef<SyncSnapshot>` with the mirror rows, pending/failed counts,
  connectivity, cadence passes, online/visibility/focus listeners, and
  `Sync.write` for mirror writes. Pages read it with `MirrorQuery` (a
  `Query.StreamService`) and write with a page-local `Command.Service` whose
  Layer yields `Sync` and calls `Sync.write`. `src/app/data/preferences.ts` and
  `src/app/data/push.ts` own the preferences query and the Web Push device
  snapshot; `PushService` is provided once at mount so the worker listener
  lives for the session. The root declares `PreferencesQuery` once (disabled
  while signed out) and passes the resolved `Preferences` to Today, Tasks,
  Habits and Calendar; Settings keeps its own editable query.
- **Pages.** `src/app/pages/` holds one component per route: Today (with the
  floating create overlay), Tasks, Lists + List, Notes + Note + NotesTrash,
  Habits, Calendar, Reminders, Capture, Settings, PushHealth, Login, Register,
  Household. Each exports a deps-less `XPageNoDeps` for tests and a provided
  `XPage` for the root. A service a page needs goes in its own `Component.provide`,
  except the app-lifetime services listed above.
- **Control kit.** Every control is a `effect/ui/kit` component drawn with
  house classes: `Button`, `Field`, `Input`, `Select`, `Combobox`, `Dialog`,
  `AlertDialog`, `Popover`, `Menu`, `Tabs`, `Switch`, `Checkbox`, `RadioGroup`,
  `Toggle`, `Progress`, `Tooltip`, `Collapsible`, `SortableList`,
  `ToastProvider`, and the shared `src/app/ui/{picker,confirm}.ts` wrappers.
  Do not hand-roll focus management, ARIA, or popups. `ToggleGroup` can leak
  requirement types into plain view functions; use `RadioGroup`, `Tabs`, or
  plain `aria-pressed` buttons when it does.
- **Naming.** Messages are facts: `ClickedX`, `UpdatedY`, `RequestedOpenZ`,
  `CompletedW`, `FailedW`, and child events are `Saved`, `Picked`, `SignedIn`.
  Commands are imperative and prefixed in `Command.Service` names
  (`notes/SaveNote`). No `Got*` wrappers: a parent maps child events in
  `onEmit`.
- **Tests.** `@effect/vitest` + `Story`/`HtmlScene` for a component and
  `HtmlPlay` + `TestHost.layer()` for the app. Fake every service a test
  touches (session, credentials, sync, push, toaster); never hit IndexedDB,
  argon2id, or the network. `App.play.test.ts` covers the guard and sign-in;
  page suites live beside their page.
- **Effect version and lint.** The workspace is on Effect 4.2 through the pnpm
  catalog. `experimental-api-usage` is off for `src/app/**` in
  `packages/lint-config/oxlint/effect-typed.ts` because Effect UI is still
  marked experimental. The house anti-slop rules require blank lines before
  `return`/`if`/multi-line consts, no `_tag` switches, and a `// SAFETY:`
  comment above any type assertion.
- **Ports and API access.** The Vite dev server is pinned to
  `http://localhost:3001`; the api Worker owns :8787. Vite proxies `/auth`,
  `/health`, `/household`, `/month`, `/preferences`, `/push`, `/reminders`,
  `/rpc`, `/search`, `/sync`, `/today`, and `/week`. `/household`, `/today`,
  `/reminders`, and `/push-health` are SPA routes whose prefixes also belong to
  the Worker, so the proxy returns `index.html` for browser navigations and
  proxies only API calls. `src/lib/config.ts` resolves the API base and
  `src/lib/rpc.ts` builds the typed client.
- **Sync smoke check.** With `pnpm dev` running,
  `pnpm test:smoke:web:sync` registers an account, creates a household,
  writes online and offline, reloads, reconnects, and proves convergence on a
  second device.
- **Auth smoke check.** `pnpm test:smoke:web` covers register → household →
  `/today` → sign out → sign in, plus the guard redirects.
- **Push and service-worker scope.** `public/sw.js`, `manifest.webmanifest`,
  and the icons are the app's public assets. The worker registers at `/sw.js`
  with scope `/`. Keep `src/lib/push/notification-actions.ts` and `public/sw.js`
  in sync. The worker also keeps the built app shell so an installed app
  starts offline: navigations are network-first with the last index.html as
  the fallback, and the hashed `/assets/*` files are cache-first; the API is
  never cached. The root boots from the cached session and verifies
  `/auth/me` behind the first frame. `/settings` and `/push-health` show the device's VAPID, permission,
  subscription, and last-action state; the local stack needs
  `VAPID_PRIVATE_KEY` before `pnpm dev` for a real subscription.
- **Theme boot and preferences.** `public/theme-boot.js` applies
  `tali.theme` / `tali.mode` to `<html data-theme>` before first paint. The
  root reads the same keys, writes them through `SaveTheme`, and publishes the
  resolved id with `HtmlHead.htmlData('data-theme', …)`. Preferences are
  server-of-record with a synchronous local cache (`src/lib/preferences-cache.ts`)
  and a `PreferencesQuery` on the pages that render display fields.
- **Styling.** `src/styles.css` holds the design tokens and the shared
  primitives only (`btn`, `badge`, `spinner`, `notice`, `field-input`,
  `float-card`, `menu-*`, `toast-*`, `panel`, `page-wrap`, `segmented`). Screens
  style themselves with Tailwind utilities at the call site and use logical
  properties for RTL. Vazirmatn ships in `src/fonts/` with its OFL licence.
- **Observability.** `src/lib/tracing.ts` wires `OtlpTracer` for the
  `traceparent` propagation; it is inert without `VITE_OTLP_TRACES_URL`. See
  ADR-0013 and `../../infra/README.md` § Observability.
- **Migration record.** `docs/plans/effect-ui-migration.md` lists the ported
  screens, the completed follow-ups (rename, DevTools, code splitting,
  preferences-aware pages, vendored-source removal) and the remaining known
  gaps. `docs/plans/foldkit-migration.md` is the historical Foldkit-era plan.
