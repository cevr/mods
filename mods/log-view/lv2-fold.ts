// Deterministic LV-2 fold over LogRecord v1 entries (plan §7.2–7.3, T1–T6).
//
// Deduplicates retried calls (by id / callID), orders deterministically by
// (at, seq, t, id, canonical), and folds all seven LV-2 slices: statusTables,
// subagents, queues, questions, commitments, jobs, and receipts.
import { Array as Arr, Function, Match, Option, Order, Predicate, Schema } from "effect"
import * as Rec from "../orchestrate/record.ts"
import * as UnitMoves from "../orchestrate/unit-moves.ts"
import * as RecordMod from "./record.ts"

export interface Lv2RunTable {
  readonly name: string
  readonly dir?: string
  readonly table: string
}

export interface Lv2QuestionRow {
  readonly id: string
  readonly question: string
  readonly assume: string
}

export interface Lv2QuestionSheet {
  readonly open: ReadonlyArray<Lv2QuestionRow>
  readonly answered: Readonly<Record<string, string>>
  readonly dismissed: ReadonlyArray<string>
  readonly withdrawn: ReadonlyArray<string>
}

export interface Lv2QueueItem {
  readonly id: string
  readonly text: string
  readonly state: string
  readonly ask?: string
  readonly answer?: string
}

export interface Lv2QueueSnapshot {
  readonly revision: number
  readonly items: ReadonlyArray<Lv2QueueItem>
}

export interface Lv2JobEntry {
  readonly jobID: string
  readonly command: string
  readonly exit: number
  readonly status: string
}

export interface Lv2SubagentEntry {
  readonly childID: string
  readonly agent?: string
  readonly status: string
}

export interface Lv2FoldState {
  readonly statusTables: ReadonlyArray<Lv2RunTable>
  readonly subagents: Readonly<Record<string, Lv2SubagentEntry>>
  readonly queues: Readonly<Record<string, Lv2QueueSnapshot>>
  readonly questions: Readonly<Record<string, Lv2QuestionSheet>>
  readonly commitments: Readonly<Record<string, Rec.Snapshot>>
  readonly jobs: Readonly<Record<string, Lv2JobEntry>>
  readonly receipts: ReadonlyArray<typeof RecordMod.GateReceiptRecord.Type>
}

interface UnitState {
  readonly run: string
  readonly id: string
  readonly status: string
  readonly phase: string
  readonly round: number
  readonly head: string
  readonly landed: string
  readonly updatedAt: string
}

interface VerdictState {
  readonly round: number
  readonly verdict: string
}

interface MutableFold {
  readonly units: Map<string, UnitState>
  readonly unitRun: Map<string, string>
  readonly verdicts: Map<string, VerdictState>
  readonly subagents: Record<string, Lv2SubagentEntry>
  readonly queues: Record<string, Lv2QueueSnapshot>
  readonly questions: Record<string, Lv2QuestionSheet>
  readonly commitments: Record<string, Rec.Snapshot>
  readonly jobs: Record<string, Lv2JobEntry>
  readonly receipts: Array<typeof RecordMod.GateReceiptRecord.Type>
}

interface PreparedRecord {
  /** The entry as given, and its place among the entries given. */
  readonly raw: Schema.Json
  readonly index: number
  readonly record: RecordMod.LogRecord
  readonly dedupKey: string
  readonly at: string
  readonly seq: number
  readonly idKey: string
  readonly canonical: string
}

const ACCEPTED_VERDICT = /^(?:accepted|pass)\b/i
const decodeLogRecord = Schema.decodeUnknownOption(RecordMod.LogRecord)
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const unitKey = (run: string, id: string): string => `${run}\u0000${id}`

const sortJson = (value: Schema.Json): Schema.Json => {
  if (Predicate.isNull(value) || Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value)) {
    return value
  }
  if (Array.isArray(value)) return value.map(sortJson)
  const entries = Arr.sort(
    Object.entries(value),
    Order.mapInput(Order.String, ([key]: readonly [string, Schema.Json]) => key),
  )
  const sorted: Record<string, Schema.Json> = {}
  for (const [key, item] of entries) {
    sorted[key] = sortJson(item)
  }
  return sorted
}

const canonicalOf = (raw: Schema.Json): string => encodeJsonString(sortJson(raw))

const dedupKeyOf = (record: RecordMod.LogRecord, canonical: string): string => {
  if (record.t === "gate.receipt") return `gate.receipt:${record.head}:${record.tree}`
  if (record.t === "queue.answer") {
    return Option.match(Option.fromUndefinedOr(record.callID), {
      onNone: () => `raw:${canonical}`,
      onSome: (callID) => `call:queue.answer:${callID}`,
    })
  }
  const explicitId = Option.fromUndefinedOr(record.id)
  if (Option.isSome(explicitId)) return `id:${explicitId.value}`
  const explicitCall = Option.fromUndefinedOr(record.callID)
  if (Option.isSome(explicitCall)) return `call:${record.t}:${explicitCall.value}`
  if (record.t === "subagent.end") {
    return `subagent.end:${record.childID}:${record.state}:${record.at}`
  }
  return `raw:${canonical}`
}

const idKeyOf = (record: RecordMod.LogRecord): string => {
  if (record.t === "queue.answer") return Option.getOrElse(Option.fromUndefinedOr(record.callID), () => record.id)
  return Option.getOrElse(
    Option.orElse(Option.fromUndefinedOr(record.id), () => Option.fromUndefinedOr(record.callID)),
    () => "",
  )
}

const comparePrepared = (left: PreparedRecord, right: PreparedRecord): -1 | 0 | 1 => {
  const byAt = Order.String(left.at, right.at)
  if (byAt !== 0) return byAt
  const bySeq = Order.Number(left.seq, right.seq)
  if (bySeq !== 0) return bySeq
  const byTag = Order.String(left.record.t, right.record.t)
  if (byTag !== 0) return byTag
  const byId = Order.String(left.idKey, right.idKey)
  if (byId !== 0) return byId
  return Order.String(left.canonical, right.canonical)
}

const prepareRecords = (records: ReadonlyArray<Schema.Json>): ReadonlyArray<PreparedRecord> => {
  const seen = new Set<string>()
  const out: Array<PreparedRecord> = []
  for (const [index, raw] of records.entries()) {
    const decoded = decodeLogRecord(raw)
    if (Option.isNone(decoded)) continue
    const record = decoded.value
    const canonical = canonicalOf(raw)
    const dedupKey = dedupKeyOf(record, canonical)
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    out.push({
      raw,
      index,
      record,
      dedupKey,
      at: Option.getOrElse(Option.fromUndefinedOr(record.at), () => ""),
      seq: Option.getOrElse(Option.fromUndefinedOr(record.seq), () => Number.MAX_SAFE_INTEGER),
      idKey: idKeyOf(record),
      canonical,
    })
  }
  return Arr.sort(out, comparePrepared)
}

/** The key every fold drops a retry of raw by; none for an entry that is no LogRecord v1, which every fold skips. */
export const retryKeyOf = (raw: Schema.Json): Option.Option<string> => Option.map(decodeLogRecord(raw), (record) => dedupKeyOf(record, canonicalOf(raw)))

/** `records` decoded, retries dropped, in the fold's order (at, seq, t, id): what every fold of the log reads. */
export const orderedLogRecords = (records: ReadonlyArray<Schema.Json>): ReadonlyArray<RecordMod.LogRecord> => prepareRecords(records).map((prepared) => prepared.record)

/** The same, each beside the entry it was decoded from and that entry's place in `records`. */
export const orderedLogEntries = (records: ReadonlyArray<Schema.Json>): ReadonlyArray<{ readonly raw: Schema.Json; readonly index: number; readonly record: RecordMod.LogRecord }> =>
  prepareRecords(records).map(({ raw, index, record }) => ({ raw, index, record }))

const unwrapSubagentOutcome = (outcome: string): string => {
  const trimmed = outcome.trim()
  const matched = Option.fromNullishOr(
    /^<(?:background-result|subagent)\b[^>]*>([\s\S]*?)<\/(?:background-result|subagent)>$/.exec(trimmed),
  )
  return Option.match(matched, {
    onNone: () => trimmed,
    onSome: (found) => Option.getOrElse(Option.fromUndefinedOr(found[1]), () => trimmed).trim(),
  })
}

const phaseOfTransition = (to: UnitMoves.Transition["to"]): string =>
  Match.value(to).pipe(
    Match.when("blocked", () => "stuck"),
    Match.orElse((phase) => phase),
  )

const applyUnitTransition = (state: MutableFold, transition: UnitMoves.Transition, at: string): void => {
  const run = Option.getOrElse(Option.fromUndefinedOr(state.unitRun.get(transition.unit)), () => Rec.REPOSITORY_RUN)
  const key = unitKey(run, transition.unit)
  const prev = Option.fromUndefinedOr(state.units.get(key))
  state.unitRun.set(transition.unit, run)
  state.units.set(key, {
    run,
    id: transition.unit,
    status: "open",
    phase: phaseOfTransition(transition.to),
    round: transition.round,
    head: Option.match(prev, { onNone: () => "", onSome: (u) => u.head }),
    landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
    updatedAt: at,
  })
}

const applyUnitLane = (state: MutableFold, rec: typeof RecordMod.UnitLaneRecord.Type): void => {
  const key = unitKey(rec.run, rec.unit)
  const prev = Option.fromUndefinedOr(state.units.get(key))
  state.unitRun.set(rec.unit, rec.run)
  state.units.set(key, {
    run: rec.run,
    id: rec.unit,
    status: Option.match(prev, { onNone: () => "open", onSome: (u) => u.status }),
    phase: Option.match(prev, { onNone: () => "new", onSome: (u) => u.phase }),
    round: Option.match(prev, { onNone: () => 0, onSome: (u) => u.round }),
    head: Option.match(prev, { onNone: () => "", onSome: (u) => u.head }),
    landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
    updatedAt: rec.at,
  })
}

const applySubagentStart = (state: MutableFold, rec: typeof RecordMod.SubagentStartRecord.Type): void => {
  const entry: Lv2SubagentEntry = Option.match(Option.fromUndefinedOr(rec.agent), {
    onNone: () => ({ childID: rec.childID, status: Option.getOrElse(Option.fromUndefinedOr(rec.status), () => "running") }),
    onSome: (agent) => ({ childID: rec.childID, agent, status: Option.getOrElse(Option.fromUndefinedOr(rec.status), () => "running") }),
  })
  state.subagents[rec.childID] = entry
  const both = Option.all({ agent: Option.fromUndefinedOr(rec.agent), description: Option.fromUndefinedOr(rec.description) })
  if (Option.isNone(both)) return
  const transition = Option.fromUndefinedOr(UnitMoves.startOf(both.value.agent, both.value.description))
  if (Option.isSome(transition)) {
    applyUnitTransition(state, transition.value, Option.getOrElse(Option.fromUndefinedOr(rec.at), () => ""))
  }
}

const applySubagentEnd = (state: MutableFold, rec: typeof RecordMod.SubagentEndRecord.Type): void => {
  state.subagents[rec.childID] = { childID: rec.childID, agent: rec.agent, status: rec.state }
  const outcome = Option.fromUndefinedOr(rec.outcome)
  if (Option.isNone(outcome)) return
  const handBack = Option.fromUndefinedOr(UnitMoves.handBackOf(rec.agent, unwrapSubagentOutcome(outcome.value)))
  const transition = Option.flatMap(handBack, (hb) => Option.fromUndefinedOr(hb.transition))
  if (Option.isSome(transition)) {
    applyUnitTransition(state, transition.value, rec.at)
  }
}

const applyUnitVerify = (state: MutableFold, rec: typeof RecordMod.UnitVerifyRecord.Type): void => {
  for (const item of rec.heads) {
    const key = unitKey(rec.run, item.unit)
    const prev = Option.fromUndefinedOr(state.units.get(key))
    state.unitRun.set(item.unit, rec.run)
    const prevRound = Option.match(prev, { onNone: () => 1, onSome: (u) => u.round })
    const round = Math.max(1, prevRound)
    state.units.set(key, {
      run: rec.run,
      id: item.unit,
      status: Option.match(prev, { onNone: () => "open", onSome: (u) => u.status }),
      phase: "verify",
      round,
      head: item.head,
      landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
      updatedAt: rec.at,
    })
  }
}

const applyUnitVerdict = (state: MutableFold, rec: typeof RecordMod.UnitVerdictRecord.Type): void => {
  const key = unitKey(rec.run, rec.unit)
  const prev = Option.fromUndefinedOr(state.units.get(key))
  state.unitRun.set(rec.unit, rec.run)
  const prevVerdict = Option.fromUndefinedOr(state.verdicts.get(key))
  if (Option.isNone(prevVerdict) || rec.round >= prevVerdict.value.round) {
    state.verdicts.set(key, { round: rec.round, verdict: rec.verdict })
  }
  const accepted = ACCEPTED_VERDICT.test(rec.verdict.trim())
  const status = Match.value(accepted).pipe(Match.when(true, () => "accepted"), Match.orElse(() => "open"))
  const phase = Match.value(accepted).pipe(Match.when(true, () => "verify"), Match.orElse(() => "implement"))
  const round = Match.value(accepted).pipe(Match.when(true, () => rec.round), Match.orElse(() => rec.round + 1))
  state.units.set(key, {
    run: rec.run,
    id: rec.unit,
    status,
    phase,
    round,
    head: rec.head,
    landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
    updatedAt: rec.at,
  })
}

const applyUnitLand = (state: MutableFold, rec: typeof RecordMod.UnitLandRecord.Type): void => {
  for (const unit of rec.units) {
    const run = Option.getOrElse(Option.fromUndefinedOr(state.unitRun.get(unit)), () => rec.run)
    const key = unitKey(run, unit)
    const prev = Option.fromUndefinedOr(state.units.get(key))
    state.unitRun.set(unit, run)
    state.units.set(key, {
      run,
      id: unit,
      status: "landed",
      phase: Option.match(prev, { onNone: () => "verify", onSome: (u) => u.phase }),
      round: Option.match(prev, { onNone: () => 1, onSome: (u) => u.round }),
      head: Option.getOrElse(Option.liftPredicate(rec.head, (h) => h !== ""), () => Option.match(prev, { onNone: () => "", onSome: (u) => u.head })),
      landed: Option.getOrElse(Option.liftPredicate(rec.pushed, (p) => p !== ""), () => Option.match(prev, { onNone: () => "", onSome: (u) => u.landed })),
      updatedAt: rec.at,
    })
  }
}

const toLv2QueueItem = (item: typeof RecordMod.QueueItemRecord.Type): Lv2QueueItem => {
  const base: Lv2QueueItem = { id: item.id, text: item.title, state: item.state }
  const withAsk = Option.match(Option.fromUndefinedOr(item.ask), {
    onNone: () => base,
    onSome: (ask): Lv2QueueItem => ({ ...base, ask }),
  })
  return Option.match(Option.fromUndefinedOr(item.answer), {
    onNone: () => withAsk,
    onSome: (answer): Lv2QueueItem => ({ ...withAsk, answer }),
  })
}

const applyQueueSet = (state: MutableFold, rec: typeof RecordMod.QueueSetRecord.Type): void => {
  state.queues[rec.sessionID] = {
    revision: rec.rev,
    items: rec.items.map(toLv2QueueItem),
  }
}

const applyQueueAnswer = (state: MutableFold, rec: typeof RecordMod.QueueAnswerRecord.Type): void => {
  const prev = Option.getOrElse(
    Option.fromUndefinedOr(state.queues[rec.sessionID]),
    (): Lv2QueueSnapshot => ({ revision: 0, items: [] }),
  )
  const revision = Option.getOrElse(Option.fromUndefinedOr(rec.rev), () => prev.revision + 1)
  const items = prev.items.map((item): Lv2QueueItem => {
    if (item.id !== rec.id) return item
    return { ...item, answer: rec.answer }
  })
  state.queues[rec.sessionID] = { revision, items }
}

const emptyQuestionSheet = (): Lv2QuestionSheet => ({
  open: [],
  answered: {},
  dismissed: [],
  withdrawn: [],
})

const sheetFor = (state: MutableFold, sessionID: string): Lv2QuestionSheet =>
  Option.getOrElse(Option.fromUndefinedOr(state.questions[sessionID]), emptyQuestionSheet)

const appendUnique = (list: ReadonlyArray<string>, ids: ReadonlyArray<string>): ReadonlyArray<string> => {
  const next = [...list]
  for (const id of ids) {
    if (!next.includes(id)) next.push(id)
  }
  return next
}

const applyQuestionAsk = (state: MutableFold, rec: typeof RecordMod.QuestionAskRecord.Type): void => {
  const prev = sheetFor(state, rec.sessionID)
  const nextOpen = [...prev.open]
  for (const item of rec.asked) {
    const row: Lv2QuestionRow = {
      id: item.id,
      question: item.question,
      assume: Option.getOrElse(Option.fromUndefinedOr(item.assume), () => ""),
    }
    const idx = nextOpen.findIndex((existing) => existing.id === item.id)
    if (idx >= 0) nextOpen[idx] = row
    else nextOpen.push(row)
  }
  state.questions[rec.sessionID] = { ...prev, open: nextOpen }
}

const applyQuestionWithdraw = (state: MutableFold, rec: typeof RecordMod.QuestionWithdrawRecord.Type): void => {
  const prev = sheetFor(state, rec.sessionID)
  const drop = new Set(rec.ids)
  state.questions[rec.sessionID] = {
    ...prev,
    open: prev.open.filter((q) => !drop.has(q.id)),
    withdrawn: appendUnique(prev.withdrawn, rec.ids),
  }
}

const applyQuestionAnswer = (state: MutableFold, rec: typeof RecordMod.QuestionAnswerRecord.Type): void => {
  const prev = sheetFor(state, rec.sessionID)
  const answeredIds = Object.keys(rec.answers)
  const drop = new Set(answeredIds)
  state.questions[rec.sessionID] = {
    ...prev,
    open: prev.open.filter((q) => !drop.has(q.id)),
    answered: { ...prev.answered, ...rec.answers },
  }
}

const applyQuestionDismiss = (state: MutableFold, rec: typeof RecordMod.QuestionDismissRecord.Type): void => {
  const prev = sheetFor(state, rec.sessionID)
  if (!rec.dismissed) {
    state.questions[rec.sessionID] = prev
    return
  }
  const drop = new Set(rec.ids)
  state.questions[rec.sessionID] = {
    ...prev,
    open: prev.open.filter((q) => !drop.has(q.id)),
    dismissed: appendUnique(prev.dismissed, rec.ids),
  }
}

const applyCommitmentEvents = (state: MutableFold, rec: typeof RecordMod.CommitmentEventsRecord.Type): void => {
  const events = rec.events.flatMap((entry) => Option.toArray(Rec.decodeRecordEvent(entry)))
  if (events.length === 0) return
  const prev = Option.getOrElse(Option.fromUndefinedOr(state.commitments[rec.repo]), () => Rec.EMPTY)
  state.commitments[rec.repo] = Rec.fold(prev, events)
}

const applyJobEnd = (state: MutableFold, rec: typeof RecordMod.JobEndRecord.Type): void => {
  state.jobs[rec.jobID] = {
    jobID: rec.jobID,
    command: rec.command,
    exit: rec.exit,
    status: rec.status,
  }
}

const applyOne = (state: MutableFold, rec: RecordMod.LogRecord): void => {
  Match.value(rec).pipe(
    Match.when({ t: "unit.lane" }, (r) => applyUnitLane(state, r)),
    Match.when({ t: "subagent.start" }, (r) => applySubagentStart(state, r)),
    Match.when({ t: "subagent.end" }, (r) => applySubagentEnd(state, r)),
    Match.when({ t: "unit.verify" }, (r) => applyUnitVerify(state, r)),
    Match.when({ t: "unit.verdict" }, (r) => applyUnitVerdict(state, r)),
    Match.when({ t: "unit.land" }, (r) => applyUnitLand(state, r)),
    Match.when({ t: "job.end" }, (r) => applyJobEnd(state, r)),
    Match.when({ t: "queue.set" }, (r) => applyQueueSet(state, r)),
    Match.when({ t: "queue.answer" }, (r) => applyQueueAnswer(state, r)),
    Match.when({ t: "question.ask" }, (r) => applyQuestionAsk(state, r)),
    Match.when({ t: "question.withdraw" }, (r) => applyQuestionWithdraw(state, r)),
    Match.when({ t: "question.answer" }, (r) => applyQuestionAnswer(state, r)),
    Match.when({ t: "question.dismiss" }, (r) => applyQuestionDismiss(state, r)),
    Match.when({ t: "commitment.events" }, (r) => applyCommitmentEvents(state, r)),
    // LV-2b: the unit rows a hand-back wrote; the v1 projection has no rows to keep them in.
    Match.when({ t: "unit.rows" }, Function.constVoid),
    Match.when({ t: "gate.receipt" }, (r) => {
      state.receipts.push(r)
    }),
    Match.exhaustive,
  )
}

interface TableRow {
  readonly unit: string
  readonly state: string
  readonly round: string
  readonly since: string
  readonly verdict: Option.Option<string>
}

const isShown = (unit: UnitState): boolean =>
  unit.status === "accepted" || (unit.status === "open" && unit.phase !== "new")

const unitStateOf = (unit: UnitState): string => {
  if (unit.status === "accepted") return "verify"
  return unit.phase
}

const unitVerdictOf = (unit: UnitState, recorded: Option.Option<VerdictState>): Option.Option<string> => {
  if (unit.status === "accepted") {
    const accepted = Option.filter(recorded, (each) => ACCEPTED_VERDICT.test(each.verdict.trim()))
    if (Option.isSome(accepted)) return Option.some(`${accepted.value.verdict} r${accepted.value.round}`)
    if (unit.round > 0) return Option.some(`accepted r${unit.round}`)
    return Option.some("accepted")
  }
  return Option.map(recorded, (each) => `${each.verdict} r${each.round}`)
}

const formatTable = (rows: ReadonlyArray<TableRow>): string => {
  const hasVerdict = rows.some((row) => Option.isSome(row.verdict))
  let header = "| Unit | State | Round | Since |"
  let rule = "| --- | --- | --- | --- |"
  if (hasVerdict) {
    header = "| Unit | State | Round | Since | Verdict |"
    rule = "| --- | --- | --- | --- | --- |"
  }
  const lines = rows.map((row) => {
    if (hasVerdict) {
      return `| ${row.unit} | ${row.state} | ${row.round} | ${row.since} | ${Option.getOrElse(row.verdict, () => "")} |`
    }
    return `| ${row.unit} | ${row.state} | ${row.round} | ${row.since} |`
  })
  return `${[header, rule, ...lines].join("\n")}\n`
}

const buildStatusTables = (state: MutableFold): ReadonlyArray<Lv2RunTable> => {
  const shown = [...state.units.values()].filter(isShown)
  if (shown.length === 0) return []
  const grouped = new Map<string, Array<TableRow>>()
  for (const unit of shown) {
    const recorded = Option.fromUndefinedOr(state.verdicts.get(unitKey(unit.run, unit.id)))
    const row: TableRow = {
      unit: unit.id,
      state: unitStateOf(unit),
      round: String(unit.round),
      since: unit.updatedAt,
      verdict: unitVerdictOf(unit, recorded),
    }
    const existing = Option.fromUndefinedOr(grouped.get(unit.run))
    if (Option.isNone(existing)) grouped.set(unit.run, [row])
    else existing.value.push(row)
  }
  const byRun = Order.mapInput(Order.String, ([name]: readonly [string, Array<TableRow>]) => name)
  const byUnit = Order.mapInput(Order.String, (row: TableRow) => row.unit)
  return Arr.sort([...grouped.entries()], byRun).map(([name, rows]) => ({
    name,
    table: formatTable(Arr.sort(rows, byUnit)),
  }))
}

/**
 * Pure LV-2 fold over raw `LogRecord` v1 JSON entries.
 * Deduplicates retried calls, sorts deterministically by `(at, seq, ...)`,
 * and projects all four stores plus subagents, jobs, and gate receipts.
 */
export const foldLogRecords = (records: ReadonlyArray<Schema.Json>): Lv2FoldState => {
  const prepared = prepareRecords(records)
  const state: MutableFold = {
    units: new Map(),
    unitRun: new Map(),
    verdicts: new Map(),
    subagents: {},
    queues: {},
    questions: {},
    commitments: {},
    jobs: {},
    receipts: [],
  }
  for (const entry of prepared) {
    applyOne(state, entry.record)
  }
  return {
    statusTables: buildStatusTables(state),
    subagents: state.subagents,
    queues: state.queues,
    questions: state.questions,
    commitments: state.commitments,
    jobs: state.jobs,
    receipts: state.receipts,
  }
}
