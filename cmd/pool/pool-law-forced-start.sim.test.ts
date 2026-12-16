// The forced-start law at the subagent tool: an orchestrator's start may ask `force` (owner, 2026-12-16: "the
// orchestrator can be the one that decides whether to hold the line or not"), on OpenCode Go's two keys past their month
// lines (pool-law-forced.fixture.ts). A root's forced start runs where its unforced one latches, and its child's turn
// runs; so does the orchestrator agent's below a root. A worker's force is ignored: its start latches as any other, and
// its line and answer say why. Over the Sabbath a forced start rests as any other.
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { FORCE_IGNORED, FORCED, FORCED_MONTH } from "./pool-law-forced.fixture.ts"
import { forcedWorld, WORK } from "./pool-law-forced-start.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-start.sim.test.ts")

/** A Saturday noon at Knowlton: the Sabbath (orchestrate's pinned clock). */
const SABBATH = "2026-11-07T17:00:00Z"

seeded("an orchestrator's forced start runs past the month line where its unforced one latches; a worker's force is ignored", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, lineOf, ran } = yield* forcedWorld(seed)
    // A root's forced start: started, its line saying the force and the line it passed; its child's turn runs.
    yield* world.prompt(root, "Start the forced Go worker.")
    const forced = yield* lineOf("forced go")
    expect(forced.kind).toBe("call")
    expect(forced.force).toBe(FORCED)
    expect(forced.pace).toMatchObject({ ok: true })
    expect(forced.pace).toMatchObject({ reason: expect.stringContaining(FORCED_MONTH) })
    expect(yield* ran(forced)).toBe(true)
    // The same start unforced latches on the month line, as before.
    yield* world.prompt(root, "Start the plain Go worker.")
    const plain = yield* lineOf("plain go")
    expect(plain.kind).toBe("latched")
    expect(plain).not.toHaveProperty("force")
    // A worker's force is ignored: its start latches, and its line says why.
    const worker = yield* world.session(WORK, { parentID: root, agent: "worker", title: "a worker" })
    yield* world.prompt(worker, "Worker: start a forced Go helper.")
    const ignored = yield* lineOf("worker forced go")
    expect([ignored.kind, ignored.force]).toEqual(["latched", FORCE_IGNORED])
    // The orchestrator agent below a root may force: its start runs.
    const orchestrator = yield* world.session(WORK, { parentID: root, agent: "orchestrator", title: "an orchestrator" })
    yield* world.prompt(orchestrator, "Orchestrator: start a forced Go worker.")
    const nested = yield* lineOf("orchestrator forced go")
    expect([nested.kind, nested.force]).toEqual(["call", FORCED])
  }))

seeded("over the Sabbath a forced start rests as any other: the force passes no latch but the pool's even lines", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, lineOf } = yield* forcedWorld(seed, { now: SABBATH })
    yield* world.prompt(root, "Start the forced Go worker.")
    const resting = yield* lineOf("forced go")
    expect(resting.kind).toBe("latched")
    expect(resting).toMatchObject({ hold: "sabbath" })
  }))
