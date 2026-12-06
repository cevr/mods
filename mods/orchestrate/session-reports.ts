// The subagents' calls as the host's ledger keeps them (ledger-store.ts): each call line of the plugin's (call-line.ts)
// as the writes it makes. A started, latched or finished subagent is a session report of its child, keyed by the
// child's id; a start whose child the host names only as it answers is reported with that answer (`done`), the start's
// fields remembered until then (`Started`). Each start, latch and refusal is also an event row with its routing facts
// (agent, model, reason, the paces' answers, a hold and when it opens, the refused tool): one line of codes, no prompt.
// Each start's decision is a start row too (`startRecordOf`, the binary's `start-record`): started, lowered, held with
// why and until when, or denied with why; a later decision of the same start replaces its row.
import { Array as Arr, DateTime, Option } from "effect"
import type { Admission, CallLine } from "./call-line.ts"
import { described } from "./described.ts"
import { eventRecord, type LedgerWrite, type SessionFields, sessionReport } from "./ledger-store.ts"
import { REPOSITORY_RUN } from "./record.ts"

/** Where the plugin runs: its repository's name, and the host's. */
export interface Where {
  readonly repo: string
  readonly host: string
}

/** A start waiting for its child, as its call line said it. */
export interface Started {
  readonly at: string
  readonly agent: string
  readonly model: Option.Option<string>
  readonly description: Option.Option<string>
}

const ROUND = /^r(\d+)$/

/** The step a description names: its role, unit and round, each only when it names it. */
export const stepFields = (description: Option.Option<string>): Pick<SessionFields, "role" | "unit" | "round"> =>
  Option.match(Option.flatMap(description, (text) => Option.fromUndefinedOr(described(text))), {
    onNone: () => ({}),
    onSome: (step) => {
      const [unit, ...rest] = step.rest.trim().split(/\s+/)
      const round = Option.firstSomeOf(rest.map((word) => Option.map(Option.fromNullishOr(ROUND.exec(word)), (match) => Number(match[1]))))
      return {
        role: step.role,
        ...Option.match(Option.filter(Option.fromUndefinedOr(unit), (word) => word !== "" && !ROUND.test(word)), { onNone: () => ({}), onSome: (each) => ({ unit: each }) }),
        ...Option.match(round, { onNone: () => ({}), onSome: (n) => ({ round: n }) }),
      }
    },
  })

/** A time the log wrote (ISO 8601) as a report's rev: its epoch ms; 1 when it does not read. */
export const revOf = (at: string): number => Option.getOrElse(Option.map(DateTime.make(at), DateTime.toEpochMillis), () => 1)

const admissionWord = (admission: Admission): string => {
  if ("failOpen" in admission) return "failopen"
  if (admission.ok) return "ok"
  return "held"
}

const word = (name: string, value: Option.Option<string>) => Option.toArray(Option.map(value, (each) => `${name}=${each.replace(/\s+/g, "_")}`))

/** A start's or a latch's routing facts, one line of codes. */
const routing = (line: Extract<CallLine, { readonly kind: "call" | "latched" }>): string =>
  [
    `agent=${line.agent}`,
    `reason=${line.reason}`,
    ...word("model", Option.fromUndefinedOr(line.model)),
    ...word("asked", Option.fromUndefinedOr(line.asked)),
    ...word("from", Option.some(line.from)),
    ...word("lowered", Option.fromUndefinedOr(line.lowered)),
    ...Option.toArray(Option.map(Option.fromUndefinedOr(line.fast), () => "fast")),
    ...word("pace", Option.map(Option.fromUndefinedOr(line.pace), admissionWord)),
    ...word("codex", Option.map(Option.fromUndefinedOr(line.codex), admissionWord)),
  ].join(" ")

const event = (where: Where, line: CallLine, kind: string, unit: Option.Option<string>, summary: string): LedgerWrite =>
  eventRecord({ repo: where.repo, run: REPOSITORY_RUN, kind, unit, summary, sourceKey: `${kind}:${line.sessionID}/${line.callID}@${line.at}` })

/** A child's report: what its start said of it, under its parent. */
const startReport = (where: Where, parent: string, child: string, rev: number, what: string, start: Started, fields: SessionFields): LedgerWrite =>
  sessionReport(child, rev, what, {
    repo: where.repo,
    host: where.host,
    parent,
    agent: start.agent,
    ...Option.match(start.model, { onNone: () => ({}), onSome: (model) => ({ model }) }),
    ...stepFields(start.description),
    ...fields,
  })

/** How a call's end reads on its child: a finished call ended it, a background one still runs. */
const endOf = (status: Extract<CallLine, { readonly kind: "done" }>["status"], at: string): SessionFields => {
  if (status === "completed") return { ended: at, outcome: "succeeded" }
  if (status === "error") return { ended: at, outcome: "failed" }
  return {}
}

/** What a call line comes to: its writes, and the start it leaves waiting for its child. */
export interface LineWrites {
  readonly writes: ReadonlyArray<LedgerWrite>
  readonly waits: Option.Option<Started>
}

/**
 * The writes a call line makes, given the start it answers when it is a `done` line (`waiting`): and the start it
 * leaves waiting for its child, when it is a start whose line names none.
 */
export const writesOf = (where: Where, line: CallLine, waiting: Option.Option<Started>): LineWrites => {
  const rev = revOf(line.at)
  switch (line.kind) {
    case "call": {
      const start: Started = { at: line.at, agent: line.agent, model: Option.fromUndefinedOr(line.model), description: Option.fromUndefinedOr(line.description) }
      const unit = Option.fromUndefinedOr(stepFields(start.description).unit)
      const child = Option.fromUndefinedOr(line.child)
      return {
        writes: [event(where, line, "subagent-call", unit, routing(line)), ...Option.toArray(Option.map(child, (id) => startReport(where, line.sessionID, id, rev, "call", start, { started: line.at })))],
        waits: Option.match(child, { onNone: () => Option.some(start), onSome: () => Option.none() }),
      }
    }
    case "latched": {
      const start: Started = { at: line.at, agent: line.agent, model: Option.fromUndefinedOr(line.model), description: Option.fromUndefinedOr(line.description) }
      const unit = Option.fromUndefinedOr(stepFields(start.description).unit)
      return {
        writes: [
          event(where, line, "latched", unit, `${routing(line)} hold=${line.hold} opens=${line.opens}`),
          ...Option.toArray(Option.map(Option.fromUndefinedOr(line.child), (id) => startReport(where, line.sessionID, id, rev, "latched", start, {}))),
        ],
        waits: Option.none(),
      }
    }
    case "done": {
      const child = Option.fromUndefinedOr(line.child)
      const writes = Option.match(child, {
        onNone: () => [],
        onSome: (id) =>
          Option.match(waiting, {
            onNone: () => [sessionReport(id, rev, "done", { repo: where.repo, host: where.host, parent: line.sessionID, ...endOf(line.status, line.at) })],
            onSome: (start) => [startReport(where, line.sessionID, id, rev, "done", start, { started: start.at, ...endOf(line.status, line.at) })],
          }),
      })
      return { writes, waits: Option.none() }
    }
    case "denied":
      return { writes: [event(where, line, "denied", Option.none(), `tool=${line.tool} why=${line.why.split("\n")[0]?.slice(0, 160) ?? ""}`)], waits: Option.none() }
  }
}

/** What became of a start, as the ledger's start row keeps it. */
export type StartOutcome = "started" | "lowered" | "held" | "denied"

/** One `start-record` call of the binary's: the command id that makes its retry a no-op, and its arguments but the actor's. */
export interface StartRecord {
  readonly id: string
  readonly tool: "start-record"
  readonly args: Readonly<Record<string, string>>
}

const optional = (name: string, value: Option.Option<string>): Readonly<Record<string, string>> =>
  Option.match(value, { onNone: () => ({}), onSome: (each) => ({ [name]: each }) })

/** What a line decides of its start, each field only when the line says it. */
interface Decision {
  readonly outcome: StartOutcome
  readonly agent: Option.Option<string>
  readonly child: Option.Option<string>
  readonly asked: Option.Option<string>
  readonly model: Option.Option<string>
  readonly why: Option.Option<string>
  readonly until: Option.Option<string>
}

const decisionOf = (line: Exclude<CallLine, { readonly kind: "done" }>): Decision => {
  switch (line.kind) {
    case "call": {
      const lowered = Option.fromUndefinedOr(line.lowered)
      const outcome: StartOutcome = Option.match(lowered, { onNone: () => "started", onSome: () => "lowered" })
      return { outcome, agent: Option.some(line.agent), child: Option.fromUndefinedOr(line.child), asked: Option.fromUndefinedOr(line.asked), model: Option.fromUndefinedOr(line.model), why: lowered, until: Option.none() }
    }
    case "latched":
      return { outcome: "held", agent: Option.some(line.agent), child: Option.fromUndefinedOr(line.child), asked: Option.fromUndefinedOr(line.asked), model: Option.fromUndefinedOr(line.model), why: Option.some(line.why), until: Option.some(line.opens) }
    case "denied":
      return { outcome: "denied", agent: Option.fromUndefinedOr(line.agent), child: Option.none(), asked: Option.none(), model: Option.none(), why: Option.some(Option.getOrElse(Arr.head(line.why.split("\n")), () => "")), until: Option.none() }
  }
}

/**
 * The start a line decides, as its row: none for an end, or for a refused call that is no start (no agent). A row is
 * keyed by its call and its child when the line names one, else by its call and its time: a kernel cell's starts share
 * one call id, and a held start's opening names the child its latch made, so it replaces the held row.
 */
export const startRecordOf = (line: CallLine): Option.Option<StartRecord> => {
  if (line.kind === "done") return Option.none()
  const decided = decisionOf(line)
  const key = Option.match(decided.child, { onNone: () => `${line.callID}@${line.at}`, onSome: (child) => `${line.callID}/${child}` })
  return Option.map(decided.agent, (agent) => ({
    id: `start:${line.sessionID}/${key}@${line.at}:${decided.outcome}`,
    tool: "start-record" as const,
    args: {
      callID: key,
      session: line.sessionID,
      agent,
      outcome: decided.outcome,
      ...optional("child", decided.child),
      ...optional("asked", decided.asked),
      ...optional("model", decided.model),
      ...optional("why", decided.why),
      ...optional("until", decided.until),
    },
  }))
}

/** A role's hand-back on its session: its verdict, the round and unit it names, and its turn ended. */
export const handedBack = (where: Where, session: string, at: number, said: { readonly role: string; readonly unit: string; readonly round: number; readonly verdict: string; readonly file: Option.Option<string> }): LedgerWrite =>
  sessionReport(session, at, "handback", {
    repo: where.repo,
    role: said.role,
    unit: said.unit,
    round: said.round,
    verdict: said.verdict,
    ended: DateTime.formatIso(DateTime.makeUnsafe(at)),
    outcome: "succeeded",
    ...Option.match(said.file, { onNone: () => ({}), onSome: (file) => ({ file }) }),
  })

/**
 * A child session the host made under `parent`: its row, before any call of it answers. Not yet `started`: a held
 * start makes its session and runs it later; its first run starts it (session-ends.ts `executionWrites`).
 */
export const created = (where: Where, session: string, at: number, parent: string, agent: Option.Option<string>): LedgerWrite =>
  sessionReport(session, at, "created", {
    repo: where.repo,
    host: where.host,
    parent,
    ...Option.match(agent, { onNone: () => ({}), onSome: (each) => ({ agent: each }) }),
  })
