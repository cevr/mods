// The hour from an implementor's or verifier's first request (waiting-lifetime.ts): a subagent of those two agents on
// a provider offering the hour asks for it unless it chose a lifetime already; roots, other agents and providers
// without the hour never do. The host's side runs whole in cmd/cache/waiting-hour.test.ts.
import { describe, expect, test } from "bun:test"
import { asksForTheHour } from "./waiting-lifetime.ts"

const ANTHROPIC = ["5m", "1h"]

describe("the hour from the first request", () => {
  test("an implementor or verifier subagent on a provider offering it asks for the hour", () => {
    expect(asksForTheHour({ subagent: true, agent: "implementor", offered: ANTHROPIC, chosen: false })).toBe(true)
    expect(asksForTheHour({ subagent: true, agent: "verifier", offered: ANTHROPIC, chosen: false })).toBe(true)
  })

  test("a lifetime chosen already, a root, another agent or a provider without the hour is left alone", () => {
    expect(asksForTheHour({ subagent: true, agent: "implementor", offered: ANTHROPIC, chosen: true })).toBe(false)
    expect(asksForTheHour({ subagent: false, agent: "implementor", offered: ANTHROPIC, chosen: false })).toBe(false)
    expect(asksForTheHour({ subagent: true, agent: "worker", offered: ANTHROPIC, chosen: false })).toBe(false)
    expect(asksForTheHour({ subagent: true, agent: "verifier", offered: [], chosen: false })).toBe(false)
  })
})
