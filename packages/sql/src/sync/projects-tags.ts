import { type SqlClient } from 'effect/sql'
import { Project, Tag } from '@tali/domain'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { PROJECT_TABLE } from '../project-repo.js'
import { TAG_TABLE } from '../tag-repo.js'
import {
  type SyncEntityDefinition,
  encodeText,
  asText,
  storedVisibility,
  createdVisibility,
  isString,
  isNullableString,
  syncValues,
  withSchema,
  purgeTagReferences,
  purgeProjectReferences,
} from './shared.js'

// ── Project ───────────────────────────────────────────────────────────────

const projectCodec = withSchema<Project>(Project, row => ({
  id: String(row.id),
  type: 'project',
  title: encodeText(row.title),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('project', row.visibility),
  color: asText(row.color),
  createdAt: encodeText(row.createdAt),
}))

export const projectDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'project',
  table: PROJECT_TABLE.table,
  select: selectList(PROJECT_TABLE, { syncManaged: true }),
  writable: new Map([
    ['title', isString],
    ['color', isNullableString],
  ]),
  // Household visibility is fixed (ADR-0011): a patch that tries to choose one
  // is rejected by the sync service's policy guard before this definition runs.
  purge: purgeProjectReferences(sql),
  ...projectCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'project',
    title: encodeText(patch.title),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('project', patch.visibility),
    color: asText(patch.color),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, PROJECT_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, PROJECT_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})

// ── Tag ───────────────────────────────────────────────────────────────────

const tagCodec = withSchema<Tag>(Tag, row => ({
  id: String(row.id),
  type: 'tag',
  name: encodeText(row.name),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('tag', row.visibility),
  color: asText(row.color),
  createdAt: encodeText(row.createdAt),
}))

export const tagDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'tag',
  table: TAG_TABLE.table,
  select: selectList(TAG_TABLE, { syncManaged: true }),
  writable: new Map([
    ['name', isString],
    ['color', isNullableString],
  ]),
  purge: input => [
    ...purgeTagReferences(sql)(input),
    sql`
      DELETE FROM item_tags
      WHERE ${sql.in('tag_id', input.ids)}
        AND NOT EXISTS (
          SELECT 1 FROM tags AS live
          WHERE live.id = item_tags.tag_id AND live.deleted_at IS NULL
        )
    `,
  ],
  ...tagCodec,
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'tag',
    name: encodeText(patch.name),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('tag', patch.visibility),
    color: asText(patch.color),
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, TAG_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, TAG_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
})
