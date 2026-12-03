// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
import { Effect, Option } from "effect"
import { claimEffect, type FakeClaimResult } from "../../tests/fake-anthropic.ts"
import { boot, DAY, fable, fleet, fixture, HOUR, quota, readOf, refunds, ULTRA, type Fixture } from "./pool-reset-backed-pace.fixture.ts"
import * as World from "../../sim/world.ts"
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

seeded("R3: a claim whose recovery shows only past its observation interval gives no room; a natural rollover still does", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture(
      { a: quota(1, 0.68) },
      () => "reset",
      Option.some("a"),
    )
    // Exercise repeated reads across 45 minutes without polling every six seconds.
    const { world, session, pace, primary, claims } = yield* fleet(made, { sweepMinutes: 1 })
    const id = yield* session("late")
    yield* pace(id)
    yield* world.advance(20_000)
    expect(claims()).toEqual(["reset"])
    // Unchanged past the interval, then lower: no longer attributable to the claim.
    yield* world.advance(45 * 60_000)
    made.reading["a"] = claimEffect(readOf(made, "a"), fable)
    yield* world.advance(65_000)
    expect(yield* pace(id)).toMatchObject({ ok: false, measured: true })
    yield* world.prompt(id, "a late reduction is not the claim's room")
    yield* world.advance(200)
    expect(primary()).toHaveLength(0)
    // The week rolls over: ordinary room, with no claim.
    made.reading["a"] = { ...quota(0.02, 0), sevenDay: { utilization: 0.02, resetAt: World.START + 6 * DAY } }
    yield* world.advance(65_000)
    expect(yield* pace(id)).toMatchObject({ ok: true, admission: "ordinary" })
    yield* world.prompt(id, "the week reset")
    yield* world.advance(200)
    expect({ claims: claims(), sent: primary().length }).toEqual({ claims: ["reset"], sent: 1 })
  }),
)

seeded("a natural weekly reset reopens a held request with no claim", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session, setQuota } = yield* boot(seed, quota(0.75, 0.08))
    const primary = () => world.provider().received().filter((request) => request.path === "/v1/messages" && request.tools > 0)
    yield* world.prompt(session, "Held at the line.")
    yield* world.advance(10_000)
    expect(primary()).toHaveLength(0)
    // The week rolls over: a fresh period, 2% used, its reset within the week ahead (a reset further off is no valid week).
    setQuota({ ...quota(0.02, 0), sevenDay: { utilization: 0.02, resetAt: World.START + 6 * DAY } })
    yield* world.advance(7_000)
    yield* world.prompt(session, "The week reset.")
    yield* world.until(() => primary().length > 0, HOUR)
    expect(primary().map((request) => request.account)).toEqual(["fixture"])
    expect(world.provider().claims()).toHaveLength(0)
  }),
)
