// What he has typed as his own answer, by message id: a draft belongs to its question, never to a row's place on
// the page or to the field that shows it. A row drawn again (a refresh, the message opened or closed, another
// question answered) shows its own draft; one answered or closed elsewhere leaves none behind. Plain data, with no
// Solid and no DOM, so mods/digest/http/drafts.test.ts checks it in the workspace's own tests.

/** The drafts, by message id; a question with none typed is absent. */
export type Drafts = ReadonlyMap<string, string>

/** No draft at all. */
export const none: Drafts = new Map()

/** The draft of `id`: what was last typed there, or nothing. */
export const draftOf = (drafts: Drafts, id: string): string => drafts.get(id) ?? ""

/** `text` typed as the draft of `id`; an emptied field leaves no draft. */
export const typed = (drafts: Drafts, id: string, text: string): Drafts => {
  const next = new Map(drafts)
  if (text === "") next.delete(id)
  else next.set(id, text)
  return next
}

/** The answer to `id` went (or the question had closed): its draft goes, and no other. */
export const answered = (drafts: Drafts, id: string): Drafts => {
  if (!drafts.has(id)) return drafts
  const next = new Map(drafts)
  next.delete(id)
  return next
}

/** The drafts of the questions still open (`open`, by message id): a question closed elsewhere keeps none. */
export const keptFor = (drafts: Drafts, open: ReadonlySet<string>): Drafts => {
  if ([...drafts.keys()].every((id) => open.has(id))) return drafts
  return new Map([...drafts].filter(([id]) => open.has(id)))
}
