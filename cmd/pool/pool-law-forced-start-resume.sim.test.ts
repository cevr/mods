// The forced-start law across a hold, at the subagent tool: a forced child whose request a provider's retry-after held
// is the same run when the pool resumes it by itself, and over the Sabbath too (its resumed request rests until the
// rest ends, a restart in between): it still passes the month's and the week's even lines (owner, 2026-12-16: "the
// orchestrator can be the one that decides whether to hold the line or not").
import { Effect } from "effect"
import * as Go from "../../sim/go.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { HOUR, MINUTE, pastMonth } from "./pool-law-forced.fixture.ts"
import { forcedWorld, heldForced } from "./pool-law-forced-start.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-start-resume.sim.test.ts")

/** A Friday afternoon at Knowlton, an hour before sunset: the Sabbath begins within the hour a retry-after holds. */
const FRIDAY = Date.parse("2026-11-06T20:45:00Z")

seeded("a forced child a retry-after held resumes by itself still forced, past the month line", ({ seed, expect }) =>
  Effect.gen(function* () {
    const forced = yield* forcedWorld(seed)
    const held = yield* heldForced(forced)
    expect(yield* forced.afterHold(held.child, held.before, 3 * HOUR)).toBe("ran")
  }))

seeded("a forced child resumed into the Sabbath rests, a restart in the rest too, and then runs still forced", ({ seed, expect }) =>
  Effect.gen(function* () {
    const forced = yield* forcedWorld(seed, { start: FRIDAY })
    const held = yield* heldForced(forced)
    // Its hold ends inside the rest: nothing answers it there.
    expect(yield* forced.afterHold(held.child, held.before, 12 * HOUR, 30 * MINUTE)).toBe("idle")
    yield* forced.world.restart
    // The rest ends Saturday evening: the same run goes on past the month's even line.
    // Its 5-hour window has reset since by then: the meter reads it so, its month still past the line.
    pastMonth(forced.backend, Go.meter(5, forced.world.now() + 14 * HOUR), FRIDAY)
    expect(yield* forced.afterHold(held.child, held.before, 24 * HOUR, 15 * MINUTE)).toBe("ran")
  }))
