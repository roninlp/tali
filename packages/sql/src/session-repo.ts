import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlModel, SqlSchema, Statement } from 'effect/sql'
import { Session, type UserId } from '@tali/domain'

/** D1-backed repository for `Session` (ticket #15). */
export class SessionRepo extends Context.Service<SessionRepo>()('SessionRepo', {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const base = yield* SqlModel.makeRepository(Session, {
      tableName: 'sessions',
      spanPrefix: 'Sessions',
      idColumn: 'id',
    })

    /** The cookie carries the raw token; only its SHA-256 hash is stored. */
    const findByTokenHash = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Session,
      execute: tokenHash =>
        sql`SELECT * FROM sessions WHERE token_hash = ${tokenHash}`,
    })

    const deleteByTokenHash = SqlSchema.void({
      Request: Schema.String,
      execute: tokenHash =>
        sql`DELETE FROM sessions WHERE token_hash = ${tokenHash}`,
    })

    /** Sliding renewal: push the expiry out without rotating the token. */
    const extend = SqlSchema.void({
      Request: Schema.Struct({
        tokenHash: Schema.String,
        expiresAt: Schema.String,
      }),
      execute: ({ tokenHash, expiresAt }) =>
        sql`UPDATE sessions SET expires_at = ${expiresAt} WHERE token_hash = ${tokenHash}`,
    })

    /**
     * Drop sessions whose expiry has already passed. `auth-service` deletes one
     * lazily when a stale cookie is presented; a session nobody returns with
     * would otherwise sit in the table forever. The nightly purge owns it.
     */
    const purgeExpired = (before: string) =>
      Effect.map(
        sql<{ readonly id: string }>`
          DELETE FROM sessions
          WHERE expires_at < ${before}
          RETURNING id
        `,
        rows => rows.length,
      )

    /** Raw statement so user + first session insert atomically. */
    const insertStatement = (session: Session): Statement.Statement<Session> =>
      sql<Session>`INSERT INTO sessions ${sql.insert({ ...session })} RETURNING *`

    /**
     * Revoke every session of `userId` except the one whose hash is
     * `keepTokenHash` (the caller's). A raw statement so a password change can
     * batch it with the credential swap.
     */
    const deleteOthersStatement = (input: {
      readonly userId: UserId
      readonly keepTokenHash: string
    }): Statement.Statement<never> => sql<never>`
      DELETE FROM sessions
      WHERE user_id = ${input.userId} AND token_hash != ${input.keepTokenHash}
    `

    return {
      insert: base.insert,
      findByTokenHash,
      deleteByTokenHash,
      extend,
      purgeExpired,
      insertStatement,
      deleteOthersStatement,
    }
  }),
}) {}

export const SessionRepoLive = Layer.effect(SessionRepo, SessionRepo.make)
