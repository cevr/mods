// The forced-start law at the subagent tool: the orchestrator's new start of a held forced child that does not ask
// force unforces its run (a round is forced only if its own start says so): when its hold opens, the month's even
// line holds it as any other (owner, 2026-12-16: "the orchestrator can be the one that decides whether to hold the line
// or not").
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { MINUTE } from "./pool-law-forced.fixture.ts"
import { forcedWorld, heldForced } from "./pool-law-forced-start.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-start-unforce.sim.test.ts")

seeded("a new start of a held forced child that does not ask force unforces it: the month line holds it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const forced = yield* forcedWorld(seed)
    const held = yield* heldForced(forced)
    forced.follow.child = held.child
    yield* forced.world.prompt(forced.root, "Follow up the forced Go worker without force.")
    const followed = yield* forced.lineOf("follow up go")
    expect(followed).not.toHaveProperty("force")
    yield* forced.world.advance(MINUTE)
    // Its hold opens on the retry-after, but the month line holds it now: no turn of it runs.
    expect(yield* forced.afterHold(held.child, held.before, 90 * MINUTE)).not.toBe("ran")
  }))
