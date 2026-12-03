import { Effect, Layer } from 'effect'

import { assert, it } from '@effect/vitest'

import { devToolsLayer } from './devtools'

/**
 * The DevTools switch is a pure layer choice: tests and production get
 * `Layer.empty` without loading `effect/devtools`, and a development mount
 * gets the WebSocket tracer layer. Building the layer is lazy, so this test
 * never opens a socket.
 */
it.effect('stays inert when DevTools is disabled', () =>
  Effect.sync(() => {
    assert.strictEqual(devToolsLayer(false), Layer.empty)
  }),
)

it.effect('builds the tracer layer when DevTools is enabled', () =>
  Effect.sync(() => {
    assert.notStrictEqual(devToolsLayer(true), Layer.empty)
  }),
)
