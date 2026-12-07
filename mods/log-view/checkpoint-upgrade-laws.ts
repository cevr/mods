// Checkpoint from the log over a log the installed pair began (a60a3276) and this one goes on writing: the model the
// upgrade laws read (checkpoint-upgrade.test.ts). Nothing here is product.
//
// The old writers, as a60a3276's cmd/queue/server.ts and cmd/questions/server.ts wrote them: one claim per kernel cell
// and tool, so a cell's FIRST write of a tool leaves its record and every later write of that tool in the cell none;
// a queue.set's id is its call id; a question.ask's id is "<call>:ask" and a withdraw's "<call>:withdraw"; no record
// carries the sheet. The owner's answers come by letter, one record each, the same then and now.
// The new writers (this repository's): one record per write, the id carrying the revision after it ("<call>:r<rev>",
// "<call>:r<rev>:ask"), every question record with the whole sheet as stored.
// The store is modelled beside: what QueueStore and QuestionStore hold after each write, so a law compares the
// checkpoint with the store at the cut.
import { Array as Arr, Data, DateTime, Match, Option, type Schema } from "effect"
import type { StoredRow } from "./checkpoint.ts"
import { type LogTurn, makeLog, seededNext } from "./checkpoint-laws.ts"

const EPOCH = Date.parse("2026-11-04T15:00:00.000Z")
const isoAt = (tick: number): string => DateTime.formatIso(DateTime.makeUnsafe(EPOCH + tick * 1000))

/** A queue item as the store holds it. */
export interface QueueItem {
  readonly id: string
  readonly title: string
  readonly state: string
}

/** A question as the sheet holds it: open until answered. */
export interface SheetRow {
  readonly id: string
  readonly question: string
  readonly assume: string
  readonly askedAt: number
  readonly answered: Option.Option<{ readonly answer: string; readonly delivery: string }>
}

/** One write a cell makes: an item set to a state, a question asked, one withdrawn, or (by letter) one answered. */
export type Write = Data.TaggedEnum<{
  item: { readonly id: string; readonly state: string }
  ask: {}
  withdraw: { readonly id: string }
  answer: { readonly id: string }
}>
export const Write = Data.taggedEnum<Write>()

/** Which pair wrote a cell. */
export type Writer = "old" | "new"

/** The stores at the cut, and the session's log that led there. */
export interface History {
  readonly session: string
  readonly turns: ReadonlyArray<LogTurn>
  readonly queue: { readonly revision: number; readonly items: ReadonlyArray<QueueItem> }
  readonly sheet: { readonly next: number; readonly rev: number; readonly rows: ReadonlyArray<SheetRow> }
  /** Whether a new writer wrote each store after the last old record of it. */
  readonly healed: { readonly queue: boolean; readonly questions: boolean }
  /** Whether an old writer left a record of each store. */
  readonly old: { readonly queue: boolean; readonly questions: boolean }
}

const rowJson = (session: string, row: SheetRow): Schema.Json => ({
  id: row.id,
  sessionID: session,
  question: row.question,
  assume: row.assume,
  askedAt: row.askedAt,
  ...Option.match(row.answered, { onNone: () => ({}), onSome: (answered) => ({ answered: { answer: answered.answer, delivery: answered.delivery } }) }),
})

/** A history: the cells (each a writer and its writes, an answer a letter of its own), applied in order. */
export const historyOf = (session: string, cells: ReadonlyArray<{ readonly writer: Writer; readonly writes: ReadonlyArray<Write> }>): History => {
  const log = makeLog(session)
  const state = {
    tick: 0,
    seq: 0,
    revision: 0,
    items: new Array<QueueItem>(),
    next: 1,
    rev: 0,
    rows: new Array<SheetRow>(),
    healed: { queue: false, questions: false },
    old: { queue: false, questions: false },
  }
  const sheet = (): Schema.Json => ({ next: state.next, rev: state.rev, rows: state.rows.map((row) => rowJson(session, row)) })
  const envelope = (id: string, callID: string) => {
    state.tick += 1
    state.seq += 1
    return { v: 1, id, callID, seq: state.seq, sessionID: session, at: isoAt(state.tick) }
  }
  cells.forEach((cell, at) => {
    const call = "call_" + at
    const records: Array<Schema.Json> = []
    const claimed = new Set<string>()
    // The old writers' claim: the cell's first write of a tool is recorded, every later one is not.
    const recorded = (tool: string) => Match.value(cell.writer).pipe(
      Match.when("new", () => true),
      Match.orElse(() => {
        const fresh = !claimed.has(tool)
        claimed.add(tool)
        return fresh
      }),
    )
    for (const write of cell.writes) {
      Match.value(write).pipe(
        Match.tag("item", (item) => {
          const found = state.items.findIndex((each) => each.id === item.id)
          const next = { id: item.id, title: "Build " + item.id, state: item.state }
          state.items = Option.match(Option.liftPredicate(found, (index) => index >= 0), {
            onNone: () => [...state.items, next],
            onSome: (index) => state.items.map((each, place) => Option.getOrElse(Option.map(Option.liftPredicate(place, (p) => p === index), () => next), () => each)),
          })
          state.revision += 1
          if (!recorded("queue")) return
          const id = Match.value(cell.writer).pipe(Match.when("new", () => call + ":r" + state.revision), Match.orElse(() => call))
          records.push({ ...envelope(id, call), t: "queue.set", rev: state.revision, items: state.items.map((each) => ({ ...each })) })
          state.healed = { ...state.healed, queue: cell.writer === "new" }
          state.old = { ...state.old, queue: state.old.queue || cell.writer === "old" }
        }),
        Match.tag("ask", () => {
          state.tick += 1
          const row: SheetRow = { id: "q" + state.next, question: "Ship q" + state.next + " today?", assume: "yes", askedAt: EPOCH + state.tick * 1000, answered: Option.none() }
          state.next += 1
          state.rev += 1
          state.rows = [...state.rows, row]
          if (!recorded("questions")) return
          const asked = [{ id: row.id, question: row.question, assume: row.assume, askedAt: isoAt(state.tick) }]
          records.push(
            Match.value(cell.writer).pipe(
              Match.when("new", (): Schema.Json => ({ ...envelope(call + ":r" + state.rev + ":ask", call), t: "question.ask", asked, sheet: sheet() })),
              Match.orElse((): Schema.Json => ({ ...envelope(call + ":ask", call), t: "question.ask", asked })),
            ),
          )
          state.healed = { ...state.healed, questions: cell.writer === "new" }
          state.old = { ...state.old, questions: state.old.questions || cell.writer === "old" }
        }),
        Match.tag("withdraw", (withdraw) => {
          if (!state.rows.some((row) => row.id === withdraw.id && Option.isNone(row.answered))) return
          state.rev += 1
          state.rows = state.rows.filter((row) => row.id !== withdraw.id)
          if (!recorded("questions")) return
          records.push(
            Match.value(cell.writer).pipe(
              Match.when("new", (): Schema.Json => ({ ...envelope(call + ":r" + state.rev + ":withdraw", call + ":withdraw"), t: "question.withdraw", ids: [withdraw.id], sheet: sheet() })),
              Match.orElse((): Schema.Json => ({ ...envelope(call + ":withdraw", call + ":withdraw"), t: "question.withdraw", ids: [withdraw.id] })),
            ),
          )
          state.healed = { ...state.healed, questions: cell.writer === "new" }
          state.old = { ...state.old, questions: state.old.questions || cell.writer === "old" }
        }),
        Match.tag("answer", (answer) => {
          if (!state.rows.some((row) => row.id === answer.id && Option.isNone(row.answered))) return
          const delivery = "dlv_" + at
          state.rev += 1
          state.rows = state.rows.map((row) => Option.getOrElse(Option.map(Option.liftPredicate(row, (each) => each.id === answer.id), (each): SheetRow => ({ ...each, answered: Option.some({ answer: "his answer to " + each.id, delivery }) })), () => row))
          // A letter: its own record, every time; the new pair's carries the sheet.
          const base = { ...envelope(delivery, delivery), t: "question.answer", answers: { [answer.id]: "his answer to " + answer.id }, via: "letter" }
          records.push(Match.value(cell.writer).pipe(Match.when("new", (): Schema.Json => ({ ...base, sheet: sheet() })), Match.orElse((): Schema.Json => base)))
          state.healed = { ...state.healed, questions: cell.writer === "new" || state.healed.questions }
        }),
        Match.exhaustive,
      )
    }
    records.forEach((record) => Match.value(cell.writes.some((write) => write._tag === "answer")).pipe(
      Match.when(true, () => log.letter(() => record)),
      Match.orElse(() => log.call(() => record)),
    ))
    log.user("cell " + at + " done")
  })
  log.compaction("## Objective\n- the checkpoint before")
  return {
    session,
    turns: log.turns(),
    queue: { revision: state.revision, items: state.items },
    sheet: { next: state.next, rev: state.rev, rows: state.rows },
    healed: state.healed,
    old: state.old,
  }
}

const STATES = ["running", "waiting", "done"]

/** A generated history: 1..4 cells of the old pair, each 1..3 writes, then 0..3 cells of the new; a letter answers between. */
export const generatedHistory = (seed: number): History => {
  const next = seededNext(seed)
  const asked = { count: 0 }
  const write = (): Write =>
    Match.value(next(5)).pipe(
      Match.when(0, (): Write => {
        asked.count += 1
        return Write.ask()
      }),
      Match.when(1, (): Write => Write.withdraw({ id: "q" + (1 + next(Math.max(1, asked.count))) })),
      Match.orElse((): Write => Write.item({ id: "item-" + next(4), state: Option.getOrElse(Arr.get(STATES, next(STATES.length)), () => "running") })),
    )
  const cells = (writer: Writer, count: number) =>
    Arr.makeBy(count, () => [
      { writer, writes: Arr.makeBy(1 + next(3), write) },
      ...Option.toArray(Option.map(Option.liftPredicate(next(3), (roll) => roll === 0 && asked.count > 0), () => ({ writer, writes: [Write.answer({ id: "q" + (1 + next(asked.count)) })] }))),
    ]).flat()
  return historyOf("ses_upgrade_" + seed, [...cells("old", 1 + next(4)), ...cells("new", next(4))])
}

/** What the store holds open at the cut, by row: the queue's items not done, and the sheet's questions not answered. */
export const openInStore = (history: History) => ({
  queue: history.queue.items.filter((item) => item.state !== "done").map((item) => "queue:" + item.id).toSorted(),
  questions: history.sheet.rows.filter((row) => Option.isNone(row.answered)).map((row) => "question:" + row.id).toSorted(),
})

/** The rows the stores answer, as the hook reads them for a section its log cannot vouch for. */
export const storeRows = (history: History) => ({
  queue: history.queue.items.flatMap((item): ReadonlyArray<StoredRow> => Arr.filter([{ id: "queue:" + item.id, words: "[" + item.state + "] " + item.title }], () => item.state !== "done")),
  questions: history.sheet.rows.flatMap((row): ReadonlyArray<StoredRow> =>
    Arr.filter([{ id: "question:" + row.id, words: row.question + " (asked " + DateTime.formatIso(DateTime.makeUnsafe(row.askedAt)) + "; assumed meanwhile: " + row.assume + ")" }], () => Option.isNone(row.answered)),
  ),
})
