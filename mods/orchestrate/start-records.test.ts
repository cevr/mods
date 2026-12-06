// Each start's decision as its start row (session-reports.ts `startRecordOf`): a start held by the pace or the Sabbath
// is held with why and until when; a started, lowered or denied one likewise; an end, or a refused call that is no
// start, is none; a held start's opening is the same row's later record, and a kernel cell's starts are rows apart.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import type { CallLine } from "./call-line.ts"
import { startRecordOf } from "./session-reports.ts"

type Call = Extract<CallLine, { readonly kind: "call" }>
type Latched = Extract<CallLine, { readonly kind: "latched" }>
const AT = "2026-12-05T15:00:00.000Z"
const OPENS = "2026-12-05T18:00:00.000Z"
const call = (fields: Partial<Call> = {}): Call => ({ kind: "call", at: AT, sessionID: "root", callID: "c1", from: "orchestrator", agent: "implementor", reason: "described", model: "anthropic/claude-opus", ...fields })
const held = (fields: Partial<Latched> = {}): Latched => ({
  kind: "latched",
  at: AT,
  sessionID: "root",
  callID: "c1",
  from: "orchestrator",
  agent: "implementor",
  reason: "described",
  model: "anthropic/claude-opus",
  child: "ses_a",
  hold: "pace",
  why: "anthropic pace: 92% of the window spent",
  opens: OPENS,
  ...fields,
})
const args = (line: CallLine) => Option.map(startRecordOf(line), (record) => record.args)

describe("a start's row", () => {
  test("a start the pace holds is held, with why and until when", () =>
    expect(args(held())).toEqual(
      Option.some({ callID: "c1/ses_a", session: "root", agent: "implementor", outcome: "held", child: "ses_a", model: "anthropic/claude-opus", why: "anthropic pace: 92% of the window spent", until: OPENS }),
    ))

  test("a start the Sabbath holds is held, with the rest's why and its end", () =>
    expect(Option.map(args(held({ hold: "sabbath", why: "the Sabbath rest", opens: "2026-12-05T23:30:00.000Z" })), (each) => [each.outcome, each.why, each.until])).toEqual(
      Option.some(["held", "the Sabbath rest", "2026-12-05T23:30:00.000Z"]),
    ))

  test("a start that runs is started; one that runs at a lower variant is lowered, with why", () => {
    expect(Option.map(args(call({ asked: "worker" })), (each) => [each.outcome, each.asked, "why" in each, "until" in each])).toEqual(Option.some(["started", "worker", false, false]))
    expect(Option.map(args(call({ lowered: "max" })), (each) => [each.outcome, each.why])).toEqual(Option.some(["lowered", "max"]))
  })

  test("a refused start is denied, with the first line of why; a refused call that is no start, or an end, is none", () => {
    expect(args({ kind: "denied", at: AT, sessionID: "root", callID: "c2", tool: "subagent", why: "the Sabbath rest\nmore", agent: "verifier" })).toEqual(
      Option.some({ callID: "c2@" + AT, session: "root", agent: "verifier", outcome: "denied", why: "the Sabbath rest" }),
    )
    expect(startRecordOf({ kind: "denied", at: AT, sessionID: "root", callID: "c3", tool: "bash", why: "no" })).toEqual(Option.none())
    expect(startRecordOf({ kind: "done", at: AT, sessionID: "root", callID: "c1", child: "ses_a", status: "completed" })).toEqual(Option.none())
  })

  test("a held start's opening is the same row, recorded again; a kernel cell's starts are rows apart", () => {
    const key = (line: CallLine) => Option.map(args(line), (each) => each.callID)
    const ids = (line: CallLine) => Option.map(startRecordOf(line), (record) => record.id)
    const opened = call({ child: "ses_a", at: "2026-12-05T18:00:01.000Z" })
    expect(key(opened)).toEqual(key(held()))
    expect(ids(opened)).not.toEqual(ids(held()))
    expect(key(call({ child: "ses_b" }))).not.toEqual(key(call({ child: "ses_c" })))
    expect(key(call({ at: "2026-12-05T15:00:01.000Z" }))).not.toEqual(key(call()))
  })
})
