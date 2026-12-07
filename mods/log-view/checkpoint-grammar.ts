// Checkpoint from the log (mods/log-view/SPEC.md, section "Checkpoint from the log"): the text's grammar, as the laws
// and the kept scenario read it. Nothing here is product: the headings, the label of a section read from a store, the
// opening lines, the bounds, and how a line is read back (its row, the turns it cites). It imports nothing of the
// repository, so a scenario reads the same grammar the laws do.
import { Array as Arr, Boolean as Bool, Option, Order } from "effect"

/** The headings of the sections a fold exists for, in the order printed, then his turns and what is never carried. */
export const SECTIONS = {
  questions: "## Owed: questions open to the owner",
  queue: "## Queue: items not done",
  units: "## Units: open, or accepted and waiting on their land",
  running: "## Subagents running",
  handed: "## Subagents handed back since the checkpoint before",
  jobs: "## Jobs ended since the checkpoint before",
  turns: "## His turns since the checkpoint before, verbatim",
  never: "## Never carried",
} as const

/** The sections folded from the log, in order. */
export const LOG_SECTIONS: ReadonlyArray<string> = [SECTIONS.questions, SECTIONS.queue, SECTIONS.units, SECTIONS.running, SECTIONS.handed, SECTIONS.jobs]

/** What the heading of a section read from its store ends with: "## <name> (read from its store, not the log)". */
export const STORE_LABEL = "(read from its store, not the log)"
export const storedHeading = (name: string): string => "## " + name + " " + STORE_LABEL

/** What the first line says: how to read the turns the checkpoint replaced, and that it is not all of them. */
export const OPENING = ["sessions_read() with no arguments", "does not hold"] as const
/** What the second line begins with: the checkpoint before this one, by its turn's reference, or "none". */
export const CHAIN = "Checkpoint before this one: "
/** A section with nothing in it. */
export const NONE = "- none"
/** What a line begins with when its section did not read. */
export const UNREAD = "- UNREAD"

/** The bounds, in characters: the text without its stored sections; his turns in it; one stored section. */
export const BOUNDS = { log: 12_000, turns: 6_000, stored: 2_000 } as const

/** The line that stands for his turns past the bound: how many, oldest first, are not carried; it cites the newest of them. */
export const droppedLine = (count: number): string => "- " + count + " older of his turns since the checkpoint before are not carried here"

/**
 * His answer as its line in his-turns carries it after the citation: "his answer to <row>: <his words>", the row
 * question:<id> (question.answer) or queue:<id> (queue.answer). His answers since the checkpoint before stand among his
 * turns, oldest first, in one sequence, sized by these words against BOUNDS.turns.
 */
export const answerWords = (row: string, words: string): string => "his answer to " + row + ": " + words

/** What a line of the text begins with when it is structure: a heading, a row, a quoted line or a count line. */
const STRUCTURE = ["## ", "- ", "> ", "+ "] as const
const QUOTE = "> "

/**
 * Words as they stand in the text: every line after the first that would read as the text's own structure is
 * quoted ("> " before it), so the text still parses; nothing else changes. unquote gives the words back byte for byte.
 */
export const quote = (words: string): string =>
  words
    .split("\n")
    .map((line, at) => Bool.match(at > 0 && STRUCTURE.some((start) => line.startsWith(start)), { onTrue: () => QUOTE + line, onFalse: () => line }))
    .join("\n")

/** The words quote was given. */
export const unquote = (text: string): string =>
  text
    .split("\n")
    .map((line, at) => Bool.match(at > 0 && line.startsWith(QUOTE), { onTrue: () => line.slice(QUOTE.length), onFalse: () => line }))
    .join("\n")

/** A turn's reference: what sessions_read opens (a host's name may stand before it, with a colon). */
export const refOf = (session: string, turn: string): string => session + "/" + turn

/** The lines under heading, up to the next heading; none when the text has no such heading. */
export const linesUnder = (text: string, heading: string): ReadonlyArray<string> => {
  const lines = text.split("\n")
  const at = lines.indexOf(heading)
  if (at < 0) return []
  const rest = lines.slice(at + 1)
  const end = rest.findIndex((line) => line.startsWith("## "))
  return rest.slice(0, Option.getOrElse(Option.liftPredicate(end, (found) => found >= 0), () => rest.length)).filter((line) => line.length > 0)
}

/** The headings of the text, in order. */
export const headingsOf = (text: string): ReadonlyArray<string> => text.split("\n").filter((line) => line.startsWith("## "))

/** The turn ids a line cites: every [<session>/<turn>] in it (a host's name before the session allowed). */
export const citedIn = (line: string, session: string): ReadonlyArray<string> =>
  [...line.matchAll(/\[([^\]\s]+)\]/g)].flatMap((match) => {
    const inside = String(match[1])
    const cut = inside.lastIndexOf("/")
    if (cut < 0 || !inside.slice(0, cut).endsWith(session)) return []
    return [inside.slice(cut + 1)]
  })

/** The row a line of a folded section is about: "- <row> [reference] ...". */
export const rowOf = (line: string): string => Option.getOrElse(Arr.get(line.split(" "), 1), () => "")

/** The text without its stored sections: what the log alone decides. */
export const logPart = (text: string): string => {
  const kept: Array<string> = []
  const state = { stored: false }
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) state.stored = line.endsWith(STORE_LABEL)
    if (!state.stored) kept.push(line)
  }
  return kept.join("\n")
}

/** The block of one stored section: its heading and its lines. */
export const storedBlock = (text: string, name: string): string => [storedHeading(name), ...linesUnder(text, storedHeading(name))].join("\n")

/** A line of a folded section, read: the row it is about and the turns it cites. */
export interface Said {
  readonly row: string
  readonly cites: ReadonlyArray<string>
}

/** What a section of the text says, as the oracle's rows: each line's row and the turns it cites, by row. */
export const saidUnder = (text: string, heading: string, session: string): ReadonlyArray<Said> =>
  Arr.sort(
    linesUnder(text, heading).flatMap((line) => {
      if (!line.startsWith("- ") || line === NONE) return []
      return [{ row: rowOf(line), cites: citedIn(line, session) }]
    }),
    Order.mapInput(Order.String, (said: Said) => said.row),
  )

/** The line of row under heading; "" when the section has none. */
export const lineOf = (text: string, heading: string, row: string): string => Option.getOrElse(Arr.findFirst(linesUnder(text, heading), (line) => line.startsWith("- " + row + " ")), () => "")
