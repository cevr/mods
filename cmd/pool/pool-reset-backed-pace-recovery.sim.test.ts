// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Split with pool-reset-backed-pace-readings.sim.test.ts and pool-reset-backed-pace-unchanged.sim.test.ts so each file keeps its CPU budget.
import { Effect, Option } from "effect"
import { claimEffect } from "../../tests/fake-anthropic.ts"
import { boot, DAY, fable, fleet, fixture, HOUR, quota, readOf } from "./pool-reset-backed-pace.fixture.ts"
import * as World from "../../sim/world.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/pool/pool-reset-backed-pace-recovery.sim.test.ts")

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
