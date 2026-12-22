// Which compaction note goes out, so a root's context never holds two (CompactionNote.tla). A note takes seconds to
// compute and waits in the inbox for the root's next request, and the host runs a compaction ahead of what waits there:
// a note whose compaction is no longer the newest is dropped, and none is made while one is on its way. A note on its
// way across a server restart is not remembered.

export interface CompactionNotes {
  /** A root's compaction ended: whether a note is to be made for it (none while one is on its way). */
  readonly ended: (sessionID: string, compaction: string) => boolean
  /** The note of `compaction` is ready: whether it goes out; it is on its way from here. */
  readonly sending: (sessionID: string, compaction: string) => boolean
  /** The note did not reach the root: none is on its way. */
  readonly refused: (sessionID: string) => void
  /** The host took the note into the inbox, as this item. */
  readonly admitted: (sessionID: string, inboxID: string) => void
  /** An inbox item was delivered or cancelled: a note's ends its way. */
  readonly left: (sessionID: string, inboxID: string) => void
  readonly forget: (sessionID: string) => void
}

export const make = (): CompactionNotes => {
  const newest = new Map<string, string>()
  /** The roots with a note on its way, and its inbox item once it has one. */
  const onItsWay = new Map<string, ReadonlySet<string>>()
  return {
    ended: (sessionID, compaction) => {
      newest.set(sessionID, compaction)
      return !onItsWay.has(sessionID)
    },
    sending: (sessionID, compaction) => {
      if (newest.get(sessionID) !== compaction) return false
      onItsWay.set(sessionID, new Set())
      return true
    },
    refused: (sessionID) => void onItsWay.delete(sessionID),
    admitted: (sessionID, inboxID) => void onItsWay.set(sessionID, new Set([inboxID])),
    left: (sessionID, inboxID) => {
      if (onItsWay.get(sessionID)?.has(inboxID) === true) onItsWay.delete(sessionID)
    },
    forget: (sessionID) => {
      newest.delete(sessionID)
      onItsWay.delete(sessionID)
    },
  }
}
