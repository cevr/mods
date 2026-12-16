// The forced-start law for a start that latched and then opens (verifier pair-1216c, claim 2c; with
// pool-law-forced-start-latched.sim.test.ts): an orchestrator's start held by a hold force never passes (here the 5-hour
// line) says first that its force is kept; when the latch opens it runs forced past the month line, its line says so,
// and its parent was told of the force once, in the latched answer.
import { Effect, Predicate } from "effect"
import * as Go from "../../sim/go.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { FORCED, FORCED_HELD, HOUR, MINUTE, pastMonth } from "./pool-law-forced.fixture.ts"
import { forcedWorld } from "./pool-law-forced-start.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-start-latched-opens.sim.test.ts")


seeded("an orchestrator's forced start the 5-hour line latches keeps its force: said first, then it opens forced, said once", ({ seed, expect }) =>
  Effect.gen(function* () {
    const forced = yield* forcedWorld(seed)
    // The 5-hour window is at its hold line for the next hour: a hold no force passes.
    pastMonth(forced.backend, Go.meter(97, World.START + HOUR))
    yield* forced.world.prompt(forced.root, "Start the forced Go worker.")
    const latched = yield* forced.lineOf("forced go")
    expect([latched.kind, latched.force]).toEqual(["latched", FORCED_HELD])
    const answer = yield* forced.answerOf(forced.root, "forced go")
    expect(answer.split("\n")[0]).toBe(`orchestrate: ${FORCED_HELD}.`)
    expect(answer).not.toMatch(/ignored|dropped|not forced|failed/u)
    // The window resets: the latch opens, the start runs forced past the month line, and its line says so.
    yield* forced.world.advance(HOUR)
    pastMonth(forced.backend, Go.meter(5, forced.world.now() + 5 * HOUR))
    yield* forced.world.until(() => forced.calls.some((line) => line.kind === "call" && line.description === "forced go"), 3 * HOUR, 10 * MINUTE)
    const opened = forced.calls.find((line) => line.kind === "call" && line.description === "forced go")
    expect(opened).toMatchObject({ force: FORCED, pace: { ok: true } })
    const child = latched.child
    expect(yield* forced.afterHold(String(child), 1, HOUR)).toBe("ran")
    // The parent heard of the force once: in the latched answer.
    const told = forced.world.messages(forced.root).filter((message) =>
      Object.values(message).some((value) => Predicate.isString(value) && value.includes("forced by its orchestrator")))
    expect(told).toHaveLength(1)
  }))
