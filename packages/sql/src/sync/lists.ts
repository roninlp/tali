import { type SqlClient } from 'effect/sql'
import { List, validateListItem } from '@tali/domain'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { LIST_TABLE } from '../list-repo.js'
import { LIST_ITEM_TABLE } from '../planning-list-item-repo.js'
import {
  type SyncEntityMeta,
  type SyncRawRow,
  type SyncEntityDefinition,
  encodeText,
  encodeInt,
  asBit,
  asText,
  storedVisibility,
  createdVisibility,
  asStringArray,
  isString,
  isNullableString,
  isBoolean,
  isInt,
  isStringArray,
  isOneOf,
  mergeFields,
  syncValues,
  withSchema,
  purgeItemTagJoins,
} from './shared.js'

// ── List ──────────────────────────────────────────────────────────────────

const listSchemaCodec = withSchema<List>(List, row => ({
  id: String(row.id),
  type: 'list',
  title: encodeText(row.title),
  description: asText(row.description),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('list', row.visibility),
  color: asText(row.color),
  icon: asText(row.icon),
  sort: encodeText(row.sort),
  checkedPlacement: encodeText(row.checkedPlacement),
  createdAt: encodeText(row.createdAt),
}))

/**
 * `lastWriterId` is server-managed attribution (#39). It is carried in the
 * hydrated list data for the "updated by" label but is not in the List model or
 * the client-writable allowlist, so a patch can never forge it.
 */
const listCodec = {
  validate: (
    data: Record<string, unknown>,
    meta: SyncEntityMeta,
  ): Record<string, unknown> => {
    const encoded = listSchemaCodec.validate(data, meta)
    // The List model has no attribution field; keep the server-managed value
    // across the codec so a merge of an untouched row is still a no-op.
    return typeof data.lastWriterId === 'string'
      ? { ...encoded, lastWriterId: data.lastWriterId }
      : encoded
  },
  hydrate: (row: SyncRawRow): Record<string, unknown> => ({
    ...listSchemaCodec.hydrate(row),
    lastWriterId: asText(row.lastWriterId),
  }),
}

export const listDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'list',
  table: LIST_TABLE.table,
  select: selectList(LIST_TABLE, { syncManaged: true }),
  writable: new Map([
    ['title', isString],
    ['description', isNullableString],
    ['color', isNullableString],
    ['icon', isNullableString],
    ['sort', isOneOf('manual', 'alpha', 'status')],
    ['checkedPlacement', isOneOf('inPlace', 'bottom')],
    ['visibility', isOneOf('private', 'shared')],
  ]),
  ...listCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'list',
    title: encodeText(patch.title),
    description: asText(patch.description),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('list', patch.visibility),
    color: asText(patch.color),
    icon: asText(patch.icon),
    sort: encodeText(patch.sort) || 'manual',
    checkedPlacement: encodeText(patch.checkedPlacement) || 'bottom',
    lastWriterId: context.userId,
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, LIST_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, LIST_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

// ── ListItem ──────────────────────────────

/**
 * Hydrate a `list_items` row into the aggregate's own field names. The wire
 * field for the physical `ordering` column is `order` (the model's name); the
 * descriptor quotes the SELECT alias because `order` is an SQL keyword.
 */
const listItemNormalize = (row: SyncRawRow): Record<string, unknown> => ({
  id: String(row.id),
  type: 'listItem',
  name: encodeText(row.name),
  done: asBit(row.done),
  order: encodeInt(row.order),
  listId: asText(row.listId),
  checkedAt: asText(row.checkedAt),
  color: asText(row.color),
  tagIds: asStringArray(row.tagIds),
  lastWriterId: asText(row.lastWriterId),
  ownerId: encodeText(row.ownerId),
  visibility: storedVisibility('listItem', row.visibility),
  createdAt: encodeText(row.createdAt),
})

const LIST_ITEM_COMPLETION = { field: 'done', value: true }

export const listItemDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => {
  // `validate` is identity: the wire predates strict aggregate validation, and
  // rows the engine must still accept do not satisfy the #33 model — a
  // delete-only tombstone has no `name`, and a pre-#39 orphan row has no
  // `listId` (the parent link below stays optional for both). The value
  // guards live in the writable map and `defaults` instead; the domain
  // invariant (a non-blank name) is the `invariant` hook below.
  const validateIdentity = (
    data: Record<string, unknown>,
  ): Record<string, unknown> => data
  return {
    entityType: 'listItem',
    table: LIST_ITEM_TABLE.table,
    select: selectList(LIST_ITEM_TABLE, { syncManaged: true }),
    writable: new Map([
      ['name', isString],
      ['done', isBoolean],
      ['order', isInt],
      ['listId', isNullableString],
      ['color', isNullableString],
      ['tagIds', isStringArray],
      ['visibility', isOneOf('private', 'shared')],
    ]),
    // Checklist done-wins: "I ticked it" beats "I renamed it" (§6.3).
    completion: LIST_ITEM_COMPLETION,
    // Items inherit the list's visibility but may be narrower (ADR-0011). The
    // parent link stays optional: a delete-only tombstone patch carries no
    // `listId`, and the pre-#39 orphan rows never had one. When it is absent
    // the sync service forces the item private (owner-only) rather than
    // letting a missing parent choose a visibility.
    parent: {
      entityType: 'list',
      field: 'listId',
      column: 'list_id',
      visibility: 'ceiling',
      optional: true,
      cascade: false,
    },
    purge: purgeItemTagJoins(sql, 'listItem', 'list_items'),
    defaults: (patch, context) => {
      const done = patch.done === true
      return {
        id: context.entityId,
        type: 'listItem',
        name: encodeText(patch.name),
        done,
        order: encodeInt(patch.order),
        listId: asText(patch.listId),
        checkedAt: done ? context.now : null,
        color: asText(patch.color),
        tagIds: Array.isArray(patch.tagIds) ? patch.tagIds : [],
        lastWriterId: context.userId,
        ownerId: context.userId,
        visibility: createdVisibility('listItem', patch.visibility),
        createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
      }
    },
    hydrate: row => listItemNormalize(row),
    validate: validateIdentity,
    invariant: data => validateListItem({ name: encodeText(data.name) }),
    merge: input => {
      const next = mergeFields({ completion: LIST_ITEM_COMPLETION }, input)
      // The completion audit column follows the done flag. On a ticked-wins
      // conflict the original `checkedAt` is preserved.
      next.checkedAt =
        next.done === true
          ? input.current.done === true
            ? (input.current.checkedAt ?? null)
            : input.now
          : null
      return next
    },
    insert: state =>
      insertStatement(sql, LIST_ITEM_TABLE, {
        values: syncValues(state),
        onConflict: true,
      }),
    update: (state, expectedVersion) =>
      updateStatement(sql, LIST_ITEM_TABLE, {
        id: state.entityId,
        values: syncValues(state),
        expectedVersion,
      }),
  }
}
