// The subagents tool has no wait: a subagent reports to its parent when it is
// done, so a call asking to wait is refused with that hint.
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Phase } from "../child-lifecycle.ts"
import type { View } from "../subagents.ts"
import * as OpenCodeSubagents from "./subagents.ts"

describe("the subagents tool", () => {
  test("refuses a wait with the hint that a finished subagent's report arrives as the next message", () => {
    const refused = Schema.decodeUnknownExit(OpenCodeSubagents.Input)({ action: "wait", sessionID: "ses_a", ms: 1_500_000 })
    expect(String(refused)).toContain(`there is no "wait". ${OpenCodeSubagents.NO_WAIT}`)
    expect(OpenCodeSubagents.NO_WAIT).toStartWith("A finished subagent's report arrives as your next message")
    expect(OpenCodeSubagents.description).toContain(OpenCodeSubagents.NO_WAIT)
    expect(OpenCodeSubagents.description).not.toContain('action: "wait"')
  })

  test("a settlement seen before a reload reads as the host's session row says: ended, how and when, or running since when", () => {
    const settled = Phase.cases.Settled.make({ outcome: "succeeded", cause: "Unknown" })
    const none = {
      sessionID: "ses_c",
      description: "fix it",
      agent: "worker",
      state: "running",
      message: "",
      note: "",
      observation: { version: 1, child: "ses_c", basis: "as-of-last-observation", phase: settled },
    } satisfies View
    const ended = { ...none, state: "done", endedAt: Date.UTC(2026, 11, 1, 18, 0, 0) } satisfies View
    const running = { ...none, runningSince: Date.UTC(2026, 11, 1, 18, 5, 0) } satisfies View
    expect(OpenCodeSubagents.textOf({ subagents: [ended] })).toBe("ses_c ended: done at 2026-12-01T18:00:00.000Z (worker: fix it)")
    expect(OpenCodeSubagents.textOf({ subagents: [running] })).toBe("ses_c running since 2026-12-01T18:05:00.000Z (worker: fix it)")
    expect(OpenCodeSubagents.textOf({ subagents: [none] })).toBe("ses_c unknown (the host's session row records no run) (worker: fix it)")
  })
})
