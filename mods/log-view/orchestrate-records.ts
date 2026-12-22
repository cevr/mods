// Record builders for cmd/orchestrate dual-write emissions (plan §7.2, LV-2).
import { Array as Arr, Effect, Hash, Option, Predicate, Schema, Semaphore } from "effect"
import type { LedgerWrite, UnitRow } from "../orchestrate/ledger-store.ts"
import { encodeRecordEvent, type RecordEvent } from "../orchestrate/record.ts"
import type { LedgerStore, LedgerUnavailable } from "../orchestrate/service.ts"
import type { UnitStep } from "../orchestrate/step.ts"
import type { IngestedReceipt } from "../work/process/landing.ts"
import { nowIso } from "./envelope.ts"
import type {
  CommitmentEventsRecord,
  GateReceiptRecord,
  SubagentStartRecord,
  UnitLandRecord,
  UnitLaneRecord,
  UnitRowRecord,
  UnitRowsRecord,
  UnitVerifyRecord,
} from "./record.ts"

const encodeLogJson = Schema.decodeUnknownSync(Schema.Json)

/**
 * Every call of one kernel cell shares the cell's call id, so a record's id also carries what its write made (the unit,
 * the batch, the head, the child, the events): two writes of one cell are two records, and a host's retry of the same
 * write is the same id, read once. Records written before keep their old ids; the fold reads them as before.
 */
export const eventsKeyOf = (events: ReadonlyArray<RecordEvent>): string => Hash.string(jsonText(events.map(encodeRecordEvent))).toString(36)
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

export type NextSeq = (sessionID: string) => Effect.Effect<number>

export interface LaneRecordInput {
  readonly sessionID: string
  readonly callID: string
  readonly run: string
  readonly unit: string
  readonly branch: string
  readonly path: string
  readonly purpose: Option.Option<string>
}

export const buildUnitLaneRecord = Effect.fn("OrchRecords.buildUnitLane")(function* (
  input: LaneRecordInput,
  nextSeq: NextSeq,
) {
  const seq = yield* nextSeq(input.sessionID)
  const at = yield* nowIso
  const base: typeof UnitLaneRecord.Type = {
    v: 1,
    t: "unit.lane",
    id: `${input.callID}:unit.lane:${input.unit}`,
    callID: input.callID,
    seq,
    sessionID: input.sessionID,
    run: input.run,
    unit: input.unit,
    branch: input.branch,
    path: input.path,
    at,
  }
  const full = Option.match(input.purpose, {
    onNone: () => base,
    onSome: (purpose): typeof UnitLaneRecord.Type => ({ ...base, purpose }),
  })
  return encodeLogJson(full)
})

export interface VerifyRecordInput {
  readonly sessionID: string
  readonly callID: string
  readonly run: string
  readonly batch: string
  readonly base: string
  readonly heads: ReadonlyArray<{ readonly unit: string; readonly head: string }>
}

export const buildUnitVerifyRecord = Effect.fn("OrchRecords.buildUnitVerify")(function* (
  input: VerifyRecordInput,
  nextSeq: NextSeq,
) {
  const seq = yield* nextSeq(input.sessionID)
  const at = yield* nowIso
  const record: typeof UnitVerifyRecord.Type = {
    v: 1,
    t: "unit.verify",
    id: `${input.callID}:unit.verify:${input.batch}`,
    callID: input.callID,
    seq,
    sessionID: input.sessionID,
    run: input.run,
    batch: input.batch,
    base: input.base,
    heads: input.heads.map((h) => ({ unit: h.unit, head: h.head })),
    at,
  }
  return encodeLogJson(record)
})

export interface LandRecordInput {
  readonly sessionID: string
  readonly callID: string
  readonly run: string
  readonly units: ReadonlyArray<string>
  readonly head: string
  readonly pushed: string
}

export const buildUnitLandRecord = Effect.fn("OrchRecords.buildUnitLand")(function* (
  input: LandRecordInput,
  nextSeq: NextSeq,
) {
  const seq = yield* nextSeq(input.sessionID)
  const at = yield* nowIso
  const record: typeof UnitLandRecord.Type = {
    v: 1,
    t: "unit.land",
    id: `${input.callID}:unit.land:${input.head}`,
    callID: input.callID,
    seq,
    sessionID: input.sessionID,
    run: input.run,
    units: [...input.units],
    head: input.head,
    pushed: input.pushed,
    at,
  }
  return encodeLogJson(record)
})

export interface CommitmentRecordInput {
  readonly sessionID: string
  readonly callID: string
  readonly repo: string
  readonly events: ReadonlyArray<RecordEvent>
}

export const buildCommitmentEventsRecord = Effect.fn("OrchRecords.buildCommitmentEvents")(function* (
  input: CommitmentRecordInput,
  nextSeq: NextSeq,
) {
  const first = Arr.head(input.events)
  if (Option.isNone(first)) return Option.none<Schema.Json>()
  const seq = yield* nextSeq(input.sessionID)
  const at = yield* nowIso
  const record: typeof CommitmentEventsRecord.Type = {
    v: 1,
    t: "commitment.events",
    id: `${input.callID}:commitment.events:${eventsKeyOf(input.events)}`,
    callID: input.callID,
    seq,
    sessionID: input.sessionID,
    repo: input.repo,
    run: first.value.run,
    events: input.events.map(encodeRecordEvent),
    at,
  }
  return Option.some(encodeLogJson(record))
})

export interface SubagentStartInput {
  readonly sessionID: string
  readonly callID: string
  readonly childID: string
  readonly agent: Option.Option<string>
  readonly description: Option.Option<string>
  /** The unit, run and round it works on, and as which role. */
  readonly step: Option.Option<UnitStep>
  readonly status: string
}

export const buildSubagentStartRecord = Effect.fn("OrchRecords.buildSubagentStart")(function* (
  input: SubagentStartInput,
  nextSeq: NextSeq,
) {
  const seq = yield* nextSeq(input.sessionID)
  const at = yield* nowIso
  const base: typeof SubagentStartRecord.Type = {
    v: 1,
    t: "subagent.start",
    id: `${input.callID}:subagent.start:${input.childID}`,
    callID: input.callID,
    seq,
    sessionID: input.sessionID,
    childID: input.childID,
    parentID: input.sessionID,
    status: input.status,
    at,
  }
  const withAgent = Option.match(input.agent, {
    onNone: () => base,
    onSome: (agent): typeof SubagentStartRecord.Type => ({ ...base, agent }),
  })
  const full = Option.match(input.description, {
    onNone: () => withAgent,
    onSome: (description): typeof SubagentStartRecord.Type => ({ ...withAgent, description }),
  })
  return encodeLogJson(Option.match(input.step, { onNone: () => full, onSome: (step): typeof SubagentStartRecord.Type => ({ ...full, step }) }))
})

export const buildGateReceiptRecords = Effect.fn("OrchRecords.buildGateReceipts")(function* (
  sessionID: string,
  callID: string,
  receipts: ReadonlyArray<IngestedReceipt>,
  nextSeq: NextSeq,
) {
  const out: Array<Schema.Json> = []
  for (const item of receipts) {
    const seq = yield* nextSeq(sessionID)
    const record: typeof GateReceiptRecord.Type = {
      v: 1,
      t: "gate.receipt",
      id: `${callID}:gate.receipt:${item.head}-${item.tree}`,
      callID,
      seq,
      sessionID,
      repo: item.repo,
      unit: item.unit,
      head: item.head,
      tree: item.tree,
      commands: item.commands.map((c) => ({ command: c.command, exit: c.exit, ms: c.ms })),
      passed: item.passed,
      at: item.at,
    }
    out.push(encodeLogJson(record))
  }
  return out
})

// ── LV-2b: the unit rows a ledger move wrote ──

/** A unit row as a record carries it: as the ledger read it back, an absent value null. */
export const unitRowRecordOf = (row: UnitRow): typeof UnitRowRecord.Type => ({
  ...row,
  head: Option.getOrNull(row.head),
  landed: Option.getOrNull(row.landed),
  lane: Option.getOrNull(row.lane),
  branch: Option.getOrNull(row.branch),
})

type RowRecord = typeof UnitRowRecord.Type

/** The unit a write moves, when it is a unit's. */
const unitOf = (write: LedgerWrite): Option.Option<{ readonly repo: string; readonly run: string; readonly unit: string }> => {
  switch (write._tag) {
    case "UnitOpen":
    case "UnitPlan":
    case "ReceiptRecord":
    case "UnitAccept":
    case "UnitLandedObserved":
      return Option.some({ repo: write.repo, run: write.run, unit: write.unit })
    default:
      return Option.none()
  }
}

const keyOf = (repo: string, run: string, unit: string) => `${repo}\u0000${run}\u0000${unit}`
const encodeRow = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/**
 * The ledger as the plugin writes it, keeping which units its writes moved, and the rows it has put in a record.
 * `take` reads back the rows of those units that changed since a record last carried them, each once: what the next
 * record carries (`rows`), so the records alone rebuild `LedgerStore.units`. A ledger that does not answer gives none
 * now; they go with a later record.
 */
export interface UnitRowsLog {
  readonly store: LedgerStore["Service"]
  readonly take: Effect.Effect<ReadonlyArray<RowRecord>>
  /**
   * What `take` gives, when the ledger holds the rows in this process (`LedgerStore.unitsNow`): read with no round trip
   * and no wait, so a call's answer carries them. None from a ledger across a process: `take`, off the answer, carries
   * them once its writes land.
   */
  readonly now: Effect.Effect<ReadonlyArray<RowRecord>>
}

export const makeUnitRowsLog = Effect.fn("OrchRecords.makeUnitRowsLog")(function* (inner: LedgerStore["Service"]) {
  const lock = yield* Semaphore.make(1)
  const written = new Map<string, Set<string>>()
  const recorded = new Map<string, string>()
  const store: LedgerStore["Service"] = {
    ...inner,
    write: (writes) =>
      Effect.andThen(
        Effect.sync(() => {
          for (const unit of writes.flatMap((write) => Option.toArray(unitOf(write)))) {
            const keys = written.get(unit.repo) ?? new Set<string>()
            keys.add(keyOf(unit.repo, unit.run, unit.unit))
            written.set(unit.repo, keys)
          }
        }),
        inner.write(writes),
      ),
  }
  const changed = (read: (repo: string) => Effect.Effect<ReadonlyArray<UnitRow>, LedgerUnavailable>) => lock.withPermits(1)(
    Effect.suspend(() => Effect.forEach([...written.entries()], ([repo, keys]) =>
      read(repo).pipe(
        Effect.map((rows) =>
          rows.flatMap((row) => {
            const key = keyOf(row.repo, row.run, row.id)
            if (!keys.has(key)) return []
            const record = unitRowRecordOf(row)
            const bytes = encodeRow(record)
            if (recorded.get(key) === bytes) return []
            recorded.set(key, bytes)
            return [record]
          }),
        ),
        Effect.orElseSucceed((): ReadonlyArray<RowRecord> => []),
      ),
    )).pipe(Effect.map((each) => each.flat())),
  )
  const take = changed(inner.units)
  const now = Option.match(Option.fromUndefinedOr(inner.unitsNow), { onNone: () => Effect.succeed<ReadonlyArray<RowRecord>>([]), onSome: changed })
  return { store, take, now } satisfies UnitRowsLog
})

/** `records` with `rows` on the first that can carry them (a unit's or a commitment's record); unchanged when none can. */
export const withUnitRows = (records: ReadonlyArray<Schema.Json>, rows: ReadonlyArray<RowRecord>): ReadonlyArray<Schema.Json> => {
  if (rows.length === 0) return records
  const at = records.findIndex((record) => Predicate.isObject(record) && !Array.isArray(record) && ROW_CARRIERS.includes(String(record.t)))
  if (at < 0) return records
  return records.map((record, index) =>
    Option.getOrElse(
      Option.map(Option.filter(decodeRecordFields(record), () => index === at), (fields) => encodeLogJson({ ...fields, rows })),
      () => record,
    ),
  )
}

const decodeRecordFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const ROW_CARRIERS: ReadonlyArray<string> = ["unit.lane", "subagent.start", "unit.verify", "unit.land", "commitment.events"]

/** The record of a move no other record carried (a step's hand-back): the rows as written. */
export const buildUnitRowsRecord = Effect.fn("OrchRecords.buildUnitRows")(function* (sessionID: string, token: string, rows: ReadonlyArray<RowRecord>, nextSeq: NextSeq) {
  const seq = yield* nextSeq(sessionID)
  const at = yield* nowIso
  const record: typeof UnitRowsRecord.Type = { v: 1, t: "unit.rows", id: token, callID: token, seq, sessionID, rows: [...rows], at }
  return encodeLogJson(record)
})

/** The one line a hand-back's note says: each unit moved, its phase and round. */
export const unitRowsLine = (rows: ReadonlyArray<RowRecord>): string => rows.map((row) => `${row.id}: ${row.phase} r${row.round}`).join("; ")
