import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { EvenPace } from "../service.ts"
import * as OpenCodePool from "./pool.ts"

/** Wednesday 2 December 2026, noon in Knowlton; a week that resets in six days. */
const NOW = Date.parse("2026-12-02T17:00:00Z")
const RESET = NOW + 6 * 86_400_000

describe("the agy logins on the pool's even weekly line", () => {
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
