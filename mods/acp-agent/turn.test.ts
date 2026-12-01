import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { ask, Asked } from "./mcp.ts"
import { durationMs, Outcome, outcomeOf, resetAtOf } from "./turn.ts"

const NOW = Date.parse("2026-12-02T17:00:00Z")

describe("a turn's end", () => {
  test("agy's quota words read as out of quota until the reset they name", () => {
    expect(resetAtOf("reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-12-02T18:00:00Z", NOW)).toEqual(Option.some(Date.parse("2026-12-02T18:00:00Z")))
    expect(resetAtOf("You have exhausted your quota. Resets in 1h8m38s.", NOW)).toEqual(Option.some(NOW + durationMs("1h8m38s")))
    expect(durationMs("4m42.5s")).toBe(282_500)
    expect(outcomeOf("error", "", Option.some("RESOURCE_EXHAUSTED"), NOW)).toEqual(Outcome.cases.Exhausted.make({ text: "RESOURCE_EXHAUSTED" }))
  })

  test("another error is a failure, and a clean stop is done with the answer", () => {
    expect(outcomeOf("error", "", Option.some("agy exited"), NOW)).toEqual(Outcome.cases.Failed.make({ reason: "agy exited" }))
    expect(outcomeOf("end_turn", "Done.", Option.none(), NOW)).toEqual(Outcome.cases.Done.make({ text: "Done." }))
  })
})

describe("the cell tool server", () => {
  test("lists the one tool and turns a call into a cell call for agy's conversation", () => {
    expect(ask({ id: 1, method: "tools/list" })).toMatchObject({ reply: { result: { tools: [{ name: "cell" }] } } })
    expect(
      ask({ id: 2, method: "tools/call", params: { name: "cell", arguments: { code: "1" }, _meta: { "antigravity.google/conversation_id": "conv-1" } } }),
    ).toEqual(Asked.cases.Cell.make({ id: 2, code: "1", conversationId: "conv-1" }))
    expect(ask({ method: "notifications/initialized" })).toEqual(Asked.cases.Nothing.make({}))
  })
})
