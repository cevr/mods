// The forced-start law across a hold: the force belongs to its child's run until that run hands back, is stopped or
// its session is removed (owner, 2026-12-16: "the orchestrator can be the one that decides whether to hold the line or
// not"). A forced run whose request a hold the force never passes ends its turn on (the 5-hour line, a provider's
// retry-after) is the same run when the pool resumes it by itself, across a restart too: it still passes the month's and
// the week's even lines. A new start of it that did not ask force (orchestrate tells the pool: `forceRun` with
// `force: false`) unforces it; a removed session's run is gone; a sibling is never forced by it.
import { Effect } from "effect"
import * as Go from "../../sim/go.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { goWorld, HOUR, MINUTE, pastMonth } from "./pool-law-forced.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-resume.sim.test.ts")

/** Past the meter's freshness (a reading under 10 minutes old serves), so the next request reads the meters again. */
const STALE = 11 * MINUTE

/** A forced child whose first request the 5-hour line holds (its window resets in an hour): the turn ends on the pool's hold. */
const heldShort = (go: Effect.Success<ReturnType<typeof goWorld>>) => Effect.gen(function* () {
  yield* go.world.advance(STALE)
  pastMonth(go.backend, Go.meter(97, go.world.now() + HOUR))
  const child = yield* go.child()
  yield* go.forceRun(child)
  const turn = yield* go.turn(child)
  // The window resets in its hour: the meter reads low again then.
  pastMonth(go.backend, Go.meter(5, go.world.now() + 6 * HOUR))
  return { child, turn }
})

seeded("a forced run the 5-hour line held resumes by itself still forced, a restart in the hold too; its hand-back ends the force", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    const held = yield* heldShort(go)
    expect(held.turn).toBe("held")
    expect(go.forcedRuns()).toEqual([held.child])
    // The hold opens by itself: the same run resumes past the month's even line.
    expect(yield* go.resumed(held.child, 3 * HOUR)).toBe("ran")
    // It handed back: the force ended with its run, and its next round is held on the month line as any other.
    expect(go.forcedRuns()).toEqual([])
    yield* go.world.advance(STALE)
    expect(yield* go.turn(held.child)).toBe("held")
    // A restart during the hold keeps the run's force.
    const again = yield* heldShort(go)
    expect(again.turn).toBe("held")
    yield* go.world.restart
    expect(yield* go.resumed(again.child, 3 * HOUR)).toBe("ran")
  }))

seeded("a forced run a provider's retry-after held resumes by itself still forced; a sibling held beside it stays held", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    go.refusing.on = true
    const child = yield* go.child()
    yield* go.forceRun(child)
    expect(yield* go.turn(child)).not.toBe("ran")
    go.refusing.on = false
    expect(go.forcedRuns()).toEqual([child])
    expect(yield* go.resumed(child, 3 * HOUR)).toBe("ran")
    // A sibling of the same parent, never forced, is held on the month line all along.
    yield* go.world.advance(STALE)
    expect(yield* go.turn(yield* go.child())).toBe("held")
  }))

seeded("a new start without force unforces a held run, and a removed session's forced run is gone", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    const unforced = yield* heldShort(go)
    const removed = yield* heldShort(go)
    expect(go.forcedRuns().toSorted()).toEqual([unforced.child, removed.child].toSorted())
    // The orchestrator starts the held child again without force: its run is paced as any other from now.
    yield* go.unforce(unforced.child)
    // The owner removes the other: its forced run goes with it.
    yield* go.world.remove(removed.child)
    expect(go.forcedRuns()).toEqual([])
    // Its hold opens on the 5-hour line, but the month line still holds it: nothing resumes it.
    expect(yield* go.resumed(unforced.child, 3 * HOUR)).not.toBe("ran")
  }))
