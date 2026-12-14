import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient, SqlModel, SqlSchema, Statement } from 'effect/sql'
import {
  HouseholdId,
  Session,
  User,
  type UserId,
  type UserPreferences,
} from '@tali/domain'
import { type PreferencesRow, toPreferences } from './user-preferences-repo'

/** What one session cookie resolves to, read in a single statement. */
export interface SessionPrincipalRow {
  readonly expiresAt: string
  readonly user: User
  readonly householdId: HouseholdId | null
  /** `none` when the user has never saved settings. */
  readonly preferences: Option.Option<UserPreferences>
}

const decodeUser = Schema.decodeUnknownEffect(User)
const decodeHousehold = Schema.decodeUnknownEffect(Schema.NullOr(HouseholdId))

interface PrincipalJoinRow {
  readonly sessionExpiresAt: string
  readonly memberHouseholdId: string | null
  readonly prefUserId: string | null
  readonly prefTimeZone: PreferencesRow['timeZone']
  readonly prefWeekStart: PreferencesRow['weekStart']
  readonly prefDigits: PreferencesRow['digits']
  readonly prefDashboardSectionOrder: string
  readonly prefCheckedItemPlacement: PreferencesRow['checkedItemPlacement']
  readonly prefCreatedAt: string
  readonly prefUpdatedAt: string
}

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

    /**
     * The hot path of every authenticated request: session, user, membership
     * and stored preferences in one statement instead of four serial reads.
     * The caller applies expiry, renewal and the preferences fallback.
     * `u.*` decodes as the `User`; every other column is prefixed so none
     * collides with a user column.
     */
    const findPrincipalByTokenHash = (tokenHash: string) =>
      Effect.gen(function* () {
        const rows = yield* sql<PrincipalJoinRow>`
          SELECT u.*,
            s.expires_at AS session_expires_at,
            m.household_id AS member_household_id,
            p.user_id AS pref_user_id,
            p.time_zone AS pref_time_zone,
            p.week_start AS pref_week_start,
            p.digits AS pref_digits,
            p.dashboard_section_order AS pref_dashboard_section_order,
            p.checked_item_placement AS pref_checked_item_placement,
            p.created_at AS pref_created_at,
            p.updated_at AS pref_updated_at
          FROM sessions s
          JOIN users u ON u.id = s.user_id
          LEFT JOIN memberships m ON m.user_id = u.id
          LEFT JOIN user_preferences p ON p.user_id = u.id
          WHERE s.token_hash = ${tokenHash}
        `
        const row = rows[0]
        if (row === undefined) return Option.none<SessionPrincipalRow>()
        const user = yield* decodeUser(row)
        const householdId = yield* decodeHousehold(row.memberHouseholdId)
        return Option.some<SessionPrincipalRow>({
          expiresAt: row.sessionExpiresAt,
          user,
          householdId,
          preferences:
            row.prefUserId === null
              ? Option.none()
              : Option.some(
                  toPreferences({
                    userId: user.id,
                    timeZone: row.prefTimeZone,
                    weekStart: row.prefWeekStart,
                    digits: row.prefDigits,
                    dashboardSectionOrder: row.prefDashboardSectionOrder,
                    checkedItemPlacement: row.prefCheckedItemPlacement,
                    createdAt: row.prefCreatedAt,
                    updatedAt: row.prefUpdatedAt,
                  }),
                ),
        })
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
      findPrincipalByTokenHash,
      deleteByTokenHash,
      extend,
      purgeExpired,
      insertStatement,
      deleteOthersStatement,
    }
  }),
}) {}

export const SessionRepoLive = Layer.effect(SessionRepo, SessionRepo.make)
