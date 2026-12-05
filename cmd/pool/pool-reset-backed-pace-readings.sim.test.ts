// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Split with pool-reset-backed-pace-recovery.sim.test.ts so each file keeps its CPU budget.
import { Effect, Option } from "effect"
import { claimEffect, type FakeClaimResult } from "../../tests/fake-anthropic.ts"
import { fable, fleet, fixture, HOUR, quota, readOf, refunds, ULTRA, type Fixture } from "./pool-reset-backed-pace.fixture.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/pool/pool-reset-backed-pace-readings.sim.test.ts")

seeded("a weekly-only account spends its observed reset recovery on an Opus request", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(1, 0.68) }, refunds, Option.some("a"))
    made.layouts.a = ULTRA
    const { world, session, pace, primary, claims } = yield* fleet(made)
    const id = yield* session("weekly_only")
    yield* pace(id)
    yield* world.advance(20_000)
    expect(claims()).toEqual(["reset"])
    expect(yield* pace(id)).toMatchObject({ ok: true, measured: true, admission: "backed", eligible: ["a"] })
    yield* world.prompt(id, "use the weekly quota the reset gave back")
    yield* world.until(() => primary().length > 0, HOUR)
    expect(primary().map((request) => [request.account, request.model])).toEqual([["a", "claude-opus-5-5"]])
  }),
)

seeded("weekly-only Fable requests continue through response headers that omit the removed limit", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(0.2, 0.1) }, refunds)
    made.layouts.a = ULTRA
    const { world, session, primary } = yield* fleet(made, { model: "claude-fable-5-2", sweepMinutes: 0 })
    const id = yield* session("weekly_only_fable")
    yield* world.prompt(id, "start on a weekly-only account")
    yield* world.until(() => primary().length === 1, HOUR)
    yield* world.advance(200)
    yield* world.prompt(id, "continue after headers that carry no five-hour window")
    yield* world.until(() => primary().length === 2, HOUR)
    expect(primary().map((request) => [request.account, request.model])).toEqual([["a", "claude-fable-5-2"], ["a", "claude-fable-5-2"]])
  }),
)

// ── A claim the provider's reporting has not caught up with ──
// The claim went through (`reset`) and the reading right after it is fresh but
// unchanged. The claim stays pending, within its bounded observation interval,
// and a quiet reading neither ends it nor sends a second claim of a grant the
// provider still lists.

/** The claim goes through, and the provider's readings do not show it yet; the grant stays listed, as if it held more resets. */
const lags = (made: Fixture): FakeClaimResult => {
  made.used = false
  return "reset"
}

seeded("R3: a claim read unchanged right after it stays pending, sends no request and no second claim, and a timely recovery admits", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(1, 0.68) }, lags, Option.some("a"))
    const { world, session, pace, primary, claims } = yield* fleet(made)
    const id = yield* session("lagging")
    expect(yield* pace(id)).toMatchObject({ ok: false })
    yield* world.advance(20_000)
    expect(claims()).toEqual(["reset"])
    // The readings after it (the settle's own and the sweeps') show the week unchanged: no room, nothing goes out.
    yield* world.advance(60_000)
    expect(yield* pace(id)).toMatchObject({ ok: false, measured: true })
    yield* world.prompt(id, "the claim's effect is not reported yet")
    yield* world.advance(200)
    expect(primary()).toHaveLength(0)
    // Still within its observation interval, more readings and asks claim nothing more.
    yield* world.advance(3 * 60_000)
    expect(yield* pace(id)).toMatchObject({ ok: false })
    yield* world.advance(60_000)
    expect(claims()).toEqual(["reset"])
    // The provider catches up: a same-period reading shows the week given back, the claim's own recovery.
    made.reading["a"] = claimEffect(readOf(made, "a"), fable)
    made.used = true
    yield* world.advance(20_000)
    expect(yield* pace(id)).toMatchObject({ ok: true, measured: true, admission: "backed" })
    yield* world.prompt(id, "the recovery is observed")
    yield* world.advance(200)
    expect({ claims: claims(), sent: primary().length }).toEqual({ claims: ["reset"], sent: 1 })
  }),
)
