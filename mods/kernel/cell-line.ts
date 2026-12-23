/**
 * Where a cell stands, in words: the top-level line it is at, the tool that line waits on, and the lines after it. The
 * answer of a cell that runs on, its row and its end name it (CELL-OUTLIVES-TURN.md (a), (d)).
 *
 * @module
 */
import { Option } from "effect"

/** The top-level line a cell stands at, its last one, and the tool it waits on (none: a timer, or its own work). */
export interface Standing {
  readonly line: number
  readonly lines: number
  readonly call?: string
}

/** `line 2 (tools.slow)`. */
export const lineWords = (at: Standing): string =>
  `line ${at.line}${Option.match(Option.fromUndefinedOr(at.call), { onNone: () => "", onSome: (call) => ` (tools.${call})` })}`

/** `stopped in line 3 (tools.slow), which may have run in part; lines 4 to 9 did not run`: a cell stopped where it stood. */
export const stoppedWords = (at: Standing): string =>
  `stopped in ${lineWords(at)}, which may have run in part${Option.match(unrunWords(at), { onNone: () => "", onSome: (unrun) => `; ${unrun}` })}`

/** What is said of a call with no answer; what became of a shell it ran is said beside it, by the letter (handle.ts `fateWords`). */
const UNANSWERED = "; what the call answered is not known"

/** The answer of a shell call whose shell is over: no notice of that shell follows, as one does of a shell left running. */
const SHELL_OVER = /^\{"id":"sh_[^"]*","state":"(?!running")/

/** `; the call answered: …`, and that nothing more comes when it is the end of a shell. */
const answeredWords = (at: Standing, answer: string): string => {
  if (at.call === "shell" && SHELL_OVER.test(answer)) return `; no further notice of that shell comes; the call answered: ${answer}`
  return `; the call answered: ${answer}`
}

/**
 * What a lost cell says of itself, in the words its row says when no one settled it (@dotfiles/opencode-wake `lostCell`):
 * `answered` is what the call it waited on answered, as text; none when that is not known.
 */
export const lostWords = (at: Standing, answered: Option.Option<string>): string => {
  const unknown = Option.match(Option.fromUndefinedOr(at.call), { onNone: () => "", onSome: () => UNANSWERED })
  return `${stoppedWords(at)}${Option.match(answered, { onNone: () => unknown, onSome: (answer) => answeredWords(at, answer) })}`
}

/** `lines 4 to 9 did not run`; none at its last line. */
export const unrunWords = (at: Standing): Option.Option<string> => {
  if (at.lines <= at.line) return Option.none()
  if (at.lines === at.line + 1) return Option.some(`line ${at.lines} did not run`)
  return Option.some(`lines ${at.line + 1} to ${at.lines} did not run`)
}
