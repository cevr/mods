// Structured state-carrying call records (S2) and LogRecord v1 schema (plan §7.2).
//
// Records are never truncated: arbitrary structured inputs and results
// round-trip byte-for-byte through encode/decode. Identity is deterministic and
// idempotent from (callId, who, what).
import { Option, Schema } from "effect"
import { UnitStep } from "../orchestrate/step.ts"

/** Who made the call: the session id and, for a subagent, its parent session id. */
export const RecordWho = Schema.Struct({
  session: Schema.String,
  parent: Schema.optionalKey(Schema.String),
})
export type RecordWho = typeof RecordWho.Type

/** What was called: the tool name and action name. */
export const RecordWhat = Schema.Struct({
  tool: Schema.String,
  action: Schema.String,
})
export type RecordWhat = typeof RecordWhat.Type

/**
 * One state-carrying call record (S2): who (session, optional parent), what
 * (tool, action), full structured input and result, ISO-8601 timestamp `when`,
 * and a deterministic stable `id`.
 */
export const CallRecord = Schema.Struct({
  id: Schema.String,
  who: RecordWho,
  what: RecordWhat,
  input: Schema.Json,
  result: Schema.Json,
  when: Schema.String,
})
export type CallRecord = typeof CallRecord.Type

/** One observed tool call before its deterministic record id is derived. */
export interface CallObserved {
  readonly callId: string
  readonly who: RecordWho
  readonly what: RecordWhat
  readonly input: Schema.Json
  readonly result: Schema.Json
  readonly when: string
}

const RecordIdentity = Schema.Struct({
  callId: Schema.String,
  session: Schema.String,
  parent: Schema.optionalKey(Schema.String),
  tool: Schema.String,
  action: Schema.String,
})

const encodeIdentity = Schema.encodeSync(Schema.fromJsonString(RecordIdentity))
const CallRecordJson = Schema.fromJsonString(CallRecord)
const encodeCallRecordJson = Schema.encodeSync(CallRecordJson)
const decodeCallRecordJson = Schema.decodeUnknownOption(CallRecordJson)

const hashLane = (text: string, seed: number, shift: number): string => {
  let acc = seed
  for (let i = 0; i < text.length; i += 1) {
    acc = (((acc << shift) - acc) ^ text.charCodeAt(i)) | 0
  }
  return (acc >>> 0).toString(16).padStart(8, "0")
}

const deriveId = (call: CallObserved): string => {
  const canonical = encodeIdentity({
    callId: call.callId,
    session: call.who.session,
    ...Option.match(Option.fromUndefinedOr(call.who.parent), {
      onNone: () => ({}),
      onSome: (parent) => ({ parent }),
    }),
    tool: call.what.tool,
    action: call.what.action,
  })
  const laneA = hashLane(canonical, 5381, 5)
  const laneB = hashLane(canonical, 2166136261, 7)
  const laneC = hashLane(`${canonical.length}:${canonical}`, 0x9e3779b9, 11)
  return `rec_${laneA}${laneB}${laneC}`
}

/** Builds a `CallRecord` with a deterministic, idempotent stable `id`. */
export const make = (call: CallObserved): CallRecord => {
  const who: RecordWho = Option.match(Option.fromUndefinedOr(call.who.parent), {
    onNone: () => ({ session: call.who.session }),
    onSome: (parent) => ({ session: call.who.session, parent }),
  })
  return {
    id: deriveId(call),
    who,
    what: { tool: call.what.tool, action: call.what.action },
    input: call.input,
    result: call.result,
    when: call.when,
  }
}

/** Encodes a `CallRecord` to JSON without truncating any field. */
export const encode = (record: CallRecord): string => encodeCallRecordJson(record)

/** Decodes a JSON string into a `CallRecord`; invalid inputs return `Option.none()`. */
export const decode = (raw: string): Option.Option<CallRecord> => decodeCallRecordJson(raw)

// --- Plan §7.2: LogRecord v1 tagged union for state-carrying log entries ---

const V1 = Schema.Literal(1)

const ENVELOPE_FIELDS = {
  id: Schema.optionalKey(Schema.String),
  callID: Schema.optionalKey(Schema.String),
  seq: Schema.optionalKey(Schema.Number),
}

const SESSION_ENVELOPE_FIELDS = {
  ...ENVELOPE_FIELDS,
  sessionID: Schema.optionalKey(Schema.String),
}

/**
 * LV-2b: a unit row as the ledger wrote it (mods/orchestrate/ledger-store.ts `UnitRow`), an absent value as null. An
 * orchestrate record carries, as `rows`, the rows the ledger changed since the plugin last recorded them.
 */
export const UnitRowRecord = Schema.Struct({
  repo: Schema.String,
  run: Schema.String,
  id: Schema.String,
  status: Schema.String,
  phase: Schema.String,
  round: Schema.Number,
  head: Schema.NullOr(Schema.String),
  landed: Schema.NullOr(Schema.String),
  lane: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
})

const UNIT_ROWS_FIELDS = { rows: Schema.optionalKey(Schema.Array(UnitRowRecord)) }

export const UnitLaneRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("unit.lane"),
  ...UNIT_ROWS_FIELDS,
  ...SESSION_ENVELOPE_FIELDS,
  run: Schema.String,
  unit: Schema.String,
  branch: Schema.String,
  path: Schema.String,
  purpose: Schema.optionalKey(Schema.String),
  at: Schema.String,
})

export const SubagentStartRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("subagent.start"),
  ...UNIT_ROWS_FIELDS,
  ...SESSION_ENVELOPE_FIELDS,
  childID: Schema.String,
  parentID: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  step: Schema.optionalKey(UnitStep),
  status: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
})

export const SubagentEndRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("subagent.end"),
  ...SESSION_ENVELOPE_FIELDS,
  childID: Schema.String,
  parentID: Schema.String,
  agent: Schema.String,
  state: Schema.String,
  unit: Schema.optionalKey(Schema.String),
  round: Schema.optionalKey(Schema.Number),
  outcome: Schema.optionalKey(Schema.String),
  at: Schema.String,
})

export const UnitVerifyRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("unit.verify"),
  ...UNIT_ROWS_FIELDS,
  ...SESSION_ENVELOPE_FIELDS,
  run: Schema.String,
  batch: Schema.String,
  base: Schema.String,
  heads: Schema.Array(Schema.Struct({ unit: Schema.String, head: Schema.String })),
  at: Schema.String,
})

export const UnitVerdictRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("unit.verdict"),
  ...SESSION_ENVELOPE_FIELDS,
  run: Schema.String,
  batch: Schema.String,
  unit: Schema.String,
  head: Schema.String,
  verdict: Schema.String,
  round: Schema.Number,
  at: Schema.String,
})

export const UnitLandRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("unit.land"),
  ...UNIT_ROWS_FIELDS,
  ...SESSION_ENVELOPE_FIELDS,
  run: Schema.String,
  units: Schema.Array(Schema.String),
  head: Schema.String,
  pushed: Schema.String,
  at: Schema.String,
})

/** LV-2b: the unit rows a ledger move wrote that no other record of the plugin's carried (a step's hand-back). */
export const UnitRowsRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("unit.rows"),
  ...SESSION_ENVELOPE_FIELDS,
  rows: Schema.Array(UnitRowRecord),
  at: Schema.String,
})

export const JobEndRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("job.end"),
  ...SESSION_ENVELOPE_FIELDS,
  jobID: Schema.String,
  command: Schema.String,
  exit: Schema.Number,
  status: Schema.String,
  at: Schema.String,
})

/** An answer the owner may pick for a queue item, as the item stores it. */
export const QueueChoiceRecord = Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })

/**
 * A queue item as the store wrote it. v1 named the first five fields; LV-2b widened it, each new field optional, with
 * the rest of the stored item (`answeredAt` is its `answered.at`), so the records alone rebuild the store.
 */
export const QueueItemRecord = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.String,
  ask: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.String),
  owner: Schema.optionalKey(Schema.String),
  who: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.String),
  level: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.Array(Schema.String)),
  wake: Schema.optionalKey(Schema.String),
  commits: Schema.optionalKey(Schema.Array(Schema.String)),
  on: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  choices: Schema.optionalKey(Schema.Array(QueueChoiceRecord)),
  doneAt: Schema.optionalKey(Schema.Number),
  answeredAt: Schema.optionalKey(Schema.Number),
})

export const QueueSetRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("queue.set"),
  ...ENVELOPE_FIELDS,
  sessionID: Schema.String,
  rev: Schema.Number,
  items: Schema.Array(QueueItemRecord),
  /** LV-2b: when each item was last written or restated (epoch ms, by id), as the store wrote it. */
  touched: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  at: Schema.String,
})

export const QueueAnswerRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("queue.answer"),
  callID: Schema.optionalKey(Schema.String),
  seq: Schema.optionalKey(Schema.Number),
  rev: Schema.optionalKey(Schema.Number),
  sessionID: Schema.String,
  id: Schema.String,
  answer: Schema.String,
  at: Schema.String,
})

/** A choice a question offers, as the sheet keeps it. */
export const QuestionChoiceRecord = Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })

/** A question as the sheet stored it. v1 named the first five fields; LV-2b added the rest, each optional. */
export const QuestionAskedItem = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  assume: Schema.optionalKey(Schema.String),
  askedAt: Schema.String,
  asks: Schema.optionalKey(Schema.Number),
  sessionID: Schema.optionalKey(Schema.String),
  header: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(QuestionChoiceRecord)),
})

/**
 * LV-2b: a session's question sheet as the store holds it after the write a record reports (mods/questions/question.ts
 * `Sheet`, read back from the store): its counter, every field of every row, its kept answers and its rev.
 */
export const QuestionSheetRecord = Schema.Struct({
  next: Schema.Number,
  rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  rev: Schema.optionalKey(Schema.Number),
  kept: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Json))),
})

/**
 * LV-2b fields of every question record: `sheet`, the sheet as stored; `delivered`, on a record a letter carries, that
 * letter's id: the letter's presence in the log is its delivery, which closes the questions it answered.
 */
const SHEET_FIELDS = {
  sheet: Schema.optionalKey(QuestionSheetRecord),
  delivered: Schema.optionalKey(Schema.String),
}

export const QuestionAskRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("question.ask"),
  ...SHEET_FIELDS,
  ...ENVELOPE_FIELDS,
  sessionID: Schema.String,
  asked: Schema.Array(QuestionAskedItem),
  at: Schema.String,
})

export const QuestionWithdrawRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("question.withdraw"),
  ...SHEET_FIELDS,
  ...ENVELOPE_FIELDS,
  sessionID: Schema.String,
  ids: Schema.Array(Schema.String),
  at: Schema.String,
})

export const QuestionAnswerRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("question.answer"),
  ...SHEET_FIELDS,
  ...ENVELOPE_FIELDS,
  sessionID: Schema.String,
  answers: Schema.Record(Schema.String, Schema.String),
  via: Schema.String,
  at: Schema.String,
})

export const QuestionDismissRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("question.dismiss"),
  ...SHEET_FIELDS,
  ...ENVELOPE_FIELDS,
  sessionID: Schema.String,
  ids: Schema.Array(Schema.String),
  dismissed: Schema.Boolean,
  via: Schema.String,
  at: Schema.String,
})

export const CommitmentEventsRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("commitment.events"),
  ...UNIT_ROWS_FIELDS,
  ...SESSION_ENVELOPE_FIELDS,
  repo: Schema.String,
  run: Schema.String,
  events: Schema.Array(Schema.Json),
  at: Schema.String,
})

export const GateReceiptCommand = Schema.Struct({
  command: Schema.String,
  exit: Schema.Number,
  ms: Schema.Number,
})

export const GateReceiptRecord = Schema.Struct({
  v: V1,
  t: Schema.Literal("gate.receipt"),
  ...SESSION_ENVELOPE_FIELDS,
  repo: Schema.String,
  unit: Schema.String,
  head: Schema.String,
  tree: Schema.String,
  commands: Schema.Array(GateReceiptCommand),
  passed: Schema.Boolean,
  at: Schema.String,
})

/** Unified v1 structured log record schema (plan §7.2). */
export const LogRecord = Schema.Union([
  UnitLaneRecord,
  SubagentStartRecord,
  SubagentEndRecord,
  UnitVerifyRecord,
  UnitVerdictRecord,
  UnitLandRecord,
  UnitRowsRecord,
  JobEndRecord,
  QueueSetRecord,
  QueueAnswerRecord,
  QuestionAskRecord,
  QuestionWithdrawRecord,
  QuestionAnswerRecord,
  QuestionDismissRecord,
  CommitmentEventsRecord,
  GateReceiptRecord,
])
export type LogRecord = typeof LogRecord.Type

const LogRecordJson = Schema.fromJsonString(LogRecord)
export const encodeLogRecord = (record: LogRecord): string => Schema.encodeSync(LogRecordJson)(record)
export const decodeLogRecord = (raw: string): Option.Option<LogRecord> => Schema.decodeUnknownOption(LogRecordJson)(raw)
