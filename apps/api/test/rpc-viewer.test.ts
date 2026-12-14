import { describe, expect, it } from 'vite-plus/test'
import { Layer } from 'effect'
import { HttpRouter } from 'effect/http'
import { uuidV7 } from '@tali/domain'
import { AuthServiceLive } from '../src/auth-service.js'
import { RpcLayer } from '../src/http-layer.js'
import { ListServiceLive } from '../src/list-service.js'
import { FakeD1 } from './fake-d1.js'
import {
  seedHousehold,
  seedMembership,
  seedSession,
  seedUser,
} from './fixtures/seed.js'
import { d1Layer, openMigratedDatabase } from './harness.js'

/**
 * The RPC viewer over the real HTTP transport: one joined read resolves the
 * session, user, membership and preferences, and a batched request (several
 * calls in one POST) resolves it once, not once per call. The outcomes match
 * the per-call lookup it replaced: a valid session runs, a missing, unknown or
 * expired one is `Unauthorized` (the expired row is deleted), and an account
 * without a household gets the aggregate's `noHousehold` refusal.
 */

const USER = uuidV7()
const LONER = uuidV7()
const HOUSEHOLD = uuidV7()
const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString()
const PAST = new Date(Date.now() - 60 * 1000).toISOString()

interface RpcExit {
  readonly _tag: string
  readonly requestId?: string
  readonly exit?: {
    readonly _tag: string
    readonly cause?: ReadonlyArray<{
      readonly _tag: string
      readonly error?: { readonly _tag: string; readonly reason?: string }
    }>
  }
}

const makeServer = () => {
  const db = openMigratedDatabase()
  seedUser(db, { id: USER, email: 'a@example.com' })
  seedUser(db, { id: LONER, email: 'b@example.com' })
  seedHousehold(db, { id: HOUSEHOLD, creator: USER, inviteCode: 'inv' })
  seedMembership(db, USER, HOUSEHOLD)
  seedSession(db, USER, 'valid', { expiresAt: FUTURE })
  seedSession(db, USER, 'expired', { expiresAt: PAST })
  seedSession(db, LONER, 'loner', { expiresAt: FUTURE })
  db.prepare(
    `INSERT INTO user_preferences (user_id, time_zone, created_at, updated_at)
     VALUES (?, 'Europe/Berlin', ?, ?)`,
  ).run(USER, FUTURE, FUTURE)

  const fake = new FakeD1(db)
  const statements = fake.executedSql
  const layer = RpcLayer.pipe(
    Layer.provide(Layer.mergeAll(AuthServiceLive, ListServiceLive)),
    Layer.provide(d1Layer(fake)),
  ) as unknown as Layer.Layer<never, never, never>
  const { handler, dispose } = HttpRouter.toWebHandler(layer, {
    disableLogger: true,
  })

  /** POST `calls` ListLists requests in one HTTP request. */
  const batch = async (
    calls: number,
    cookie?: string,
  ): Promise<ReadonlyArray<RpcExit>> => {
    const body = Array.from(
      { length: calls },
      (_, i) =>
        `${JSON.stringify({
          _tag: 'Request',
          id: String(i + 1),
          tag: 'ListLists',
          payload: null,
          headers: [],
        })}\n`,
    ).join('')
    const response = await handler(
      new Request('http://localhost/rpc', {
        method: 'POST',
        headers: {
          'content-type': 'application/ndjson',
          ...(cookie === undefined ? {} : { cookie }),
        },
        body,
      }),
    )
    const text = await response.text()
    return text
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as RpcExit)
      .filter(message => message._tag === 'Exit')
  }

  /** Statements that touch the session table (the viewer lookup). */
  const sessionReads = () =>
    statements.filter(sql => /\bsessions\b/.test(sql)).length

  return { db, batch, sessionReads, statements, dispose }
}

const errorsOf = (exits: ReadonlyArray<RpcExit>) =>
  exits.map(exit => exit.exit?.cause?.[0]?.error)

describe('RPC viewer resolution', () => {
  it('resolves the viewer once for a batched request, in one statement', async () => {
    const server = makeServer()
    try {
      const exits = await server.batch(3, 'tali_session=valid')
      expect(exits.map(exit => exit.exit?._tag)).toEqual([
        'Success',
        'Success',
        'Success',
      ])
      expect(server.sessionReads()).toBe(1)
      // No separate user / membership / preferences lookups.
      expect(
        server.statements.filter(sql =>
          /^\s*SELECT[\s\S]*FROM (users|memberships|user_preferences)\b/.test(
            sql,
          ),
        ),
      ).toEqual([])

      // A second HTTP request resolves its own viewer.
      await server.batch(1, 'tali_session=valid')
      expect(server.sessionReads()).toBe(2)
    } finally {
      await server.dispose()
    }
  })

  it('rejects a missing cookie and an unknown token as Unauthorized', async () => {
    const server = makeServer()
    try {
      expect(errorsOf(await server.batch(2))).toEqual([
        { _tag: 'Unauthorized' },
        { _tag: 'Unauthorized' },
      ])
      expect(
        errorsOf(await server.batch(2, 'tali_session=nope')).map(
          error => error?._tag,
        ),
      ).toEqual(['Unauthorized', 'Unauthorized'])
      expect(server.sessionReads()).toBe(1)
    } finally {
      await server.dispose()
    }
  })

  it('rejects an expired session and deletes its row', async () => {
    const server = makeServer()
    try {
      const errors = errorsOf(await server.batch(2, 'tali_session=expired'))
      expect(errors.map(error => error?._tag)).toEqual([
        'Unauthorized',
        'Unauthorized',
      ])
      const left = server.db
        .prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at = ?')
        .get(PAST) as { readonly n: number }
      expect(left.n).toBe(0)
    } finally {
      await server.dispose()
    }
  })

  it('refuses an account without a household with the noHousehold verdict', async () => {
    const server = makeServer()
    try {
      const errors = errorsOf(await server.batch(2, 'tali_session=loner'))
      expect(errors).toEqual([
        { _tag: 'ListForbidden', id: null, reason: 'noHousehold' },
        { _tag: 'ListForbidden', id: null, reason: 'noHousehold' },
      ])
      expect(server.sessionReads()).toBe(1)
    } finally {
      await server.dispose()
    }
  })
})
