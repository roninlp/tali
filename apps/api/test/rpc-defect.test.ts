import { describe, expect, it } from 'vite-plus/test'
import { Layer } from 'effect'
import { HttpRouter } from 'effect/http'
import { AuthServiceLive } from '../src/auth-service.js'
import { RpcLayer } from '../src/http-layer.js'
import { ListServiceLive } from '../src/list-service.js'
import { PreferencesServiceLive } from '../src/preferences-service.js'
import { FakeD1 } from './fake-d1.js'
import { d1Layer, openMigratedDatabase } from './harness.js'

/**
 * The RPC defect channel over the real HTTP transport (the production
 * `RpcLayer`, not a test-specific server).
 *
 * A handler that dies used to be announced through the protocol's fatal-defect
 * channel, which serializes the stock `Schema.Defect()`: message, cause and
 * (optionally) stack reached the browser. A failing D1 statement's message can
 * name tables and values. The group now redacts defects to one fixed marker and
 * the server carries a die in the request's Exit, so the client still fails —
 * as a defect, not a typed error — but cannot read the server internals.
 */

const SECRET = 'SQLITE secret detail: SELECT * FROM sessions'

const deadD1 = () => {
  const fake = new FakeD1(openMigratedDatabase())
  fake.prepare = () => {
    throw new Error(SECRET)
  }
  return fake
}

const makeServer = () => {
  const layer = RpcLayer.pipe(
    Layer.provide(
      Layer.mergeAll(AuthServiceLive, ListServiceLive, PreferencesServiceLive),
    ),
    Layer.provide(d1Layer(deadD1())),
    // Only `ListLists` is called; the handlers capture the rest of the context
    // lazily, exactly as the service-direct RPC suites do.
  ) as unknown as Layer.Layer<never, never, never>
  const { handler, dispose } = HttpRouter.toWebHandler(layer, {
    disableLogger: true,
  })
  return {
    handler: (request: Request): Promise<Response> => handler(request),
    dispose,
  }
}

interface RpcMessage {
  readonly _tag: string
  readonly exit?: {
    readonly _tag: string
    readonly cause?: ReadonlyArray<{
      readonly _tag: string
      readonly defect?: unknown
    }>
  }
}

const callListLists = async (
  handler: (request: Request) => Promise<Response>,
): Promise<ReadonlyArray<RpcMessage>> => {
  const request = {
    _tag: 'Request',
    id: 'defect-1',
    tag: 'ListLists',
    payload: null,
    headers: [],
  }
  const response = await handler(
    new Request('http://localhost/rpc', {
      method: 'POST',
      headers: {
        'content-type': 'application/ndjson',
        cookie: 'tali_session=any-token',
      },
      body: `${JSON.stringify(request)}\n`,
    }),
  )
  expect(response.status).toBe(200)
  const text = new TextDecoder().decode(await response.arrayBuffer())
  return text
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as RpcMessage)
}

describe('RPC defects', () => {
  it('fails the call without sending the database error text to the client', async () => {
    const { handler, dispose } = makeServer()
    try {
      const messages = await callListLists(handler)

      // A die surfaces as a failed Exit, and the call fails for the client.
      const exit = messages.find(message => message._tag === 'Exit')
      expect(exit?.exit?._tag).toBe('Failure')
      const cause = exit?.exit?.cause ?? []
      expect(cause.map(entry => entry._tag)).toContain('Die')
      expect(JSON.stringify(cause[0]?.defect)).toContain(
        'Internal server error',
      )

      // Nothing in the wire payload names the database failure.
      const wire = JSON.stringify(messages)
      expect(wire).not.toContain('SQLITE secret detail')
      expect(wire).not.toContain('SELECT * FROM sessions')
    } finally {
      await dispose()
    }
  })
})
