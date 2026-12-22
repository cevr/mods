// Which recent turns a derived checkpoint keeps word for word beside it. The host keeps a tail of the conversation from
// a turn it picks, and takes the compaction hook's own pick in its place (the fork's core session/compaction.ts,
// `metadata.keepID`). Its pick in an idle root is the compaction note before, so the ledger and the status stood in the
// context twice. This pick starts after the last turn that says what the checkpoint and its note say again.
import { Array as Arr, Option, Schema } from "effect"

/** A turn as the kept range shows it: its id, its type and its words (a call's input and output among them). */
export interface Turn {
  readonly id: string
  readonly type: string
  readonly words: string
}

/** The most tokens kept, as the host's own default. */
export const KEEP_TOKENS = 15_000
/** The most characters of a call's output a kept turn shows, as the host cuts it. */
export const OUTPUT_SHOWN = 1_250
/** The pick that keeps no turn: no message has this id, so the host rebuilds no tail. */
export const KEEPS_NONE = "none"

/** A status listing, whole or as a cell's output quotes it: a run's heading and its first unit. */
const LISTING = /orchestrate: run [^:\n]+:(?:\n|\\n)- /

/** Words as a call's JSON input holds them. */
const encodeWords = Schema.encodeSync(Schema.fromJsonString(Schema.String))
const inJson = (words: string): string => encodeWords(words).slice(1, -1)

/** Whether a turn says again what a compaction says: one of `marks` (the note's own lines), a status listing, or an open queue item. */
export const restates =
  (marks: ReadonlyArray<string>, queue: ReadonlyArray<string>) =>
  (turn: Turn): boolean =>
    [...marks, ...queue].some((words) => words !== "" && (turn.words.includes(words) || turn.words.includes(inJson(words)))) || LISTING.test(turn.words)

/** The first of `turns` within the token bound, counted from the newest, which always stays. */
const withinBound = (turns: ReadonlyArray<Turn>): number => {
  const state = { used: 0, from: turns.length }
  while (state.from > 0) {
    state.used += Arr.reduce(turns.slice(state.from - 1, state.from), 0, (sum, turn) => sum + Math.round(turn.words.length / 4))
    if (state.used > KEEP_TOKENS) break
    state.from -= 1
  }
  return Math.min(state.from, Math.max(0, turns.length - 1))
}

/**
 * The turn to keep from, of `turns` (those since the compaction before, oldest first), or `KEEPS_NONE`; none leaves the
 * pick to the host, when no turn restates anything. `sent` is what the host asked to have summarized: a summary it
 * writes ahead of time covers the turns before its newest answer only, so that answer and what follows it always stay.
 */
export const keptFrom = (turns: ReadonlyArray<Turn>, sent: ReadonlySet<string>, again: (turn: Turn) => boolean): Option.Option<string> => {
  const last = turns.findLastIndex(again)
  if (last < 0) return Option.none()
  const start = last + 1 + withinBound(turns.slice(last + 1))
  const covered = turns.findLastIndex((turn) => sent.has(turn.id))
  const uncovered = turns.findIndex((turn, at) => sent.size > 0 && at > covered && turn.type === "assistant")
  const from = Option.match(Option.liftPredicate(uncovered, (at) => at >= 0), { onNone: () => start, onSome: (at) => Math.min(start, at) })
  return Option.some(Option.match(Arr.get(turns, from), { onNone: () => KEEPS_NONE, onSome: (turn) => turn.id }))
}
