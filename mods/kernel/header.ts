// A header for a kernel cell the model gave no description, from the calls it
// made (operations.ts `Operation`): the hour's longest cells are named by it
// (cell-time.ts) instead of "(no description)".
import { Array as Arr, Option, Predicate, Result } from "effect"
import type { Operation } from "./operations.ts"

/** The kernel call's metadata key a cell with no description carries its title under (`titleOf`), for the transcript. */
export const TITLE_KEY = "title"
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

/** A call a cell's code spells out: `tools.<name>(`, `tools.<name>.<method>(` or `tools["<name>"](`. */
const SPELLED = /\btools(?:\.([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*|\[\s*["'`]([^"'`]+)["'`]\s*\])\s*\(/g

/** The calls a cell's code spells out, in order, each with no input: what a header names before the cell records its calls. */
export const spelledIn = (code: string): ReadonlyArray<Called> =>
  Arr.filterMap(Arr.fromIterable(code.matchAll(SPELLED)), (match) =>
    Option.map(Option.orElse(Arr.get(match, 1).pipe(Option.filter(Predicate.isString)), () => Arr.get(match, 2).pipe(Option.filter(Predicate.isString))), (tool) => ({ tool, input: {} })).pipe(Result.fromOption(() => match.index)),
  )

/** A description as a title: one line, none when blank. */
const lineOf = (description: Option.Option<string>): Option.Option<string> =>
  Option.filter(Option.map(description, (text) => text.replace(/\s+/g, " ").trim()), (line) => line !== "")

/**
 * A cell's title: the model's description when it gave one (one line); else what the cell ran (`headerOf` its recorded
 * calls); else the calls its code spells out (`spelledIn`). None only for a cell with no description that calls no tool.
 */
export const titleOf = (description: Option.Option<string>, calls: ReadonlyArray<Called>, code: string): Option.Option<string> =>
  lineOf(description).pipe(
    Option.orElse(() => headerOf(calls)),
    Option.orElse(() => headerOf(spelledIn(code))),
  )

/**
 * A kernel call's metadata as the transcript reads it: a cell with no description (absent or blank) carries its title
 * (`titleOf` its recorded calls and code) under TITLE_KEY; a described cell's metadata is as it was.
 */
export const titledMetadata = <M extends { readonly operations?: ReadonlyArray<Called> }>(metadata: M, description: Option.Option<string>, code: string): M | (M & { readonly title: string }) =>
  Option.match(Option.filter(titleOf(Option.none(), Option.getOrElse(Option.fromUndefinedOr(metadata.operations), () => []), code), () => Option.isNone(lineOf(description))), {
    onNone: () => metadata,
    onSome: (title) => ({ ...metadata, [TITLE_KEY]: title }),
  })
