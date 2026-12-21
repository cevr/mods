// LV-2b: the stores rebuilt from the log (mods/log-view/SPEC.md, section LV-2b). `foldStores` folds LogRecord v1
// entries into each store's OWN read shape: a session's queue (QueueStore.read), its question sheet
// (QuestionStore.read), the commitment record, the orchestrate unit rows (LedgerStore.units) and each job's end. Every
// record carries what its store wrote (LV-2b widened the records), so the fold keeps it rather than re-deciding it;
// the only thing it applies itself is what a record's own place in the log proves: an answer letter delivered.
// Pure: the records alone decide the result, in the order LV-2's fold reads them.
import { Array as Arr, DateTime, Effect, Option, Predicate, Order, Schema } from "effect"
import type { UnitRow } from "../orchestrate/ledger-store.ts"
import type * as Rec from "../orchestrate/record.ts"
import { decideDelivered, Delivered, Questions, Sheet } from "../questions/question.ts"
import { Snapshot as QueueSnapshot } from "../queue/queue.ts"
import { foldLogRecords, orderedLogEntries, orderedLogRecords } from "./lv2-fold.ts"
import type * as RecordMod from "./record.ts"

/** A job's end as the runner read it: its id, command, exit code (-1 for none) and how it ended. */
export interface JobEnd {
  readonly jobID: string
  readonly command: string
  readonly exit: number
  readonly status: string
}

/** What each store's own read returns, rebuilt from the records alone. A session, repo or job no record names is absent. */
export interface StoresFromLog {
  readonly queues: Readonly<Record<string, QueueSnapshot>>
  readonly questions: Readonly<Record<string, Sheet>>
  readonly commitments: Readonly<Record<string, Rec.Snapshot>>
  readonly units: Readonly<Record<string, ReadonlyArray<UnitRow>>>
  readonly jobs: Readonly<Record<string, JobEnd>>
}

const decodeQueue = Schema.decodeUnknownOption(QueueSnapshot)
const decodeSheet = Schema.decodeUnknownOption(Sheet)

const msOf = (iso: string): Option.Option<number> => Option.map(DateTime.make(iso), DateTime.toEpochMillis)

/** `fields` without the keys whose value is undefined: an absent field stays absent. */
const present = <A extends object>(fields: A) => Object.fromEntries(Object.entries(fields).filter(([, value]) => Predicate.isNotUndefined(value)))

/** A queue item as its record says the store wrote it. */
const itemOf = (item: typeof RecordMod.QueueItemRecord.Type) => {
  const { title, answer, answeredAt, ...rest } = item
  const answered = Option.getOrUndefined(Option.all({ answer: Option.fromUndefinedOr(answer), at: Option.fromUndefinedOr(answeredAt) }))
  return present({ owner: "mine", ...rest, text: title, answered })
}

/** The queue after a `queue.set`: what the store wrote, whole. */
const queueSet = (record: typeof RecordMod.QueueSetRecord.Type): Option.Option<QueueSnapshot> =>
  decodeQueue(present({ revision: record.rev, items: record.items.map(itemOf), touched: record.touched }))

/** The queue after the owner's answer to an item: the item keeps the answer and its time, and is touched then. */
const queueAnswer = (queue: QueueSnapshot, record: typeof RecordMod.QueueAnswerRecord.Type): QueueSnapshot =>
  Option.match(msOf(record.at), {
    onNone: () => queue,
    onSome: (at) => {
      if (!queue.items.some((item) => item.id === record.id)) return queue
      const touched = Option.match(Option.fromUndefinedOr(queue.touched), { onNone: () => ({ [record.id]: at }), onSome: (times) => ({ ...times, [record.id]: at }) })
      return {
        revision: Option.getOrElse(Option.fromUndefinedOr(record.rev), () => queue.revision),
        items: queue.items.map((item) => Option.getOrElse(Option.map(Option.filter(Option.some(item), (each) => each.id === record.id), (each) => ({ ...each, answered: { answer: record.answer, at } })), () => item)),
        touched,
      }
    },
  })

/** The sheet once the letter `delivery` is in the log: the questions it answered close, in one more write. */
const delivered = (sheet: Sheet, delivery: string): Sheet => {
  const events = Effect.runSync(decideDelivered(sheet, Delivered.make({ delivery })))
  if (events.length === 0) return sheet
  return { ...events.reduce(Questions.evolve, sheet), rev: Option.getOrElse(Option.fromUndefinedOr(sheet.rev), () => 0) + 1 }
}

type QuestionRecord =
  | typeof RecordMod.QuestionAskRecord.Type
  | typeof RecordMod.QuestionWithdrawRecord.Type
  | typeof RecordMod.QuestionAnswerRecord.Type
  | typeof RecordMod.QuestionDismissRecord.Type

/** The sheet after a question record: the sheet it says was stored, then the delivery its letter proves. */
const questionStep = (sheet: Option.Option<Sheet>, record: QuestionRecord): Option.Option<Sheet> => {
  const stored = Option.orElse(Option.flatMap(Option.fromUndefinedOr(record.sheet), decodeSheet), () => sheet)
  return Option.map(stored, (each) => Option.match(Option.fromUndefinedOr(record.delivered), { onNone: () => each, onSome: (delivery) => delivered(each, delivery) }))
}

/** A unit row as the ledger reads it, from its record. */
const unitRowOf = (row: typeof RecordMod.UnitRowRecord.Type): UnitRow => ({
  ...row,
  head: Option.fromNullOr(row.head),
  landed: Option.fromNullOr(row.landed),
  lane: Option.fromNullOr(row.lane),
  branch: Option.fromNullOr(row.branch),
})

const rowsOf = (record: RecordMod.LogRecord): ReadonlyArray<typeof RecordMod.UnitRowRecord.Type> => {
  switch (record.t) {
    case "unit.lane":
    case "subagent.start":
    case "unit.verify":
    case "unit.land":
    case "commitment.events":
    case "unit.rows":
      return Option.getOrElse(Option.fromUndefinedOr(record.rows), (): ReadonlyArray<typeof RecordMod.UnitRowRecord.Type> => [])
    default:
      return []
  }
}

/** Each repository's unit rows, the latest of each unit, in the order the units first appear (the ledger's: oldest first). */
const unitsOf = (records: ReadonlyArray<RecordMod.LogRecord>): Readonly<Record<string, ReadonlyArray<UnitRow>>> => {
  const byRepo = new Map<string, Map<string, UnitRow>>()
  for (const row of records.flatMap(rowsOf)) {
    const rows = Option.getOrElse(Option.fromUndefinedOr(byRepo.get(row.repo)), () => new Map<string, UnitRow>())
    rows.set(`${row.run}\u0000${row.id}`, unitRowOf(row))
    byRepo.set(row.repo, rows)
  }
  return Object.fromEntries([...byRepo.entries()].map(([repo, rows]) => [repo, [...rows.values()]]))
}

/**
 * The entries of `records` foldStores still reads, in the order given, each retry key once (the first kept): a
 * queue.set or queue.answer of a session with a later queue.set of it (the set replaces the queue whole), and a question
 * record of a session with a later one carrying a sheet that decodes (the stored sheet replaces it whole), leave; so do
 * entries that are no LogRecord v1. foldStores(liveRecords(records)) is foldStores(records), and liveRecords of more
 * records added to liveRecords(records) is liveRecords of them all (the later record that made one leave stays, or
 * leaves for a later one still): the log-view cache (scanner.ts) keeps only these, so a root that rewrote its queue a
 * thousand times keeps one queue.set, not a thousand copies of its queue.
 */
export const liveRecords = (records: ReadonlyArray<Schema.Json>): ReadonlyArray<Schema.Json> => {
  const ordered = orderedLogEntries(records)
  const queueSet = new Set<string>()
  const sheetSet = new Set<string>()
  const kept: Array<{ readonly raw: Schema.Json; readonly index: number }> = []
  for (const entry of ordered.toReversed()) {
    const record = entry.record
    switch (record.t) {
      case "queue.set":
      case "queue.answer":
        if (queueSet.has(record.sessionID)) continue
        if (record.t === "queue.set") queueSet.add(record.sessionID)
        break
      case "question.ask":
      case "question.withdraw":
      case "question.answer":
      case "question.dismiss":
        if (sheetSet.has(record.sessionID)) continue
        if (Option.isSome(Option.flatMap(Option.fromUndefinedOr(record.sheet), decodeSheet))) sheetSet.add(record.sessionID)
        break
      default:
        break
    }
    kept.push(entry)
  }
  return Arr.sort(kept, Order.mapInput(Order.Number, (entry: { readonly index: number }) => entry.index)).map((entry) => entry.raw)
}

/** The stores in their own read shapes, folded from `records` (LogRecord v1, any order, retries included). */
export const foldStores = (records: ReadonlyArray<Schema.Json>): StoresFromLog => {
  const ordered = orderedLogRecords(records)
  const queues = new Map<string, QueueSnapshot>()
  const sheets = new Map<string, Sheet>()
  for (const record of ordered) {
    switch (record.t) {
      case "queue.set":
        Option.match(queueSet(record), { onNone: () => queues.delete(record.sessionID), onSome: (queue) => queues.set(record.sessionID, queue) })
        break
      case "queue.answer":
        Option.map(Option.fromUndefinedOr(queues.get(record.sessionID)), (queue) => queues.set(record.sessionID, queueAnswer(queue, record)))
        break
      case "question.ask":
      case "question.withdraw":
      case "question.answer":
      case "question.dismiss":
        Option.map(questionStep(Option.fromUndefinedOr(sheets.get(record.sessionID)), record), (sheet) => sheets.set(record.sessionID, sheet))
        break
      default:
        break
    }
  }
  const projection = foldLogRecords(records)
  const byKey = Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key)
  return {
    queues: Object.fromEntries(Arr.sort([...queues.entries()], byKey)),
    questions: Object.fromEntries(Arr.sort([...sheets.entries()], byKey)),
    commitments: projection.commitments,
    units: unitsOf(ordered),
    jobs: projection.jobs,
  }
}
