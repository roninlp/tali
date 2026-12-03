import { Effect, Layer } from 'effect'

/**
 * The development-only Effect DevTools tracer.
 *
 * Effect 4.2 ships `effect/devtools` as an NDJSON tracer client, not a DOM
 * overlay: when enabled it mirrors the runtime's spans and metric snapshots
 * over a WebSocket to a devtools workbench listening on
 * `ws://localhost:34437` (the package default). The import is dynamic so a
 * production build never carries the client; `import.meta.env.DEV` is
 * statically false there, and Rollup drops the branch.
 *
 * Use `devToolsLayer(import.meta.env.DEV)` at the mount. The disabled layer is
 * exactly `Layer.empty`, which keeps the test hosts inert.
 */
export const devToolsLayer = (enabled: boolean): Layer.Layer<never> =>
  enabled
    ? Layer.unwrap(
        Effect.promise(() =>
          import('effect/devtools').then(({ DevTools }) => DevTools.layer()),
        ),
      )
    : Layer.empty
