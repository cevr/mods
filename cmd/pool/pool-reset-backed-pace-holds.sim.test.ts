// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The readings of pool-reset-backed-pace-readings.sim.test.ts that are no evidence of room, in a file of their own so
// each keeps well inside a simulated file's CPU.
import { Effect } from "effect"
import { DAY, decodePace, fleet, fixture, HOUR, POOL, quota, refunds, WORK } from "./pool-reset-backed-pace.fixture.ts"
import * as World from "../../sim/world.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/pool/pool-reset-backed-pace-holds.sim.test.ts")

// ── Readings that are no evidence of room ──
// A week whose reset time no week can have, or a model's own window that is
// absent or stale, holds the request with a reason and a time to ask again;
// a fresh, valid reading lets it go.

seeded("R3: a fresh week whose reset is more than a week away holds the request, and a valid reading admits it", ({ expect }) =>
  Effect.gen(function* () {
    const invalid = { ...quota(0.2, 0), sevenDay: { utilization: 0.2, resetAt: World.START + 9 * DAY } }
    const made = fixture({ a: invalid }, refunds)
    const { world, session, primary } = yield* fleet(made)
    const id = yield* session("invalid_week")
    const dispatch = decodePace(yield* world.rpc(POOL, "pace", { providerID: "anthropic", model: "claude-opus-5-5", dispatch: true }))
    expect(dispatch).toMatchObject({ ok: false, eligible: [] })
    expect(dispatch.reason).toContain("reset")
    expect(dispatch.retryAt).toBeGreaterThan(World.START)
    yield* world.prompt(id, "an invalid week is no room")
    yield* world.advance(10_000)
    expect(primary()).toHaveLength(0)
    made.reading["a"] = quota(0.2, 0)
    yield* world.advance(20_000)
    yield* world.prompt(id, "a valid week")
    yield* world.until(() => primary().length > 0, HOUR)
    expect(primary().map((request) => request.account)).toEqual(["a"])
  }),
)

seeded("R3: a Fable request is held on a login whose reading has no Fable window, then goes out once one is read", ({ expect }) =>
  Effect.gen(function* () {
    const { fable: _absent, ...noFable } = quota(0.2, 0)
    const made = fixture({ a: { ...quota(0.2, 0.5), fiveHour: { utilization: 1, resetAt: World.START + 3 * HOUR } }, b: noFable }, refunds)
    const { world, session, primary } = yield* fleet(made, { model: "claude-fable-5-2" })
    const id = yield* session("absent_fable")
    const dispatch = decodePace(yield* world.rpc(POOL, "pace", { providerID: "anthropic", model: "claude-fable-5-2", dispatch: true }))
    expect(dispatch).toMatchObject({ ok: false, eligible: [] })
    expect(dispatch.reason).toContain("Fable")
    expect(dispatch.retryAt).toBeGreaterThan(World.START)
    yield* world.prompt(id, "no Fable reading is no Fable room")
    yield* world.advance(10_000)
    expect(primary()).toHaveLength(0)
    made.reading["b"] = quota(0.2, 0.2)
    yield* world.advance(20_000)
    yield* world.prompt(id, "Fable read")
    yield* world.until(() => primary().length > 0, HOUR)
    expect(primary().map((request) => [request.account, request.model])).toEqual([["b", "claude-fable-5-2"]])
  }),
)

seeded("R3: a Fable request is held while its Fable window is a stale carried-over reading, though the week is fresh", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(0.2, 0.5) }, refunds)
    const { world, primary } = yield* fleet(made, { sweepMinutes: 1 })
    const opus = yield* world.session(WORK, { id: "ses_stale_opus" })
    const fableSession = yield* world.session(WORK, { id: "ses_stale_fable", model: { providerID: "anthropic", id: "claude-fable-5-2" } })
    yield* world.prompt(opus, "read once")
    yield* world.advance(8_000)
    expect(primary()).toHaveLength(1)
    // The usage endpoint fails from here; Opus answers keep the week fresh through their headers, which carry no Fable window.
    made.unavailable = true
    for (const step of [1, 2, 3, 4]) {
      yield* world.advance(10 * 60_000)
      yield* world.prompt(opus, `keep the week fresh ${step}`)
      yield* world.advance(8_000)
    }
    expect(primary()).toHaveLength(5)
    const dispatch = decodePace(yield* world.rpc(POOL, "pace", { providerID: "anthropic", model: "claude-fable-5-2", dispatch: true }))
    expect(dispatch).toMatchObject({ ok: false, eligible: [] })
    expect(dispatch.reason).toContain("Fable")
    yield* world.prompt(fableSession, "a 40-minute-old Fable window is no Fable room")
    yield* world.advance(10_000)
    expect(primary().filter((request) => request.model === "claude-fable-5-2")).toHaveLength(0)
    made.unavailable = false
    yield* world.advance(65_000)
    yield* world.prompt(fableSession, "Fable read again")
    yield* world.until(() => primary().some((request) => request.model === "claude-fable-5-2"), HOUR)
    expect(primary().filter((request) => request.model === "claude-fable-5-2").map((request) => request.account)).toEqual(["a"])
  }),
)
