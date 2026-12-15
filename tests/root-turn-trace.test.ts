// The teeth of the root-turn law's conformance (tests/root-turn-stays-short.test.ts (f)): a run as spec-trace.ts
// `rootTurnTrace` reads it conforms to mods/orchestrate/RootTurn.tla under the fix when each turn takes what came
// during the one before, the user's prompt alone and first; a run that takes the user's prompt with the events, takes
// an event twice, or leaves what arrived unread is no behaviour of the spec.
// @reads mods/orchestrate/RootTurn.tla mods/orchestrate/RootTurn.conform.cfg
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { conformTo, rootTurnTrace, type RootTurnRun } from "./spec-trace.ts"

const USER = "the user's question"
const status = (run: RootTurnRun) =>
  Effect.map(conformTo("mods/orchestrate/RootTurn.tla", "mods/orchestrate/RootTurn.conform.cfg", rootTurnTrace(run, USER)), (found) => found.status)
const admitted = ["ev-001", "ev-002", "ev-003", "user"]
const step = (fresh: string, admittedBefore: number) => ({ fresh, admittedBefore })

describe("mods/orchestrate/RootTurn.tla, as a root-turn law's run is read", () => {
  it.effect.layer(BunServices.layer)("the fix's run conforms; a step that takes the user with events, takes an event twice or leaves one unread does not", () =>
    Effect.gen(function* () {
      expect({
        fixed: yield* status({ admitted, steps: [step("start", 0), step("ev-001 ev-002", 2), step(USER, 4), step("ev-003", 4)] }),
        userWithEvents: yield* status({ admitted, steps: [step("start", 0), step("ev-001 ev-002", 2), step(`ev-003 ${USER}`, 4)] }),
        twice: yield* status({ admitted, steps: [step("start", 0), step("ev-001 ev-002", 2), step(USER, 4), step("ev-002 ev-003", 4)] }),
        unread: yield* status({ admitted, steps: [step("start", 0), step("ev-001 ev-002", 2), step(USER, 4)] }),
      }).toEqual({ fixed: "conforms", userWithEvents: "mismatch", twice: "mismatch", unread: "mismatch" })
    }),
  )
})
