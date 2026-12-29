import { Option, Schema } from 'effect'

/** Older IndexedDB drafts contain just text, version and a timestamp. */
export const NoteDraft = Schema.Struct({
  /** The note version the text was written against. */
  version: Schema.Int,
  text: Schema.String,
  title: Schema.optional(Schema.String),
  baseTitle: Schema.optional(Schema.String),
  sequence: Schema.optional(Schema.Int),
  /** ISO instant, for diagnostics. */
  savedAt: Schema.String,
  /**
   * The durable text this draft extends (the editor's last committed text).
   *
   * The version alone cannot tell our own ack from a remote edit: both move
   * the mirror forward. If the reopened mirror still shows exactly `baseText`,
   * no remote text landed and the draft is the user's newer intent — even if
   * the version moved while the draft was being written. Optional so drafts
   * from earlier builds keep the version-only heuristic.
   */
  baseText: Schema.optional(Schema.String),
})

export type NoteDraft = typeof NoteDraft.Type

export type DraftDecision =
  | { readonly apply: true; readonly text: string }
  | {
      readonly apply: false
      readonly reason: 'missing' | 'empty' | 'server-newer' | 'unchanged'
    }

const noteDraftJson = Schema.fromJsonString(NoteDraft)

export const noteDraftKey = (noteId: string): string => `note.draft.${noteId}`

export const parseNoteDraft = (
  raw: string | undefined,
): NoteDraft | undefined => {
  if (raw === undefined) return undefined

  return Schema.decodeOption(noteDraftJson)(raw).pipe(Option.getOrUndefined)
}

export const serializeNoteDraft = (draft: NoteDraft): string =>
  JSON.stringify(draft)

/**
 * Decide what the editor should show after reopening a note. `serverVersion`
 * is the mirror's last server version (0 for a never-synced local note) and
 * `serverText` the text currently rendered from the mirror.
 */
export const reconcileDraft = (input: {
  readonly draft: NoteDraft | undefined
  readonly serverVersion: number
  readonly serverText: string
  readonly hasPending: boolean
}): DraftDecision => {
  const { draft } = input

  if (draft === undefined) return { apply: false, reason: 'missing' }

  if (draft.text === input.serverText) {
    return { apply: false, reason: 'unchanged' }
  }

  // A queued mutation is this device's newest intent: the push engine will
  // carry it to the server in FIFO order, so the draft is not stale.
  if (input.hasPending) return { apply: true, text: draft.text }

  if (draft.baseText !== undefined) {
    if (input.serverText === draft.baseText) {
      return { apply: true, text: draft.text }
    }

    // Defensive: a draft written against this version with no later mirror
    // move. (A remote text change always bumps the version first.)
    if (draft.version >= input.serverVersion) {
      return { apply: true, text: draft.text }
    }

    return { apply: false, reason: 'server-newer' }
  }

  // Legacy drafts without `baseText` cannot tell an ack from a remote edit;
  // an empty one may not overwrite stored text and the version wins ties.
  if (draft.text === '') return { apply: false, reason: 'empty' }

  if (draft.version >= input.serverVersion) {
    return { apply: true, text: draft.text }
  }

  return { apply: false, reason: 'server-newer' }
}

export const NoteEdit = Schema.Struct({
  title: Schema.String,
  text: Schema.String,
  baseTitle: Schema.String,
  baseText: Schema.String,
  sequence: Schema.Int,
  version: Schema.Int,
})

export type NoteEdit = typeof NoteEdit.Type

export interface NoteFields {
  readonly title: string
  readonly text: string
}

/** A remote change to one field never makes the other field dirty. */
export const reconcileNoteEdit = (edit: NoteEdit, current: NoteFields) => {
  const titleDirty =
    edit.title !== edit.baseTitle && edit.title !== current.title

  const bodyDirty = edit.text !== edit.baseText && edit.text !== current.text

  return {
    title: titleDirty ? edit.title : current.title,
    text: bodyDirty ? edit.text : current.text,
    baseTitle: titleDirty ? edit.baseTitle : current.title,
    baseText: bodyDirty ? edit.baseText : current.text,
    dirty: titleDirty || bodyDirty,
    conflict:
      (titleDirty && edit.baseTitle !== current.title) ||
      (bodyDirty && edit.baseText !== current.text),
  }
}

export const recoverNoteEdit = (
  draft: NoteDraft | undefined,
  current: NoteFields,
  version: number,
): NoteEdit => {
  const baseText = draft?.baseText ?? current.text

  return {
    title: draft?.title ?? current.title,
    text:
      draft?.text === '' && draft.baseText === undefined
        ? current.text
        : (draft?.text ?? current.text),
    baseTitle: draft?.baseTitle ?? current.title,
    baseText,
    sequence: draft?.sequence ?? 0,
    version: draft?.version ?? version,
  }
}
