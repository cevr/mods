// The forced-start law for a start that latched (verifier pair-1216c, claim 2c): a start that asked force and latched
// says first in its answer, and on its line, what came of the force, in the words a start that ran says it with (owner,
// 2026-12-16: "the orchestrator can be the one that decides whether to hold the line or not"). A worker's force is
// ignored. An orchestrator's start held by a hold force never passes (here the Sabbath; the 5-hour line in
// pool-law-forced-start-latched-opens.sim.test.ts) keeps its force for the run: its words say so, never that it failed.
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { FORCE_IGNORED, FORCED_HELD } from "./pool-law-forced.fixture.ts"
import { forcedWorld, WORK } from "./pool-law-forced-start.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-start-latched.sim.test.ts")


seeded("a worker's ignored force says so first in its latched answer", ({ seed, expect }) =>
  Effect.gen(function* () {
    const forced = yield* forcedWorld(seed)
    const worker = yield* forced.world.session(WORK, { parentID: forced.root, agent: "worker", title: "a worker" })
    yield* forced.world.prompt(worker, "Worker: start a forced Go helper.")
    expect((yield* forced.lineOf("worker forced go")).force).toBe(FORCE_IGNORED)
    const answer = yield* forced.answerOf(worker, "worker forced go")
    expect(answer.split("\n")[0]).toBe(`orchestrate: ${FORCE_IGNORED}.`)
    expect(answer.split("\n")[1]).toMatch(/^The subagent is latched \(sessionID: /u)
  }))

seeded("an orchestrator's forced start the Sabbath latches says its force is kept, first", ({ seed, expect }) =>
  Effect.gen(function* () {
    const forced = yield* forcedWorld(seed, { now: "2026-11-07T17:00:00Z" })
    yield* forced.world.prompt(forced.root, "Start the forced Go worker.")
    expect(yield* forced.lineOf("forced go")).toMatchObject({ kind: "latched", hold: "sabbath", force: FORCED_HELD })
    expect((yield* forced.answerOf(forced.root, "forced go")).split("\n")[0]).toBe(`orchestrate: ${FORCED_HELD}.`)
  }))
