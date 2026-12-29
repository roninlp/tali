import { Predicate } from 'effect'
import { type SqlClient } from 'effect/sql'
import { noteDocumentText, Note, normalizePersian } from '@tali/domain'
import { insertStatement, selectList, updateStatement } from '../columns.js'
import { NOTE_TABLE } from '../note-repo.js'
import {
  type SyncEntityDefinition,
  encodeText,
  asBit,
  asText,
  storedVisibility,
  createdVisibility,
  parseJson,
  asStringArray,
  isString,
  isNullableString,
  isBoolean,
  isStringArray,
  isOneOf,
  isJson,
  mergeFields,
  syncValues,
  withSchema,
  purgeItemTagJoins,
  purgeNoteSearch,
} from './shared.js'

// ── Note ──────────────────────────────────────────────────────────────────

const noteCodec = withSchema<Note>(Note, row => ({
  id: String(row.id),
  type: 'note',
  title: encodeText(row.title),
  body: parseJson(row.body),
  plainText: encodeText(row.plainText),
  ownerId: encodeText(row.ownerId),
  householdId: encodeText(row.householdId),
  visibility: storedVisibility('note', row.visibility),
  color: asText(row.color),
  isPinned: asBit(row.isPinned),
  isArchived: asBit(row.isArchived),
  tagIds: asStringArray(row.tagIds),
  createdAt: encodeText(row.createdAt),
}))

// Only legacy rows without a document can supply their own fallback text.
const indexedNoteText = (body: unknown, fallback: unknown): string =>
  Predicate.isObject(body) && Array.isArray(body.content)
    ? noteDocumentText(body)
    : encodeText(fallback)

export const noteDefinition = (
  sql: SqlClient.SqlClient,
): SyncEntityDefinition => ({
  entityType: 'note',
  table: NOTE_TABLE.table,
  select: selectList(NOTE_TABLE, { syncManaged: true }),
  writable: new Map([
    ['title', isString],
    ['body', isJson],
    ['plainText', isString],
    ['color', isNullableString],
    ['isPinned', isBoolean],
    ['isArchived', isBoolean],
    ['tagIds', isStringArray],
    ['visibility', isOneOf('private', 'shared')],
  ]),
  purge: input => [
    ...purgeNoteSearch(sql)(input),
    ...purgeItemTagJoins(sql, 'note', 'notes')(input),
  ],
  ...noteCodec,
  merge: input => {
    const next = mergeFields({}, input)
    // A simultaneous edit of the same field cannot be resolved by a device
    // clock. The losing client keeps a private recovery copy at ack time.
    if (input.conflict && input.uncontested !== undefined) {
      for (const field of ['title', 'body']) {
        if (!input.uncontested.has(field)) next[field] = input.current[field]
      }
    }
    next.plainText = indexedNoteText(
      next.body,
      next.body === input.current.body && input.patch.body !== undefined
        ? input.current.plainText
        : next.plainText,
    )
    return next
  },
  defaults: (patch, context) => ({
    id: context.entityId,
    type: 'note',
    title: encodeText(patch.title),
    body: patch.body === undefined ? null : patch.body,
    plainText: indexedNoteText(patch.body, patch.plainText),
    ownerId: context.userId,
    householdId: context.householdId,
    visibility: createdVisibility('note', patch.visibility),
    color: asText(patch.color),
    isPinned: patch.isPinned === true,
    isArchived: patch.isArchived === true,
    tagIds: Array.isArray(patch.tagIds) ? patch.tagIds : [],
    createdAt: asText(patch.createdAt) ?? context.clientUpdatedAt,
  }),
  insert: state =>
    insertStatement(sql, NOTE_TABLE, {
      values: syncValues(state),
      onConflict: true,
    }),
  update: (state, expectedVersion) =>
    updateStatement(sql, NOTE_TABLE, {
      id: state.entityId,
      values: syncValues(state),
      expectedVersion,
    }),
  /**
   * The note search index (#41).
   *
   * The index holds the **folded** title and body (`normalizePersian`), so a
   * note written in one Persian spelling is found by the other. Both
   * statements are gated on the note row having reached this write's
   * version/timestamp: a lost compare-and-set therefore leaves the index
   * describing the row that is actually stored.
   *
   * The first statement drops the note's previous index row, the second
   * writes the new one — both inside the same batch as the row write, so the
   * index never lags behind a committed note.
   *
   * A write that leaves the indexed text alone (pin, archive, tag, colour or
   * visibility changes) has nothing to rewrite, so the pair is skipped. The
   * comparison is on the **merged** values rather than a list of patch fields:
   * title and plainText are the only inputs to the index, so any other field
   * changing is covered without this hook knowing which fields those are.
   * An insert has no previous row and always indexes.
   */
  index: ({ state, previous }) => {
    if (
      previous !== undefined &&
      previous.data.title === state.data.title &&
      previous.data.plainText === state.data.plainText
    ) {
      return []
    }
    const noteId = state.entityId
    const title = normalizePersian(encodeText(state.data.title))
    const body = normalizePersian(encodeText(state.data.plainText))
    const landed = sql`
      EXISTS (
        SELECT 1 FROM notes
        WHERE id = ${noteId} AND version = ${state.version} AND updated_at = ${state.updatedAt}
      )
    `
    return [
      sql`DELETE FROM notes_fts WHERE note_id = ${noteId} AND ${landed}`,
      sql`
        INSERT INTO notes_fts (note_id, search_title, search_body)
        SELECT ${noteId}, ${title}, ${body} WHERE ${landed}
      `,
    ]
  },
})
