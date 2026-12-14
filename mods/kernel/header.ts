// A header for a kernel cell the model gave no description, from the calls it
// made (operations.ts `Operation`): the hour's longest cells are named by it
// (cell-time.ts) instead of "(no description)".
import { Array as Arr, Option, Predicate } from "effect"
import type { Operation } from "./operations.ts"

/** The most characters a derived header keeps. */
export const HEADER_CHARS = 120
/** The most tools a derived header names; the rest are counted. */
const HEADER_TOOLS = 3
/** The input fields that say what a call is about, in the order a header prefers them. */
const SUBJECTS = ["description", "command", "path", "filePath", "query", "url", "id"] as const

/** One call as a header reads it: its tool and its input's scalar fields. */
export type Called = Pick<Operation, "tool" | "input">

/** A call's words: its tool, then the first line of its subject when it has one. */
const wordsOf = (call: Called): string =>
  Arr.findFirst(SUBJECTS, (key) => Predicate.isString(call.input[key]) && String(call.input[key]).trim() !== "").pipe(
    Option.flatMap((key) => Arr.head(String(call.input[key]).trim().split("\n"))),
    Option.map((line) => `${call.tool} ${line.trim()}`),
    Option.getOrElse(() => call.tool),
  )

/** `text` cut to HEADER_CHARS, an ellipsis marking the cut. */
const cut = (text: string): string => {
  if (text.length <= HEADER_CHARS) return text
  return `${text.slice(0, HEADER_CHARS - 1).trimEnd()}…`
}

/**
 * The header of a cell that made `calls`: each tool once, in the order first called, with its first call's subject
 * (its description, command, path, query, url or id; first line), past HEADER_TOOLS counted ("+2 more"), cut at
 * HEADER_CHARS. None for a cell that called nothing.
 */
export const headerOf = (calls: ReadonlyArray<Called>): Option.Option<string> => {
  const first = Arr.dedupeWith(calls, (left, right) => left.tool === right.tool)
  const more = Arr.match(Arr.drop(first, HEADER_TOOLS), { onEmpty: () => [], onNonEmpty: (rest) => [`+${rest.length} more`] })
  return Arr.match(first, {
    onEmpty: () => Option.none(),
    onNonEmpty: (some) => Option.some(cut([...Arr.take(some, HEADER_TOOLS).map(wordsOf), ...more].join(" · "))),
  })
}
