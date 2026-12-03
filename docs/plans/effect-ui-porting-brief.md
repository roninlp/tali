# Effect UI screen-porting brief

Read this whole file before editing. It is the shared contract for every agent
porting a screen from the Foldkit tree (`src/page/**`, `src/ui/**`) into
Effect UI (`src/app/**`). The app-level migration record is
`docs/plans/effect-ui-migration.md`.

## Stack (already installed)

- Effect **4.2.0**, which contains Effect UI.
- Imports:
  - `effect/ui` — `Command`, `Component`, `Head`, `Query`, `Router`, `Route`, `UiSchema`, `Mount`, `Subscription`, `View`.
  - `effect/ui/kit` — the headless kit (`Button`, `Field`, `Input`, `Select`, `Dialog`, `AlertDialog`, `Popover`, `Menu`, `Tabs`, `Toggle`, `Switch`, `Checkbox`, `RadioGroup`, `Slider`, `Progress`, `Avatar`, `Separator`, `ScrollArea`, `Tooltip`, `Accordion`, `Collapsible`, `NavigationLinks`, `Toolbar`, `ToastProvider`, `FileDrop`, `SortableList`, `VirtualList`, `Calendar`, `DatePicker`, …).
  - `effect/ui/html` — `Html`, `HtmlHead`, `BrowserHost`, `BrowserRouter`, `HtmlCommand`, `HtmlSubscription`.
  - `effect/ui/testing` — `Story`, `Scene`, `TestHost`, `Locator`, `Case`.
  - `effect/ui/html/testing` — `HtmlPlay`, `HtmlScene`, `HtmlLocator`.
  - `effect/vitest` — `it`, `assert`, `describe`.
- The guide shipped with the installed version is
  `apps/web/node_modules/effect/AGENTS.md`. Read the sections you need
  (Components, update, Commands, Queries, kit anatomy) before writing code.

## Boundary rules for parallel agents

- **Create only the files assigned to you.** Do not edit `src/app/App.ts`,
  `src/app/main.ts`, `src/app/ui/*`, `src/app/data/*`, `package.json`,
  `vite.config.ts`, or another agent's page. Integration into `App.ts` is done
  by the coordinator.
- **Never delete the legacy Foldkit files.** They are the behavioural
  reference and still have tests.
- If you need a shared primitive that does not exist yet, build it inside your
  own page folder and export it; say so in your report.
- Each page exports a component the coordinator can call:
  `export const XPage = ...` with documented props and events. State the call
  shape in your report.
- Keep every file ASCII except the Persian copy you port from the legacy view.

## What a page looks like

Study these first:

- `src/app/pages/reminders.ts` — a `Query.Service` read, a
  `Command.Service` write with `invalidates`, a kit `Select`, an
  `AsyncResult.match` view.
- `src/app/pages/login.ts` — `Field` + `Input` + `Button`, a
  `Command.Service` that derives credentials, an `events` declaration.
- `src/app/App.ts` — root, routing, guard, head, commands.
- `src/app/components/shell.ts` — a stateless shell view function using
  `NavigationLinks`.
- `src/app/ui/*` — house `actionButton`, `textField`, `textAreaField`,
  `PageHeader`, `EmptyState`, `InlineAlert`, icons.

Rules the house linter enforces (it runs on every file):

- Blank line before `return`, `if`, `switch`, `try`, `for`, `while`, multi-line
  `const`, and around `function`/`type`/`interface`/`class`. Run
  `pnpm exec vp fmt <files>` and `pnpm exec vp lint --fix <files>`.
- No `switch`/`_tag ===` on a tagged union: use `X.match`, `Schema.match`,
  `Predicate.isTagged`, or a lookup map.
- Type assertions need a `// SAFETY:` comment directly above.
- No unused imports.
- Message names are past-tense facts (`ClickedX`, `UpdatedY`, `CompletedZ`,
  `FailedZ`); Commands are imperative (`SaveNote`). A child's events are
  `SignedIn`, `Picked`, `Saved`, `RequestedClose`.

## Data contract (already implemented)

`src/app/data/sync.ts`:

```ts
import { MirrorQuery, Sync, type SyncSnapshot } from '../data/sync'

// In a component definition:
queries: {
  mirror: { query: MirrorQuery, args: () => ({}) }
}
// In view:
AsyncResult.match(h.queries.mirror, {
  onInitial: () => /* loading */,
  onFailure: () => undefined, // MirrorQuery never fails
  onSuccess: ({ value }) => /* value.mirror, value.pending, value.isOnline, ... */
})
```

`SyncSnapshot.mirror` is the existing `MirrorSnapshot` from `src/mirror.ts`
(`tasks`, `projects`, `tags`, `notes`, `habits`, `habitEntries`, `lists`,
`listItems`, `events`, `occasions`, …). Use the pure helpers in
`src/mirror.ts`, `src/lists-model.ts`, `src/habits-model.ts`,
`src/page/*-model.ts` as they are — do not re-implement them.

Writes go through a page-local `Command.Service` whose Layer uses `Sync`:

```ts
export class CompleteTask extends Command.Service<CompleteTask>()(
  'tasks/CompleteTask',
  { args: { id: Schema.String }, success: TasksMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync
      return ({ id }) =>
        sync
          .write((store, now) => completeTaskInMirror(store, id, now))
          .pipe(
            Effect.match({
              onSuccess: () => TasksMessage.CompletedTask({ id }),
              onFailure: error =>
                TasksMessage.FailedTask({ message: error.message }),
            }),
          )
    }),
  )
}
```

Every page that uses `MirrorQuery` provides its layer:
`Component.provide(PageNoDeps, MirrorQuery.layer)` (data-first). If it also
has write Commands, provide an array: `Component.provide(Page, [MirrorQuery.layer, Command.layer])`.
The `Sync` layer itself is provided once at mount by `src/app/main.ts`; never
provide it in a page.

Reads that are not the mirror use `Query.Service` with `staleTime` (required).
HTTP clients live in `src/lib/**` and are framework-free.

## Routes and App integration

Do not edit `App.ts`. State in your report:

```ts
XPage(h, { onEmit: { ... } })      // props/events
```

The coordinator adds the route branch and passes the App messages.

## Kit usage requirement

Every control must be a kit component, drawn with house classes:

- Buttons: `actionButton(h, { onClick, variant, size, loading, ... })` from
  `src/app/ui/button.ts` or kit `Button`.
- Text fields: `textField` / `textAreaField` from `src/app/ui/field.ts`.
- Selects/comboboxes: kit `Select`, `Combobox`, `Autocomplete` — not hand-rolled
  `<select>`.
- Dialogs/confirmations: kit `Dialog`, `AlertDialog` (or the shared
  `src/app/ui/confirm.ts` once it lands).
- Menus/popovers: kit `Menu`, `Popover`.
- Toggles/checks: kit `Toggle`, `Switch`, `Checkbox`, `CheckboxGroup`,
  `RadioGroup`, `ToggleGroup` (see caveat below).
- Tabs, accordion, progress, avatar, separator, scroll area, tooltip,
  virtual list, sortable list, calendar, file drop: the kit modules.
- Do not re-implement focus management, ARIA, keyboard navigation or popups.

Caveat: `ToggleGroup` in 4.2 can leak `any`/`unknown` requirements into the
component when used in a plain view function. Prefer `Tabs`, `RadioGroup`, or
plain buttons with `aria-pressed` and a `role="group"` when you hit it.

## Persian/RTL

The document is `lang="fa" dir="rtl"`. Port the copy verbatim from the legacy
view. Use logical classes (`ms-*`, `me-*`, `start-*`, `end-*`), `ps-*`/`pe-*`.
Dates: Jalali helpers are in `@tali/domain`; ISO dates stay on the wire.

## Tests

- New tests beside the page: `<page>.story.test.ts` / `.scene.test.ts`.
- `@effect/vitest`:

```ts
import { Story } from 'effect/ui/testing'
import { assert, it } from 'effect/vitest'

it.effect('...', () => Effect.gen(function* () {
  const story = yield* Story.make(PageNoDeps, {})
  story.loaded('mirror', snapshot)
  story.send(Message.ClickedX()).expectExact(CommandX)
  ...
}))
```

- Export the deps-less component (`PageNoDeps`) for tests.
- Scenes need kit interactions to be acknowledged; keep scenes small.
- A Story never runs Commands: assert `expectExact` and `resolve`.

## Verify

From the repo root:

```sh
pnpm --filter @tali/web exec tsc --noEmit        # fix errors only in your files
pnpm --filter @tali/web exec vp test run src/app/pages/<your>.test.ts
pnpm exec vp lint --fix apps/web/src/app/pages/<your>.ts
pnpm exec vp fmt apps/web/src/app/pages/<your>.ts
```

Other agents may be mid-edit; ignore `tsc`/test failures whose paths are not
yours.

## Report

End with:

- files created/changed
- the exported component's call shape (props + `onEmit` events)
- what is covered by tests
- known gaps (behaviour you did not port) and any shared primitive you built
