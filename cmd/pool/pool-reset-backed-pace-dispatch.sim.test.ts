// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// ── The dispatch authority at the provider's bytes ──
// The round-1 verifier's probes (round-1-receipts/adversarial.test.ts and
// ping.test.ts), kept here: each counts the `/v1/messages` requests with tools
// the fake provider actually received, never a pace answer alone. The rest are in
// pool-reset-backed-pace-probes.sim.test.ts, so each file stays within a simulated
// file's CPU budget (sim/seed.ts BUDGET_MS).

import { Effect, Option } from "effect"
import { claimEffect } from "../../tests/fake-anthropic.ts"
import { DAY, fable, fleet, fixture, HOUR, quota, readOf, refunds } from "./pool-reset-backed-pace.fixture.ts"
import * as World from "../../sim/world.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/pool/pool-reset-backed-pace-dispatch.sim.test.ts")

seeded("a fresh week sends beside spent and ahead-of-pace accounts, then holds at its own pace", ({ expect }) =>
  Effect.gen(function* () {
    const fresh = { ...quota(0, 0), sevenDay: { utilization: 0, resetAt: World.START + 7 * DAY } }
    const made = fixture({ spent: quota(1, 0), ahead: quota(0.94, 0), fresh }, refunds)
    const { world, session, pace, primary, claims } = yield* fleet(made)
    const id = yield* session("dynamic_week")
    expect(yield* pace(id)).toMatchObject({ ok: true, admission: "ordinary", eligible: ["fresh"] })
    yield* world.prompt(id, "start on the fresh weekly allowance")
    yield* world.advance(7_000)
    expect(primary().map((request) => request.account)).toEqual(["fresh"])
    made.reading.fresh = { ...fresh, sevenDay: { ...fresh.sevenDay, utilization: 0.06 } }
    yield* world.advance(7_000)
    expect(yield* pace(id)).toMatchObject({ ok: false, reasonCode: "even-line", eligible: [] })
    yield* world.prompt(id, "wait now that this week is ahead of its own pace")
    yield* world.advance(7_000)
    expect(primary().map((request) => request.account)).toEqual(["fresh"])
    expect(claims()).toEqual([])
  }),
)

seeded("a still-running directory observes the refund after the claiming directory closes, without a restart", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(1, 0.68) }, () => "reset", Option.some("a"))
    const { world, session, pace, primary, claims, closeClaimant } = yield* fleet(made, { anotherDirectory: true })
    const id = yield* session("surviving_directory")
    expect(yield* pace(id)).toMatchObject({ ok: false })
    yield* world.advance(20_000)
    expect(claims()).toEqual(["reset"])
    yield* closeClaimant
    made.reading["a"] = claimEffect(readOf(made, "a"), fable)
    yield* world.advance(60_000)
    yield* world.prompt(id, "use the claim the other directory left pending")
    yield* world.advance(1_000)
    const errors = world.messages(id).filter((message) => message.type === "error").map((message) => message.message)
    expect({ claims: claims(), sent: primary().map((request) => request.account) }, errors.join("; ")).toEqual({ claims: ["reset"], sent: ["a"] })
  }),
)

seeded("B1: two requests on one reading after a claim share one 4-point slot: one goes out, the other is held, a restart too", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(1, 0.68) }, refunds, Option.some("a"))
    const { world, session, pace, primary, claims } = yield* fleet(made)
    const one = yield* session("one")
    const two = yield* session("two")
    expect(yield* pace(one)).toMatchObject({ ok: false })
    yield* world.advance(20_000)
    expect(yield* pace(one)).toMatchObject({ ok: true, admission: "backed" })
    // Both on one virtual instant: the fake does not yet show either one's spend.
    yield* Effect.all([world.prompt(one, "one"), world.prompt(two, "two")], { concurrency: "unbounded" })
    yield* world.advance(200)
    expect({ claims: claims(), sent: primary().length }).toEqual({ claims: ["reset"], sent: 1 })
    // The reservation is kept with the claim: a new process reads it, and the slot stays spent.
    yield* world.restart
    yield* world.prompt(two, "after the restart")
    yield* world.advance(200)
    expect(primary()).toHaveLength(1)
  }),
)

seeded("B2: a cached login never spends another login's refund; the request goes out on the login whose claim gave room", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: { ...quota(0.75, 0.68), fiveHour: { utilization: 1, resetAt: World.START + 3 * HOUR } }, b: quota(0.2, 0) }, refunds)
    const { world, session, pace, primary, claims } = yield* fleet(made)
    const id = yield* session("cache_account")
    yield* world.prompt(id, "warm b only")
    yield* world.advance(7_000)
    expect(primary().map((request) => request.account)).toEqual(["b"])
    made.reading["a"] = quota(1, 0.68)
    made.reading["b"] = { ...quota(0.58, 0), fiveHour: { utilization: 1, resetAt: World.START + 3 * HOUR } }
    made.credit = Option.some("a")
    yield* world.advance(7_000)
    yield* pace(id)
    yield* world.advance(20_000)
    made.reading["b"] = quota(0.58, 0)
    yield* world.advance(7_000)
    yield* world.prompt(id, "resume on the login that has room")
    yield* world.advance(7_000)
    expect({ claims: claims(), primary: primary().map((request) => request.account) }).toEqual({ claims: ["reset"], primary: ["b", "a"] })
  }),
)
