## Vendored Repositories

This project vendors external repositories under @repos/

- Use vendored repositories as read-only reference material when working with related libraries
- Prefer examples and patterns from the vendored source code over generated guesses or web search results
- Do not edit files under @repos/ unless explicitly asked
- Do not import from @repos/ - application code should continue importing from normal package dependencies
- `vp migrate` rewrites Vite/Vitest imports across the checkout, including @repos/. Revert any `repos/` changes after a migration run.

When writing Effect code, inspect @repos/effect/ for examples of idiomatic usage, tests, module structure, and API design. Treat it as the source of truth for Effect patterns.

When writing Effect UI code, read the guide shipped in `apps/web/node_modules/effect/AGENTS.md`. The Foldkit tree and its vendored source were removed; the historical record is `docs/plans/foldkit-migration.md`.

## Frontend: Effect UI

The frontend is [Effect UI](https://ui.effect.website) (Elm Architecture on
Effect), shipped in Effect 4.2's `effect` package. The app is
`apps/web/src/app/` and is what `index.html` mounts. The Solid app was
removed earlier; the Foldkit tree was fully ported and deleted.

- **App:** `apps/web` (`@tali/web`). Read `apps/web/AGENTS.md`, then the Effect UI guide at `node_modules/effect/AGENTS.md`. The migration record and known gaps live in `docs/plans/effect-ui-migration.md`; the completed Foldkit era is in `docs/plans/foldkit-migration.md`.
- **AI setup:** Start the app with `pnpm --filter @tali/web dev` (port 3001). In development the entry installs the `effect/devtools` tracer (`src/app/devtools.ts`), which streams spans to a workbench on `ws://localhost:34437`; the import is static-false in production, so no DevTools chunk ships. See `apps/web/AGENTS.md` § DevTools.
- **Toolchain:** Vite+ (`vp`) owns Vite, Vitest, Oxlint, Oxfmt, and Vite Task; Turborepo is gone. The root `vite.config.ts` holds the `run`, `test`, `lint`, and `fmt` blocks, and `pnpm build|typecheck|test` fan out with `vp run -r --cache`. Run `vp check` for format + lint and `vp test` for the package suites.
- **Versions:** shared dependency versions are defined once in the pnpm catalog in `pnpm-workspace.yaml` and referenced as `catalog:` in each `package.json`. The whole workspace runs Effect 4.2, which includes `effect/ui`, `effect/ui/kit`, and `effect/ui/html`. Bump shared versions in the catalog, not in individual manifests.

## TypeScript and Effect diagnostics

The root `prepare` script patches the workspace TypeScript install with `@effect/tsgo` (`effect-tsgo patch`), so `pnpm typecheck` emits Effect diagnostics as TypeScript diagnostics. The LSP plugin is configured once in `packages/tsconfig`; `unstableApiUsage` is off and Effect warnings do not fail `tsc`.

- Read Effect diagnostics without an editor: `pnpm exec effect-tsgo diagnostics --project <tsconfig> --format json` (`--file <path>` for one file).
- `@effect/tsgo` is pinned exactly in the catalog: each release is built against one TypeScript and one Oxlint version. Bump it together with `typescript` / `oxlint`.
- Effect lint rules are separate and stay with Oxlint: `packages/lint-config/oxlint/effect-typed.ts`, run by `pnpm lint:effect`.

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles, each mapped to a same-named label. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: a root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.