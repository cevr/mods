// The digest: the small block of notes a root session starts with, the top of the
// memory hierarchy (Anthropic's "injected context"). It is bounded, by a count
// and by characters, because every injected token is paid in every request and
// a long block is followed less. The notes tagged `start` are the block: a
// person or a session chooses them by the tag, and no other note joins them. A
// store with none tagged gets the notes ranked by use and age instead. It is
// chosen once per session and then kept, so the system prompt, and the
// provider's cache of it, stays the same for the whole session: a note saved or
// tagged mid-session shows from the next session on.
import { Array as Arr } from "effect"
import type { Note } from "./note.ts"

/** How long it takes a note nobody updates to rank half as high, in days. */
export const HALF_LIFE_DAYS = 60
const DAY = 86_400_000

/** The tag that puts a note in the block. */
export const START_TAG = "start"
/** The most characters of note text the tagged notes take together. */
export const START_CHARS = 1_500

export const isStart = (note: Pick<Note, "tags">): boolean => note.tags.includes(START_TAG)

/** What the ranked block, of a store with no tagged note, may hold. */
export interface Limits {
  /** The most notes it holds. */
  readonly notes: number
  /** The most characters its note lines take together, newlines included; the heading is on top. */
  readonly chars: number
}

export const LIMITS: Limits = { notes: 30, chars: 4_000 }

/** How much a note earns its place: asked-for more is higher, older is lower. `shown` never counts. */
export const rank = (note: Note, now: number): number =>
  (1 + Math.log2(1 + note.uses)) * 0.5 ** (Math.max(0, now - note.updated) / DAY / HALF_LIFE_DAYS)

/** A note's line in the block. */
export const lineOf = (note: Note): string => `- #${note.id} ${note.text}${note.tags.length === 0 ? "" : ` [${note.tags.join(", ")}]`}`

export const HEADING = [
  "# Memory",
  "Notes earlier sessions saved with memory_save: durable facts about the user, their preferences and this project's conventions and fixes. Follow them unless the work in front of you shows one is wrong; then correct it with memory_save (its id) or drop it with memory_forget. memory_search finds notes not shown here.",
].join("\n")

export interface Digest {
  /** The block, empty when no note is kept. */
  readonly text: string
  /** The notes in it, in the block's order. */
  readonly ids: ReadonlyArray<number>
}

/** The block's order: global notes first, then the project's, each oldest id first. */
const inOrder = (notes: ReadonlyArray<Note>): ReadonlyArray<Note> =>
  [...notes].sort((a, b) => Number(a.scope === "project") - Number(b.scope === "project") || a.id - b.id)

/** The tagged notes that fit START_CHARS, taken in the block's order: what a search finds never changes which. */
const startOf = (tagged: ReadonlyArray<Note>): ReadonlyArray<Note> => {
  const chosen: Array<Note> = []
  let used = 0
  for (const note of inOrder(tagged)) {
    if (used + note.text.length > START_CHARS) continue
    chosen.push(note)
    used += note.text.length
  }
  return chosen
}

/** The highest-ranked notes that fit `limits`. */
const rankedOf = (notes: ReadonlyArray<Note>, now: number, limits: Limits): ReadonlyArray<Note> => {
  const ranked = [...notes].sort((a, b) => rank(b, now) - rank(a, now) || a.id - b.id)
  const chosen: Array<Note> = []
  let used = 0
  for (const note of ranked) {
    if (chosen.length >= limits.notes) break
    const cost = lineOf(note).length + 1
    if (used + cost > limits.chars) continue
    chosen.push(note)
    used += cost
  }
  return chosen
}

/**
 * The digest of `notes`: those tagged `start` when any is, else the highest-ranked within `limits`, laid out in the
 * block's order, so the same notes always give the same text.
 */
export const digestOf = (notes: ReadonlyArray<Note>, now: number, limits: Limits = LIMITS): Digest => {
  const chosen = inOrder(Arr.match(notes.filter(isStart), { onEmpty: () => rankedOf(notes, now, limits), onNonEmpty: startOf }))
  if (chosen.length === 0) return { text: "", ids: [] }
  const global = chosen.filter((note) => note.scope === "global")
  const project = chosen.filter((note) => note.scope === "project")
  const sections = [
    ...(global.length === 0 ? [] : [["## About the user, in every project", ...global.map(lineOf)].join("\n")]),
    ...(project.length === 0 ? [] : [["## This project", ...project.map(lineOf)].join("\n")]),
  ]
  return { text: [HEADING, ...sections].join("\n\n"), ids: chosen.map((note) => note.id) }
}
