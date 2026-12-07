// Record builders for cmd/orchestrate dual-write emissions (plan §7.2, LV-2).
import { Array as Arr, Effect, Option, Schema } from "effect"
import { encodeRecordEvent, type RecordEvent } from "../orchestrate/record.ts"
import type { IngestedReceipt } from "../work/process/landing.ts"
import { nowIso } from "./envelope.ts"
import type {
  CommitmentEventsRecord,
  GateReceiptRecord,
  SubagentStartRecord,
  UnitLandRecord,
  UnitLaneRecord,
  UnitVerifyRecord,
} from "./record.ts"

const encodeLogJson = Schema.decodeUnknownSync(Schema.Json)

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
    id: `${input.callID}:unit.lane`,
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
    id: `${input.callID}:unit.verify`,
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
    id: `${input.callID}:unit.land`,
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
    id: `${input.callID}:commitment.events`,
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
    id: `${input.callID}:subagent.start`,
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
  return encodeLogJson(full)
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
