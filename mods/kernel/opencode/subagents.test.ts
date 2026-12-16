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

  // Each reason the pool holds a request's Step for (pool-hold-resume handback §2), in the pool's words: held, and
  // what holds it, never running with a retry.
  const UNTIL = Date.UTC(2026, 11, 1, 19, 20, 0)
  const POOL_HOLDS: ReadonlyArray<readonly [string, string]> = [
    ["dotfiles-opencode.pool: every pool account needs a new sign-in (store:a, store:b). Sign in to them again; it may go again at Dec 1, 2026, 2:21:00 PM EST if a login is signed in.", "held: sign-in"],
    ["dotfiles-opencode.pool: all pool accounts are held; it may go again at Dec 1, 2026, 2:20:00 PM EST", "held: all pool accounts are held until 2026-12-01T19:20:00.000Z"],
    ["dotfiles-opencode.pool: every pool account is held or refused claude-x (the provider's refusal of that model; its other models still go out); it may go again at Dec 1, 2026, 2:20:00 PM EST", "held: every pool account is held or refused claude-x until 2026-12-01T19:20:00.000Z"],
    ["held by the pool until Dec 1, 2026, 2:20:00 PM EST: not an error of the task; retry at or after that time. dotfiles-opencode.pool: the request is held: the week's pace is ahead of its even line", "held: the week's pace is ahead of its even line until 2026-12-01T19:20:00.000Z"],
    ["dotfiles-opencode.pool: the request is held: the pool could not confirm its current holds; retry the hold store read; it may go again at Dec 1, 2026, 2:20:00 PM EST", "held: the pool could not confirm its current holds until 2026-12-01T19:20:00.000Z"],
    ["dotfiles-opencode.pool: the request is held: a login's hold record is unreadable; the pool checks fresh authenticated usage after its recheck time; it may go again at Dec 1, 2026, 2:20:00 PM EST", "held: a login's hold record is unreadable until 2026-12-01T19:20:00.000Z"],
    ["dotfiles-opencode.pool: the request is held: no login that passed the dispatch check is still available; it may go again at Dec 1, 2026, 2:20:00 PM EST", "held: no login that passed the dispatch check is still available until 2026-12-01T19:20:00.000Z"],
  ]
  for (const [reason, reads] of POOL_HOLDS)
    test(`a subagent whose Step the pool holds reads "${reads}" with the pool's words: ${reason.slice(0, 60)}…`, () => {
      const held = {
        sessionID: "ses_c", description: "fix it", agent: "worker", state: "running", message: "", note: "",
        observation: { version: 1, child: "ses_c", basis: "current", phase: Phase.cases.Held.make({ reason, until: UNTIL }) },
      } satisfies View
      expect(OpenCodeSubagents.textOf({ subagents: [held] })).toBe(`ses_c ${reads} (worker: fix it): ${reason}`)
    })
})
