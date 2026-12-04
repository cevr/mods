import { describe, expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { EvenPace } from "../service.ts"
import * as OpenCodePool from "./pool.ts"

/** Wednesday 2 December 2026, noon in Knowlton; a week that resets in six days. */
const NOW = Date.parse("2026-12-02T17:00:00Z")
const RESET = NOW + 6 * 86_400_000

describe("the agy logins on the pool's even weekly line", () => {
  test("a start reads the pool's widths from its gate answer; an answer that names no login, or does not read, is none (not tracked)", () => {
    const read = (answer: Schema.Json) => Option.flatMap(Schema.decodeUnknownOption(OpenCodePool.GateWidths)(answer), OpenCodePool.widthsOf)
    const bare = { allowed: true, group: "gemini", geminiFleetCount: 1, geminiAgentCount: 1, text: "admitted" }
    const logins = [{ label: "main", width: 3, text: "main 3: 5h:gemini 8% (line 100%)" }]
    expect(read({ gate: { ...bare, logins }, lines: [] })).toEqual(Option.some({ allowed: true, text: "admitted", logins }))
    expect(read({ gate: bare, lines: [] })).toEqual(Option.none())
    expect(read({ gate: { ...bare, logins: [] }, lines: [] })).toEqual(Option.none())
    expect(read({ lines: [] })).toEqual(Option.none())
  })

  effectTest(
    "six days before its reset, a week 60% used is ahead of the line and back on it later; 10% is on it",
    Effect.gen(function* () {
      const even = yield* EvenPace
      const paced = even.pace(
        [
          { credentialID: "ahead", used: 0.6, resetAt: RESET },
          { credentialID: "behind", used: 0.1, resetAt: RESET },
        ],
        NOW,
      )
      expect(paced.eligible).toEqual(["behind"])
      const alone = even.pace([{ credentialID: "ahead", used: 0.6, resetAt: RESET }], NOW)
      expect(alone.eligible).toEqual([])
      expect(Option.getOrThrow(alone.retryAt)).toBeGreaterThan(NOW)
    }).pipe(Effect.provide(OpenCodePool.paceLayer)),
    hangGuard("in-memory"),
  )
})
