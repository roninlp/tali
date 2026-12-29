import { Semaphore } from 'effect'

import {
  type NoteDraft,
  type NoteEdit,
  noteDraftKey,
  parseNoteDraft,
  serializeNoteDraft,
} from './note-draft'

/**
 * The IDB mirror write may outlive the page. A synchronous journal closes the
 * pagehide/reload gap before that transaction opens. Keep an in-memory copy
 * on quota failure and immediately try IDB instead of waiting for a debounce.
 * Keys include the identity, even when two users share the same browser.
 */
type Entry = NoteEdit & { readonly savedAt: string }

const pending = new Map<string, { entry: Entry; writer: Semaphore.Semaphore }>()

export const noteJournal = (userId: string, noteId: string) => {
  const key = `tali.${userId}.${noteDraftKey(noteId)}`

  const latest = () => pending.get(key)?.entry
  const writer = pending.get(key)?.writer ?? Semaphore.makeUnsafe(1)

  const read = (): NoteDraft | undefined => {
    const active = latest()

    if (active !== undefined) return active

    try {
      return parseNoteDraft(localStorage.getItem(key) ?? undefined)
    } catch {
      return undefined
    }
  }

  const write = (entry: Entry): boolean => {
    pending.set(key, { entry, writer })

    try {
      localStorage.setItem(key, serializeNoteDraft(entry))

      return true
    } catch {
      return false
    }
  }

  const finish = (entry: Entry) => {
    const latest = pending.get(key)?.entry

    if (latest !== undefined && latest !== entry) {
      // The next edit may already be buffered when an older transaction
      // finishes. Rebase only fields that transaction actually changed.
      write({
        ...latest,
        baseTitle:
          entry.baseTitle !== entry.title &&
          latest.baseTitle === entry.baseTitle
            ? entry.title
            : latest.baseTitle,
        baseText:
          entry.baseText !== entry.text && latest.baseText === entry.baseText
            ? entry.text
            : latest.baseText,
      })

      return
    }

    discard(entry)
  }

  const discard = (entry: NoteDraft) => {
    const matches = (other: NoteDraft | undefined) =>
      other !== undefined &&
      other.sequence === entry.sequence &&
      other.savedAt === entry.savedAt &&
      other.text === entry.text &&
      other.title === entry.title

    if (matches(latest())) pending.delete(key)

    try {
      if (matches(parseNoteDraft(localStorage.getItem(key) ?? undefined))) {
        localStorage.removeItem(key)
      }
    } catch {
      // An identical journal recovered after IDB committed is a no-op.
    }
  }

  return { read, write, finish, discard, latest, serialize: writer.withPermit }
}
