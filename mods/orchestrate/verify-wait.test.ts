// Whether a session's implementor hand-back awaits verification: the ledger's session row names the implementor
// unit and round, and the unit row is open in verify at that round (not accepted, landed, closed or dropped).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import type { SessionRow, UnitRow } from "./ledger-store.ts"
import { NOT_VERIFYING, verifyWaitOf } from "./verify-wait.ts"

const unit = (over: Partial<UnitRow> = {}): UnitRow => ({
  repo: "dotfiles",
  run: "r1",
  id: "wake",
  status: "open",
  phase: "verify",
  round: 1,
  head: Option.some("abc"),
  landed: Option.none(),
  lane: Option.none(),
  branch: Option.none(),
  updatedAt: "2026-12-16T10:00:00Z",
  ...over,
})

const session = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: "ses_impl",
  repo: Option.some("dotfiles"),
  run: Option.some("r1"),
  unit: Option.some("wake"),
  role: Option.some("implementor"),
  round: Option.some(1),
  parent: Option.some("ses_root"),
  agent: Option.some("implementor"),
  model: Option.none(),
  started: Option.some("2026-12-16T09:00:00Z"),
  ended: Option.some("2026-12-16T09:20:00Z"),
  firstStart: Option.some("2026-12-16T09:00:00Z"),
  outcome: Option.some("succeeded"),
  verdict: Option.some("ready"),
  host: Option.some("local"),
  ...over,
})

describe("verifyWaitOf", () => {
  test("an implementor session whose open unit is in verify at its round waits for its verdict", () => {
    expect(verifyWaitOf(Option.some(session()), [unit()])).toEqual({ verifying: true, round: 1 })
  })

  test("accepted, landed, closed or dropped units, and another phase or round, do not wait", () => {
    expect(verifyWaitOf(Option.some(session()), [unit({ status: "accepted" })])).toEqual(NOT_VERIFYING)
    expect(verifyWaitOf(Option.some(session()), [unit({ status: "landed" })])).toEqual(NOT_VERIFYING)
    expect(verifyWaitOf(Option.some(session()), [unit({ status: "closed" })])).toEqual(NOT_VERIFYING)
    expect(verifyWaitOf(Option.some(session()), [unit({ phase: "implement", round: 2 })])).toEqual(NOT_VERIFYING)
    expect(verifyWaitOf(Option.some(session({ round: Option.some(1) })), [unit({ round: 2 })])).toEqual(NOT_VERIFYING)
  })

  test("a verifier, another unit, or an unknown session waits on nothing", () => {
    expect(verifyWaitOf(Option.some(session({ role: Option.some("verifier"), agent: Option.some("verifier") })), [unit()])).toEqual(NOT_VERIFYING)
    expect(verifyWaitOf(Option.some(session({ unit: Option.some("other") })), [unit()])).toEqual(NOT_VERIFYING)
    expect(verifyWaitOf(Option.none(), [unit()])).toEqual(NOT_VERIFYING)
  })
})
