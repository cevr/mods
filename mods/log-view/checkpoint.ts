// The checkpoint a compaction leaves, as a view over the session's log (mods/log-view/SPEC.md, section "Checkpoint
// from the log"): no model writes it and no store is read for what the log holds. The folds that exist say what is open
// (foldLogRecords: questions, queue, subagents; foldStores: unit rows); each line cites the turn of the newest record
// naming its row, so sessions_read opens where it came from. His turns and his answers since the checkpoint before are
// carried word for word; the sections no fold exists for stand as their stores answered, under a label saying so.
//
// A pure function of its input: no clock, no counter, no read. What did not read stands UNREAD in its own section,
// with why and the read to make, never as "none". The grammar is mods/log-view/checkpoint-grammar.ts.
import { Array as Arr, Boolean as Bool, Option, Order, Result, Schema } from "effect"
import { BOUNDS, CHAIN, droppedLine, NONE, OPENING, refOf, SECTIONS, storedHeading, UNREAD } from "./checkpoint-grammar.ts"
import { foldLogRecords } from "./lv2-fold.ts"
import * as RecordMod from "./record.ts"
import { foldStores } from "./stores-fold.ts"

/** A turn as the host holds it: its id, its type, and a user turn's words (a compaction's: its checkpoint). */
export interface SeenTurn {
  readonly id: string
  readonly type: string
  readonly text: string
}

/** One entry of the session's log and the id of the turn it came in. */
export interface TurnRecord {
  readonly turn: string
  readonly record: Schema.Json
}

/** A row of a section no fold exists for, as its store answered it. */
export interface StoredRow {
  readonly id: string
  readonly words: string
}

/** A section no fold exists for: its name, the read the agent makes itself, and its rows or why they did not read. */
export interface StoredSection {
  readonly name: string
  readonly how: string
  readonly rows: Result.Result<ReadonlyArray<StoredRow>, string>
}

/** Everything a checkpoint is made from; the turns and the records are read apart, so one can fail while the other stands. */
export interface LogCheckpointInput {
  readonly session: string
  /** The session's turns up to the cut, oldest first (those before the checkpoint before may be left out), or why not. */
  readonly turns: Result.Result<ReadonlyArray<SeenTurn>, string>
  /** The session's log up to the cut, whole, oldest first, each with its turn; or why it did not read. */
  readonly records: Result.Result<ReadonlyArray<TurnRecord>, string>
  /** The sections no fold exists for, in the order they are printed. */
  readonly stored: ReadonlyArray<StoredSection>
}

/** The read that opens what the checkpoint replaced. */
const CURSOR = OPENING[0]

/** How many words of a row stay when its words are cut to fit the bound. */
const HEAD_WORDS = 8

// ── Quoting: a line of his (or of a row's words) that reads as the text's own grammar ──

/** What a line of the text begins with when it is structure: a heading, a row, or a quoted line. */
const STRUCTURE = ["## ", "- ", "> "] as const
const QUOTE = "> "

/**
 * words as they stand in the text: every line after the first that would read as a heading, a row or a quoted line is
 * quoted, so the text still parses; nothing else changes. unquote gives the words back byte for byte.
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

// ── The log, decoded ──

const decodeRecord = Schema.decodeUnknownOption(RecordMod.LogRecord)

/** A record of the log: its place in it, its turn, and the record. */
interface Entry {
  readonly at: number
  readonly turn: string
  readonly record: RecordMod.LogRecord
}

const entriesOf = (records: ReadonlyArray<TurnRecord>): ReadonlyArray<Entry> =>
  records.flatMap((each, at) => Option.toArray(Option.map(decodeRecord(each.record), (record): Entry => ({ at, turn: each.turn, record }))))

/** A line of a folded section: its row, the turn it cites, its words, and where in the log the row was first named. */
interface Line {
  readonly row: string
  readonly turn: string
  readonly words: string
  readonly opened: number
}

/** The line of row when some entry names it: cited by the newest, ordered by the oldest. */
const lineOf = (row: string, naming: ReadonlyArray<Entry>, words: string): ReadonlyArray<Line> =>
  Option.match(Option.all({ first: Arr.head(naming), last: Arr.last(naming) }), {
    onNone: () => [],
    onSome: ({ first, last }) => [{ row, turn: last.turn, words, opened: first.at }],
  })

const byOpening = Order.mapInput(Order.Number, (line: Line) => line.opened)

/** What a record may name a unit by: the unit rows it carries, and the run and unit (or units) it is about. */
const UnitNames = Schema.Struct({
  run: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.String),
  units: Schema.optionalKey(Schema.Array(Schema.String)),
  rows: Schema.optionalKey(Schema.Array(Schema.Struct({ run: Schema.String, id: Schema.String }))),
})
const decodeUnitNames = Schema.decodeUnknownOption(UnitNames)

/** Whether record names the unit id of run: among its rows, or as the unit (or one of the units) it is about. */
const unitNamed = (record: RecordMod.LogRecord, run: string, id: string): boolean =>
  Option.exists(decodeUnitNames(record), (named) => {
    const rows = Option.getOrElse(Option.fromUndefinedOr(named.rows), (): ReadonlyArray<{ readonly run: string; readonly id: string }> => [])
    if (rows.some((row) => row.run === run && row.id === id)) return true
    return named.run === run && (named.unit === id || Option.getOrElse(Option.fromUndefinedOr(named.units), (): ReadonlyArray<string> => []).includes(id))
  })

/** When a question was put to him, as its newest ask records it: a time of the row's own, never the time now. */
const askedOf = (asks: ReadonlyArray<Entry>, id: string): string => Option.getOrElse(Option.flatMap(Arr.last(asks), (entry) => askedIn(entry.record, id)), () => "")

const askedIn = (record: RecordMod.LogRecord, id: string): Option.Option<string> => {
  if (record.t !== "question.ask") return Option.none()
  return Option.map(Arr.findFirst(record.asked, (asked) => asked.id === id), (asked) => "asked " + asked.askedAt + "; ")
}

/** What a queue item waits on: the question it asks of him, when it names one. */
const waiting = (ask: Option.Option<string>): string => Option.getOrElse(Option.map(Option.filter(ask, (each) => each.length > 0), (each) => " (waits on his answer to " + each + ")"), () => "")

/** What a subagent's start says it was started for. */
const describedIn = (record: RecordMod.LogRecord): Option.Option<string> => {
  if (record.t !== "subagent.start") return Option.none()
  return Option.fromUndefinedOr(record.description)
}

/** The state sections: what the whole log holds open, each a line per row. */
interface Open {
  readonly questions: ReadonlyArray<Line>
  readonly queue: ReadonlyArray<Line>
  readonly units: ReadonlyArray<Line>
  readonly running: ReadonlyArray<Line>
}

const openSections = (session: string, entries: ReadonlyArray<Entry>, raw: ReadonlyArray<Schema.Json>): Open => {
  const projection = foldLogRecords(raw)
  const stores = foldStores(raw)
  const asks = (id: string) => entries.filter((entry) => entry.record.t === "question.ask" && entry.record.asked.some((asked) => asked.id === id))
  const sets = (id: string) => entries.filter((entry) => entry.record.t === "queue.set" && entry.record.items.some((item) => item.id === id))
  const starts = (child: string) => entries.filter((entry) => entry.record.t === "subagent.start" && entry.record.childID === child)
  const questions = Option.getOrElse(Option.map(Option.fromUndefinedOr(projection.questions[session]), (sheet) => sheet.open), () => [])
  const queue = Option.getOrElse(Option.map(Option.fromUndefinedOr(projection.queues[session]), (snapshot) => snapshot.items), () => [])
  const units = Object.values(stores.units).flat().filter((unit) => unit.status === "open" || unit.status === "accepted")
  const running = Object.values(projection.subagents).filter((child) => child.status === "running")
  return {
    questions: questions.flatMap((row) => lineOf("question:" + row.id, asks(row.id), row.question + " (" + askedOf(asks(row.id), row.id) + "assumed meanwhile: " + row.assume + ")")),
    queue: queue.filter((item) => item.state !== "done").flatMap((item) => lineOf("queue:" + item.id, sets(item.id), "[" + item.state + "] " + item.text + waiting(Option.fromUndefinedOr(item.ask)))),
    units: units.flatMap((unit) => lineOf("unit:" + unit.run + "/" + unit.id, entries.filter((entry) => unitNamed(entry.record, unit.run, unit.id)), unit.status + " " + unit.phase + " r" + unit.round)),
    running: running.flatMap((child) => {
      const started = starts(child.childID)
      const description = Option.getOrElse(Option.flatMap(Arr.last(started), (entry) => describedIn(entry.record)), () => "")
      const named = [Option.getOrElse(Option.fromUndefinedOr(child.agent), () => "subagent"), description].filter((part) => part.length > 0).join(": ")
      return lineOf("subagent:" + child.childID, started, named + " (no letter of its end in the log yet; check it: " + LISTS.running + ")")
    }),
  }
}

/** A subagent's hand-back as its line, cited by the turn its end came in. */
const handedIn = (entry: Entry): ReadonlyArray<Line> => {
  if (entry.record.t !== "subagent.end") return []
  return [{ row: "subagent:" + entry.record.childID, turn: entry.turn, words: entry.record.agent + " " + entry.record.state, opened: entry.at }]
}

/** A job's end as its line, cited by the turn its end came in. */
const jobIn = (entry: Entry): ReadonlyArray<Line> => {
  if (entry.record.t !== "job.end") return []
  return [{ row: "job:" + entry.record.jobID, turn: entry.turn, words: entry.record.command + " exit " + entry.record.exit + " (" + entry.record.status + ")", opened: entry.at }]
}

// ── His words since the checkpoint before ──

/** One of his words since the checkpoint before: a turn of his, or his answer to a question or a queue item. */
interface Said {
  /** The turn it came in, which its reference opens. */
  readonly turn: string
  /** Its place in his words, oldest first: the turn's place among those since the checkpoint before. */
  readonly order: number
  /** What stands before his words on its line. */
  readonly lead: string
  readonly text: string
}

const answersIn = (entry: Entry, order: number): ReadonlyArray<Said> => {
  const said = (to: string, text: string): Said => ({ turn: entry.turn, order, lead: "his answer to " + to + ": ", text })
  if (entry.record.t === "question.answer") return Object.entries(entry.record.answers).map(([id, text]) => said("question:" + id, text))
  if (entry.record.t === "queue.answer") return [said("queue:" + entry.record.id, entry.record.answer)]
  return []
}

/** A turn of his, as his words. */
const ownIn = (turn: SeenTurn, order: number): ReadonlyArray<Said> => {
  if (turn.type !== "user") return []
  return [{ turn: turn.id, order, lead: "", text: turn.text }]
}

/** The newest of items whose words fit bound together, and the older ones that do not. */
const fitting = <A>(items: ReadonlyArray<A>, size: (item: A) => number, bound: number) => {
  const state = { used: 0, kept: 0 }
  for (const item of [...items].reverse()) {
    if (state.used + size(item) > bound) break
    state.used += size(item)
    state.kept += 1
  }
  return { kept: items.slice(items.length - state.kept), dropped: items.slice(0, items.length - state.kept) }
}

/** items when test holds, else none. */
const when = <A>(test: boolean, items: ReadonlyArray<A>): ReadonlyArray<A> => Bool.match(test, { onTrue: () => items, onFalse: (): ReadonlyArray<A> => [] })

/** lines, or the one line of a section with nothing in it. */
const orNone = (lines: ReadonlyArray<string>): ReadonlyArray<string> => Arr.match(lines, { onEmpty: () => [NONE], onNonEmpty: (some) => some })

/**
 * His words, oldest first: the newest that fit the bound whole, the older counted in one line citing the newest of them;
 * the newest alone past the bound carried to it, with how many characters are cut and where to read it whole.
 */
const saidLines = (session: string, said: ReadonlyArray<Said>): ReadonlyArray<string> => {
  const ordered = Arr.sort(said, Order.mapInput(Order.Number, (each: Said) => each.order))
  const { kept, dropped } = fitting(ordered, (each) => each.text.length, BOUNDS.turns)
  const cite = (each: Said) => "- [" + refOf(session, each.turn) + "] " + each.lead
  const lone = Option.filter(Arr.last(dropped), () => kept.length === 0)
  const counted = Option.match(lone, { onNone: () => dropped, onSome: () => dropped.slice(0, -1) })
  return [
    ...Option.toArray(
      Option.map(Arr.last(counted), (newest) => droppedLine(counted.length) + "; the newest of them is [" + refOf(session, newest.turn) + "]: read them with sessions_read, that messageID and the turns before it"),
    ),
    ...Option.match(lone, {
      onNone: () => [],
      onSome: (each) => [
        cite(each) + quote(each.text.slice(0, BOUNDS.turns)),
        "- " + (each.text.length - BOUNDS.turns) + " more characters of the line above are not carried here; read it whole with sessions_read at [" + refOf(session, each.turn) + "]",
      ],
    }),
    ...kept.map((each) => cite(each) + quote(each.text)),
  ]
}

// ── The text ──

/** The one line a section stands as when what it is made from did not read. */
const unreadLine = (what: string, why: string) =>
  UNREAD + ": " + what + " did not read (" + why + "), so this section does not say what is there; read it before acting: " + CURSOR

const NEVER = [
  SECTIONS.never,
  "No line above says what holds now for these; read each fresh before using it:",
  "- the time: date -u",
  "- kernel bindings and tools: what the next kernel call lists",
  "- a head: git rev-parse",
  '- jobs still running (the log records a job only when it ends): job({ action: "list" })',
]

/** A folded section: its heading, how to list the rows the bound leaves out, and its lines or the line saying why it did not read. */
interface Folded {
  readonly heading: string
  /** What its rows are: open (the state sections) or ended (since the checkpoint before). */
  readonly rows: "open" | "ended"
  readonly how: string
  readonly read: Result.Result<ReadonlyArray<Line>, string>
}

const headOf = (words: string): string => {
  const parts = words.split(/\s+/).filter((part) => part.length > 0)
  return Bool.match(parts.length <= HEAD_WORDS, { onTrue: () => words, onFalse: () => parts.slice(0, HEAD_WORDS).join(" ") + " …" })
}

/** The lines of the folded sections, the rows cut to a head or left out as the bound asks. */
const foldedLines = (session: string, sections: ReadonlyArray<Folded>, cut: ReadonlySet<Line>, gone: ReadonlySet<Line>): ReadonlyArray<string> =>
  sections.flatMap((section) => [
    section.heading,
    ...Result.match(section.read, {
      onFailure: (why) => [why],
      onSuccess: (lines) => {
        const shown = Arr.sort(lines, byOpening).filter((line) => !gone.has(line))
        const left = lines.length - shown.length
        const words = (line: Line) => Bool.match(cut.has(line), { onTrue: () => headOf(line.words), onFalse: () => line.words })
        const counted = when(left > 0, ["+ " + left + " more " + section.rows + ", the oldest-opened, are not carried here; list them: " + section.how])
        return orNone([...counted, ...shown.map((line) => "- " + line.row + " [" + refOf(session, line.turn) + "] " + quote(words(line)))])
      },
    }),
  ])

/**
 * The folded sections' lines within what the bound leaves them: past it, the rows' words are cut to a head, the
 * oldest-opened first; past it still, the oldest-opened rows of a section go, counted in one line that reads as no row.
 */
const boundedFolded = (session: string, sections: ReadonlyArray<Folded>, room: number): ReadonlyArray<string> => {
  const all = Arr.sort(
    sections.flatMap((section) => Result.getOrElse(section.read, (): ReadonlyArray<Line> => [])),
    byOpening,
  )
  const cut = new Set<Line>()
  const gone = new Set<Line>()
  const size = () => foldedLines(session, sections, cut, gone).join("\n").length
  const state = { length: size() }
  for (const line of all) {
    if (state.length <= room) break
    cut.add(line)
    state.length -= line.words.length - headOf(line.words).length
  }
  for (const line of all) {
    if (size() <= room) break
    gone.add(line)
  }
  return foldedLines(session, sections, cut, gone)
}

/** A section no fold exists for, under its label, within its bound: the rows that fit, the rest counted with the read to make. */
const storedLines = (section: StoredSection): ReadonlyArray<string> => {
  const heading = storedHeading(section.name)
  const lines = Result.match(section.rows, {
    onFailure: (why) => [UNREAD + ": " + section.name + " did not read (" + why + "), so this section does not say what is there; read it before acting: " + section.how],
    onSuccess: (rows) => {
      const all = rows.map((row) => "- " + row.id + " " + quote(row.words))
      const upTo = (count: number) => [...all.slice(0, count), ...when(count < all.length, ["- " + (all.length - count) + " more are not carried here; read them: " + section.how])]
      const count = Option.getOrElse(
        Arr.findFirst(Arr.makeBy(all.length + 1, (at) => all.length - at), (count) => [heading, ...upTo(count)].join("\n").length <= BOUNDS.stored),
        () => 0,
      )
      return orNone(upTo(count))
    },
  })
  return [heading, ...lines]
}

const fromTurns = (turns: ReadonlyArray<SeenTurn>) => {
  const cut = turns.findLastIndex((turn) => turn.type === "compaction")
  return { previous: Option.map(Arr.get(turns, cut), (turn) => turn.id), since: turns.slice(cut + 1) }
}

/** How to list the rows of each folded section the bound leaves out. */
const LISTS = {
  questions: 'the questions tray (ask_user_async with action "list")',
  queue: "the queue",
  units: "orchestrate status",
  running: "tools.subagents",
  handed: CURSOR,
  jobs: 'job({ action: "list" })',
} as const

/** The folded sections: what the log holds open, and what ended since the checkpoint before. */
const foldedOf = (session: string, entries: Result.Result<ReadonlyArray<Entry>, string>, since: Result.Result<ReadonlyArray<Entry>, string>, raw: ReadonlyArray<Schema.Json>): ReadonlyArray<Folded> => {
  const open = Result.map(entries, (all) => openSections(session, all, raw))
  const section = (heading: string, how: string, read: Result.Result<ReadonlyArray<Line>, string>): Folded => ({ heading, rows: "open", how, read })
  const ended = (heading: string, how: string, read: Result.Result<ReadonlyArray<Line>, string>): Folded => ({ heading, rows: "ended", how, read })
  return [
    section(SECTIONS.questions, LISTS.questions, Result.map(open, (each) => each.questions)),
    section(SECTIONS.queue, LISTS.queue, Result.map(open, (each) => each.queue)),
    section(SECTIONS.units, LISTS.units, Result.map(open, (each) => each.units)),
    section(SECTIONS.running, LISTS.running, Result.map(open, (each) => each.running)),
    ended(SECTIONS.handed, LISTS.handed, Result.map(since, (each) => each.flatMap(handedIn))),
    ended(SECTIONS.jobs, LISTS.jobs, Result.map(since, (each) => each.flatMap(jobIn))),
  ]
}

/** His words since the checkpoint before: his turns, and his answers as the log records them. */
const hisLines = (session: string, turns: Result.Result<ReturnType<typeof fromTurns>, string>, since: Result.Result<ReadonlyArray<Entry>, string>, recordsWhy: Option.Option<string>) =>
  Result.match(turns, {
    onFailure: (why) => [unreadLine("his turns", why)],
    onSuccess: (read) => {
      const place = (turn: string) => read.since.findIndex((each) => each.id === turn)
      const own = read.since.flatMap((turn, order) => ownIn(turn, order))
      const answers = Result.match(since, { onFailure: (): ReadonlyArray<Said> => [], onSuccess: (entries) => entries.flatMap((entry) => answersIn(entry, place(entry.turn))) })
      const unread = Option.toArray(Option.map(recordsWhy, (why) => unreadLine("his answers (the session's log)", why)))
      return orNone([...saidLines(session, [...own, ...answers]), ...unread])
    },
  })

/** The checkpoint text of a session's log at the cut. */
export const checkpointOfLog = (input: LogCheckpointInput): string => {
  const { session } = input
  const turns = Result.map(input.turns, fromTurns)
  const recordsWhy = Result.match(input.records, { onFailure: Option.some, onSuccess: () => Option.none<string>() })
  const entries = Result.mapError(Result.map(input.records, entriesOf), (why) => unreadLine("the session's log", why))
  const since = Result.flatMap(entries, (all) =>
    Result.map(
      Result.mapError(turns, (why) => unreadLine("his turns, so where the checkpoint before stands,", why)),
      (read) => all.filter((entry) => read.since.some((turn) => turn.id === entry.turn)),
    ),
  )
  const raw = Result.getOrElse(Result.map(input.records, (records) => records.map((each) => each.record)), (): ReadonlyArray<Schema.Json> => [])
  const first =
    "Checkpoint of " + session + ": a view over this session's log, not a retelling; it does not hold the turns it replaced: " + CURSOR + " reads them, and each bracketed reference opens the turn its line came from."
  const chain =
    CHAIN +
    Result.match(turns, {
      onFailure: (why) => "unknown (his turns did not read: " + why + ")",
      onSuccess: (read) => Option.match(read.previous, { onNone: () => "none", onSome: (turn) => "[" + refOf(session, turn) + "]" }),
    })
  const tail = [SECTIONS.turns, ...hisLines(session, turns, since, recordsWhy), ...NEVER]
  const room = BOUNDS.log - [first, chain, ...tail].join("\n").length - 2
  return [first, chain, ...boundedFolded(session, foldedOf(session, entries, since, raw), room), ...input.stored.flatMap(storedLines), ...tail].join("\n") + "\n"
}
