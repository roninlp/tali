import { Schema } from 'effect'
import { Visibility } from './common.js'
import { ErrorEnvelope } from './error.js'
import { ItemType } from './planning/common.js'

/**
 * Sync wire shapes shared by the client store and the sync endpoints.
 *
 * Source of truth: `docs/sync-protocol-draft.md` §3–§4. Transport is plain
 * HTTP JSON, so these are the codecs the API validates with and the web client
 * parses with. The outbox entry itself is queued by the local store (#17); the
 * pull/push envelopes and the change feed land with the sync engine (#18).
 */

/**
 * Discriminator for a syncable entity. Mirrors `ItemType` from
 * `docs/domain-model-draft.md` §2.4; the mirror is schema-agnostic, so every
 * synced aggregate is addressable even before its aggregate model lands.
 */
export const SyncEntityType = ItemType
export type SyncEntityType = Schema.Schema.Type<typeof SyncEntityType>

/**
 * Every syncable entity type as data — the same array `ItemType`'s (and so
 * this union's) literals are built from (#117). Re-exported under the sync
 * vocabulary so consumers that address entities through this module iterate
 * the domain's list instead of re-enumerating the members by hand.
 */
export { ITEM_TYPES as SYNC_ENTITY_TYPES } from './planning/common.js'

/** `delete` is a soft-delete tombstone, not a physical row removal. */
export const SyncOp = Schema.Literals(['upsert', 'delete'])
export type SyncOp = Schema.Schema.Type<typeof SyncOp>

/** An entity addressed without its payload (a feed row, a pending key). */
export interface EntityRef {
  readonly entityType: SyncEntityType
  readonly entityId: string
}

/**
 * The `type \u0000 id` composite key, used as a Map key in push/pull.
 *
 * `(entityType, entityId)` is the real identity of a row across tables, and
 * `\u0000` cannot occur in either half, so concatenation is injective. Two call
 * styles are supported: a ref, or the two fields separately.
 */
export function entityKey(ref: EntityRef): string
export function entityKey(entityType: string, entityId: string): string
export function entityKey(ref: EntityRef | string, entityId?: string): string {
  return typeof ref === 'string'
    ? `${ref}\u0000${entityId ?? ''}`
    : `${ref.entityType}\u0000${ref.entityId}`
}

/**
 * One queued local mutation (the outbox entry).
 *
 * - `clientMutationId` is the idempotency key the server dedupes on.
 * - `baseVersion` is the row version the client last saw (`0` = insert); it is
 *   the optimistic-concurrency anchor, not a version the client assigns. When
 *   an entity already has an un-acked entry, a second edit stores the same
 *   anchor (the client still has not seen a newer server version). The push
 *   engine sends each entity's entries in FIFO order and **replaces** the
 *   anchor of every entry after the first with the `version` returned for the
 *   preceding entry — the server-side chain described in
 *   `docs/sync-protocol-draft.md` §4.3.
 * - `patch` carries **only** the fields the user changed, which is what makes
 *   field-level LWW possible. Server-assigned fields (`version`, `updatedAt`)
 *   never appear here; the client's edit time travels in `clientUpdatedAt`.
 * - `clientUpdatedAt` is the LWW input, validated as an ISO-8601 UTC string.
 * - `base` holds, for each patched field, the value the client saw before the
 *   edit (absent on a create). On a conflict the server applies a field whose
 *   stored value still equals its base — nobody else changed it — and settles
 *   only a field that really changed on both sides by LWW. Optional: an entry
 *   from a client that predates it keeps whole-patch LWW (§6).
 */
export const SyncPushEntry = Schema.Struct({
  clientMutationId: Schema.String,
  entityType: SyncEntityType,
  entityId: Schema.String,
  baseVersion: Schema.Int,
  op: SyncOp,
  patch: Schema.Record(Schema.String, Schema.Unknown),
  base: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  clientUpdatedAt: Schema.DateTimeUtcFromString,
})
/**
 * The *encoded* (wire/storage) shape: `clientUpdatedAt` stays a UTC string.
 * The outbox persists this form and `POST /sync/push` accepts it.
 */
export type SyncPushEntry = Schema.Codec.Encoded<typeof SyncPushEntry>

// ── Pull ──────────────────────────────────────────────────────────────────

/**
 * One committed mutation in the household feed. `seq` is the global pull
 * cursor; `version` is the row's new per-row conflict counter. `ownerId` and
 * `visibility` are denormalized so pull can filter without a join.
 */
export const ChangeFeedEntry = Schema.Struct({
  seq: Schema.Int,
  entityType: SyncEntityType,
  entityId: Schema.String,
  op: SyncOp,
  version: Schema.Int,
  updatedAt: Schema.String,
  ownerId: Schema.String,
  visibility: Visibility,
})
export type ChangeFeedEntry = Schema.Schema.Type<typeof ChangeFeedEntry>

/**
 * One syncable row in its latest state. `data` holds the entity's own fields;
 * sync metadata stays in the envelope so the mirror can compare versions
 * without knowing each aggregate's schema.
 */
export const SyncEntityRow = Schema.Struct({
  entityType: SyncEntityType,
  entityId: Schema.String,
  version: Schema.Int,
  updatedAt: Schema.String,
  deletedAt: Schema.NullOr(Schema.String),
  data: Schema.Record(Schema.String, Schema.Unknown),
})
export type SyncEntityRow = Schema.Schema.Type<typeof SyncEntityRow>

/** A row that stopped being visible to this client (visibility flip / purge). */
export const SyncRemovedEntry = Schema.Struct({
  entityType: SyncEntityType,
  entityId: Schema.String,
})
export type SyncRemovedEntry = Schema.Schema.Type<typeof SyncRemovedEntry>

export const SyncPullResponse = Schema.Struct({
  entries: Schema.Array(ChangeFeedEntry),
  items: Schema.Array(SyncEntityRow),
  /** Rows this client may no longer see; remove them from the mirror. */
  removed: Schema.Array(SyncRemovedEntry),
  /** Max `seq` actually returned (resumable), never below the request cursor. */
  nextCursor: Schema.Int,
  hasMore: Schema.Boolean,
  /**
   * True when the cursor cannot be served incrementally: it predates the
   * retained feed window, is ahead of the newest feed row, or belongs to
   * another database epoch (a restored backup). The client re-bootstraps.
   */
  resetRequired: Schema.Boolean,
  /**
   * The server's database epoch. The client stores it next to its cursor and
   * sends it back on the next pull; a mismatch answers `resetRequired`.
   * Optional so a client tolerates a server that predates it.
   */
  epoch: Schema.optional(Schema.String),
})
export type SyncPullResponse = Schema.Schema.Type<typeof SyncPullResponse>

/**
 * Fresh install / cleared mirror / `resetRequired` (§3.3). Returns the visible
 * live rows plus the feed cursor to continue incrementally.
 *
 * Paged by keyset: pass `nextPageToken` back as `pageToken` for the next page.
 * `nextOffset` is the legacy `offset` paging, kept for clients that predate
 * the token; offset paging can skip a row that changes between page requests.
 */
export const SyncBootstrapResponse = Schema.Struct({
  items: Schema.Array(SyncEntityRow),
  nextOffset: Schema.Int,
  hasMore: Schema.Boolean,
  /** Max feed `seq` at bootstrap; the client continues from here. */
  cursor: Schema.Int,
  /** Opaque keyset token for the next page; present when `hasMore`. */
  nextPageToken: Schema.optional(Schema.String),
  /** The database epoch `cursor` belongs to (see `SyncPullResponse.epoch`). */
  epoch: Schema.optional(Schema.String),
})
export type SyncBootstrapResponse = Schema.Schema.Type<
  typeof SyncBootstrapResponse
>

// ── Push ──────────────────────────────────────────────────────────────────

export const SyncPushRequest = Schema.Struct({
  /** Chunked by the client; the server caps a request at 200 entries. */
  entries: Schema.Array(SyncPushEntry),
})
export type SyncPushRequest = Schema.Schema.Type<typeof SyncPushRequest>

const AppliedResult = Schema.TaggedStruct('applied', {
  clientMutationId: Schema.String,
  entityType: SyncEntityType,
  entityId: Schema.String,
  version: Schema.Int,
  seq: Schema.Int,
  item: Schema.optional(SyncEntityRow),
})

const AlreadyAppliedResult = Schema.TaggedStruct('alreadyApplied', {
  clientMutationId: Schema.String,
  entityType: SyncEntityType,
  entityId: Schema.String,
  version: Schema.Int,
  seq: Schema.Int,
  item: Schema.optional(SyncEntityRow),
})

const ConflictResult = Schema.TaggedStruct('conflict', {
  clientMutationId: Schema.String,
  entityType: SyncEntityType,
  entityId: Schema.String,
  version: Schema.Int,
  seq: Schema.Int,
  item: Schema.optional(SyncEntityRow),
})

const TombstoneResult = Schema.TaggedStruct('tombstone', {
  clientMutationId: Schema.String,
  entityType: SyncEntityType,
  entityId: Schema.String,
  version: Schema.Int,
  seq: Schema.Int,
  item: Schema.optional(SyncEntityRow),
})

/**
 * A **non-retryable** per-entry failure: the server could not apply this entry
 * as written, and retrying the identical entry can never succeed. Examples are
 * a patch the aggregate's schema rejects, a live tag name another member
 * already owns, or a row whose foreign-key parent is missing.
 *
 * One rejected entry never rejects the rest of its push. The client acks and
 * drops it so it cannot wedge the outbox behind a permanent failure; `code` is
 * stable for programmatic handling, `message` is for diagnosis only.
 */
const RejectedResult = Schema.TaggedStruct('rejected', {
  clientMutationId: Schema.String,
  entityType: SyncEntityType,
  entityId: Schema.String,
  code: Schema.String,
  message: Schema.String,
})

/** Per-entry outcome (`docs/sync-protocol-draft.md` §4.3). */
export const SyncPushResult = Schema.Union([
  AppliedResult,
  AlreadyAppliedResult,
  ConflictResult,
  TombstoneResult,
  RejectedResult,
])
export type SyncPushResult = Schema.Schema.Type<typeof SyncPushResult>

export const SyncPushResponse = Schema.Struct({
  results: Schema.Array(SyncPushResult),
  /** Highest `seq` written (or deduped) by this push; the client may advance. */
  cursor: Schema.Int,
})
export type SyncPushResponse = Schema.Schema.Type<typeof SyncPushResponse>

/**
 * Stable client-facing codes for sync failures carried by the shared
 * plain-HTTP `ErrorEnvelope` (`docs/error-model-draft.md` §5).
 */
export const SYNC_ERROR_CODES = [
  'NoHousehold',
  'Unauthorized',
  'BadRequest',
  'Forbidden',
  'UnsupportedEntity',
  'StaleCursor',
  'Conflict',
  'InternalError',
] as const
export type SyncErrorCode = (typeof SYNC_ERROR_CODES)[number]

/**
 * Decode the shared plain-HTTP error body, or `None` when the response is not
 * one (a proxy page, a truncated body). Callers fall back to a synthetic code
 * rather than inventing `message`/`retryable` values the server never sent.
 */
export const decodeErrorEnvelope = Schema.decodeUnknownOption(ErrorEnvelope)

/**
 * One field's value against the client's base. A missing value is `null` on
 * both sides (the client records a field its mirror lacked as `null`), and
 * object keys are compared in sorted order, so a reordered timing or
 * frequency object still counts as unchanged.
 */
export const sameSyncValue = (a: unknown, b: unknown): boolean =>
  canonicalJson(a) === canonicalJson(b)

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key, inner: unknown) =>
    inner !== null && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : inner,
  )
