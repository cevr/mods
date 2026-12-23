/**
 * Where a cell stands, in words: the top-level line it is at, the tool that line waits on, and the lines after it. The
 * answer of a cell that runs on, its row and its end name it (CELL-OUTLIVES-TURN.md (a), (d)).
 *
 * @module
 */
import { Option, Predicate } from "effect"
import type { Json } from "./frame.ts"

/** The top-level line a cell stands at, its last one, and the tool it waits on (none: a timer, or its own work). */
export interface Standing {
  readonly line: number
  readonly lines: number
  readonly call?: string
  /** What it set that no save has, by name (worker/cell-sets.ts); absent, nothing. */
  readonly unsaved?: ReadonlyArray<string>
}

/** `line 2 (tools.slow)`. */
export const lineWords = (at: Standing): string =>
  `line ${at.line}${Option.match(Option.fromUndefinedOr(at.call), { onNone: () => "", onSome: (call) => ` (tools.${call})` })}`

/** `stopped in line 3 (tools.slow), which may have run in part; lines 4 to 9 did not run`: a cell stopped where it stood. */
export const stoppedWords = (at: Standing): string =>
  `stopped in ${lineWords(at)}, which may have run in part${Option.match(unrunWords(at), { onNone: () => "", onSome: (unrun) => `; ${unrun}` })}`

/** What is said of a call with no answer; what became of a shell it ran is said beside it, by the letter (handle.ts `fateWords`). */
const UNANSWERED = "; what the call answered is not known"

/** What a call answered: its text as the letter shows it, and the `state` field of the answer when it has one. */
export interface Answered {
  readonly text: string
  readonly state: Option.Option<string>
}

/** The state of an answer that carries one, read from the value itself (never from its text). */
export const stateOf = (answer: Json): Option.Option<string> =>
  Option.flatMap(Option.liftPredicate(answer, Predicate.hasProperty("state")), (record) => Option.liftPredicate(record.state, Predicate.isString))

/** `; the call answered: …`, and that nothing more comes when a shell call's answer is its shell's end: a shell left running sends a notice later. */
const answeredWords = (at: Standing, answer: Answered): string =>
  Option.match(Option.filter(answer.state, (state) => at.call === "shell" && state !== "running"), {
    onNone: () => `; the call answered: ${answer.text}`,
    onSome: () => `; no further notice of that shell comes; the call answered: ${answer.text}`,
  })

/** `; not saved when it stopped, so each holds what the last save has: late, rows`; nothing when all it set was saved. The registry says the same from the row (@dotfiles/opencode-wake `lostCell`). */
export const unsavedWords = (names: ReadonlyArray<string> | undefined): string =>
  Option.match(Option.filter(Option.fromUndefinedOr(names), (all) => all.length > 0), { onNone: () => "", onSome: (all) => `; not saved when it stopped, so each holds what the last save has: ${all.join(", ")}` })

/**
 * What a lost cell says of itself, in the words its row says when no one settled it (@dotfiles/opencode-wake `lostCell`):
 * `answered` is what the call it waited on answered, as text; none when that is not known.
 */
export const lostWords = (at: Standing, answered: Option.Option<Answered>): string => {
  const unknown = Option.match(Option.fromUndefinedOr(at.call), { onNone: () => "", onSome: () => UNANSWERED })
  return `${stoppedWords(at)}${unsavedWords(at.unsaved)}${Option.match(answered, { onNone: () => unknown, onSome: (answer) => answeredWords(at, answer) })}`
}

/** `lines 4 to 9 did not run`; none at its last line. */
export const unrunWords = (at: Standing): Option.Option<string> => {
  if (at.lines <= at.line) return Option.none()
  if (at.lines === at.line + 1) return Option.some(`line ${at.lines} did not run`)
  return Option.some(`lines ${at.line + 1} to ${at.lines} did not run`)
}
