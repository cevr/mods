// What a session holds after a compaction, derived from the record and never retold by a model.
//
// The checkpoint is a pure projection of three inputs: the rows a run recorded (directives, standing rules, asks,
// work), each citing the turn that made it; the owner's own turns that no row cites, verbatim; and the cursor that
// names the range the compaction replaced. It takes no previous checkpoint, so nothing is copied forward, and no clock
// or counter, so the same rows give the same bytes. Facts only a fresh read can give (the time, kernel bindings, heads,
// what runs) have no field in the input, so they cannot be in the text; the text ends by naming how to read each.
import { Option } from "effect"

/** A recorded thing, as the stores hold it: what kind it is, whether it is still open, his words and the turns it cites. */
export interface Row {
  readonly id: string
  readonly kind: "directive" | "rule" | "ask" | "work"
  readonly state: "open" | "done" | "withdrawn" | "superseded"
  /** The owner's words (a directive, a rule, an ask) or the row's own line (work), as recorded. */
  readonly words: string
  /** References that open the turn or event that made the row, such as `host:ses_…/msg_…`. */
  readonly refs: ReadonlyArray<string>
  /** Ids of the rows (an ask, most often) this one waits on. */
  readonly waitsOn: ReadonlyArray<string>
  /** When an ask was put to the owner, as recorded on the row; a row field, never the time now. */
  readonly askedAt: Option.Option<string>
  /** Ids of the rows this one supersedes. */
  readonly replaces: ReadonlyArray<string>
}

/** One turn of the owner's, as the session store holds it. */
export interface Turn {
  readonly ref: string
  readonly text: string
}

/** The range of the session the compaction replaced, and the ledger position the rows were read at. */
export interface Cursor {
  readonly session: string
  readonly first: string
  readonly last: string
  readonly count: number
  readonly ledgerSeq: number
}

export interface CheckpointInput {
  /** The rows, or none when they could not be read in time. */
  readonly rows: Option.Option<ReadonlyArray<Row>>
  readonly turns: ReadonlyArray<Turn>
  readonly cursor: Cursor
}

export const HEADINGS = {
  owed: "## Owed: asks open to the owner",
  directives: "## Open directives",
  rules: "## Standing rules and rulings",
  ended: "## Ended (not open: never act on these)",
  work: "## Work",
  turns: "## His turns no row cites",
  never: "## Never carried",
} as const

/** The line that stands for the rows when they were not read. */
export const UNREAD =
  "UNREAD: the rows (commitments, questions, queue, units, hand-backs) were not read in time, so nothing above says what is open; read them before acting: the commitment record, the questions tray, the queue and the ledger's leftover."

/** The last section: what is never carried, how to read each, and that nothing above says what holds now. */
export const NEVER_CARRIED = [
  HEADINGS.never,
  "No line above and no kept turn says what holds now for these; read each fresh before using it:",
  "- the time: date -u",
  "- kernel bindings and tools: what the next kernel call lists",
  "- a head: git rev-parse",
  "- what runs: list them",
].join("\n")

/** The smallest budget honoured; a smaller one is raised to it. Ids and references are never cut, at any budget. */
export const MIN_BUDGET = 1_000

const HEAD_WORDS = 8
const NONE = "- none"

const refsOf = (refs: ReadonlyArray<string>) => refs.map((each) => "[" + each + "]").join(" ")

const headOf = (text: string) => {
  const parts = text.split(/\s+/).filter((each) => each.length > 0)
  if (parts.length <= HEAD_WORDS) return text
  return parts.slice(0, HEAD_WORDS).join(" ") + " …"
}

const compare = (a: string, b: string) => {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/** Oldest first: by the first turn a row cites, then by id; independent of the order the rows arrive in. */
const byAge = (left: Row, right: Row) => compare(left.refs[0] ?? "", right.refs[0] ?? "") || compare(left.id, right.id)

/** A line of the text: the part never cut (id, references, notes) and the words, cut to their head when over budget. */
interface Line {
  readonly fixed: string
  readonly words: string
  readonly head: string
}

/** A heading and its lines. */
type Section = readonly [string, ReadonlyArray<Line>]

const lineOf = (fixed: string, words: string): Line => ({ fixed, words, head: headOf(words) })

const listed = (items: ReadonlyArray<string>) => {
  if (items.length === 0) return [NONE]
  return items
}

const when = (test: boolean, items: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (test) return items
  return []
}

/**
 * The checkpoint text for a compaction: cursor line; owed; open directives; standing rules and rulings; ended; work;
 * his uncited turns, verbatim; never carried. Over the budget, words are cut to a head, oldest row first, then his
 * oldest turns; a row's id and references are never cut.
 */
export const checkpointOf = (input: CheckpointInput, budget: number): string => {
  const { cursor } = input
  const rows = Option.match(input.rows, { onNone: (): ReadonlyArray<Row> => [], onSome: (each) => [...each].sort(byAge) })
  const open = rows.filter((row) => row.state === "open")
  const ended = rows.filter((row) => row.state !== "open")
  const cited = new Set(rows.flatMap((row) => row.refs))
  const turns = input.turns.filter((turn) => !cited.has(turn.ref))

  const waiters = new Map<string, ReadonlyArray<string>>()
  for (const row of open) for (const on of row.waitsOn) waiters.set(on, [...(waiters.get(on) ?? []), row.id])

  const askNote = (row: Row) => {
    const by = waiters.get(row.id) ?? []
    if (by.length === 0) return "nothing waits on it"
    return "waited on by " + by.join(", ")
  }
  const rowLine = (row: Row): Line => {
    const notes = [
      ...Option.match(row.askedAt, { onNone: () => [], onSome: (at) => ["asked " + at] }),
      ...when(row.kind === "ask", [askNote(row)]),
      ...when(row.waitsOn.length > 0, ["waits on " + row.waitsOn.join(", ")]),
      ...when(row.replaces.length > 0, ["replaces " + row.replaces.join(", ")]),
    ]
    const noted = when(notes.length > 0, [" (" + notes.join("; ") + ")"]).join("")
    return lineOf("- " + row.id + " " + refsOf(row.refs) + noted + ": ", row.words)
  }
  const section = (kind: Row["kind"]) => open.filter((row) => row.kind === kind).map(rowLine)

  const cursorLine =
    "Checkpoint of " + cursor.session + ": messages " + cursor.first + " to " + cursor.last + " (" + cursor.count + ") replaced, rows read at ledger seq " + cursor.ledgerSeq +
    ". Built from the record, not retold: each [reference] opens its turn, and sessions_read() with no arguments reads the turns before this checkpoint."

  const sections = Option.match(input.rows, {
    onNone: (): ReadonlyArray<Section> => [],
    onSome: (): ReadonlyArray<Section> => [
      [HEADINGS.owed, section("ask")],
      [HEADINGS.directives, section("directive")],
      [HEADINGS.rules, section("rule")],
      [HEADINGS.ended, ended.map((row) => lineOf("- " + row.id + " " + row.kind + " " + row.state + " " + refsOf(row.refs), ""))],
      [HEADINGS.work, section("work")],
    ],
  })
  const turnLines = turns.map((turn) => lineOf("- [" + turn.ref + "] ", turn.text))
  // Cut order: open rows oldest first (each section is sorted), then his oldest turns.
  const cuttable = [...sections.flatMap(([, lines]) => lines), ...turnLines].filter((line) => line.head.length < line.words.length)
  const cut = new Set<Line>()
  const text = (line: Line) => {
    if (cut.has(line)) return line.fixed + line.head
    return line.fixed + line.words
  }

  const render = () =>
    [
      cursorLine,
      ...Option.match(input.rows, { onNone: () => [UNREAD], onSome: () => [] }),
      ...sections.flatMap(([heading, lines]) => [heading, ...listed(lines.map(text))]),
      HEADINGS.turns,
      ...listed(turnLines.map(text)),
      NEVER_CARRIED,
    ].join("\n") + "\n"

  const limit = Math.max(budget, MIN_BUDGET)
  let length = render().length
  for (const line of cuttable) {
    if (length <= limit) break
    cut.add(line)
    length -= line.words.length - line.head.length
  }
  return render()
}
