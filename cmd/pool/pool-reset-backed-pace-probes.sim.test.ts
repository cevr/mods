// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// ── The dispatch authority at the provider's bytes, part two ──
// The rest of the round-1 verifier's probes (pool-reset-backed-pace-dispatch.sim.test.ts
// holds the first): a login never measured or failing its reads, an answer already
// redeemed, a claim reopened, two hosts and one refund, a spent Fable cache. Each
// counts the `/v1/messages` requests with tools the fake provider actually received,
// never a pace answer alone. Split from that file so each stays within a simulated
// file's CPU budget (sim/seed.ts BUDGET_MS): together they took 92-99% of it.

import { Effect, Option } from "effect"
import { claimEffect } from "../../tests/fake-anthropic.ts"
import { fable, fleet, fixture, quota, readOf, refunds } from "./pool-reset-backed-pace.fixture.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/pool/pool-reset-backed-pace-probes.sim.test.ts")

seeded("B3: a managed login never measured sends nothing; an idle measured login whose usage endpoint fails sends once as unmeasured, then obeys its response headers", ({ expect }) =>
  Effect.gen(function* () {
    const missing = fixture({ a: quota(0.2, 0) }, refunds)
    missing.unavailable = true
    const cold = yield* fleet(missing)
    const first = yield* cold.session("missing")
    expect(yield* cold.pace(first)).toMatchObject({ ok: false, measured: false, reasonCode: "usage-unread" })
    yield* cold.world.prompt(first, "unmeasured")
    yield* cold.world.advance(10_000)
    expect(cold.primary()).toHaveLength(0)

    const stale = fixture({ a: quota(0.2, 0) }, refunds)
    const warm = yield* fleet(stale, { sweepMinutes: 1 })
    const second = yield* warm.session("stale")
    yield* warm.world.prompt(second, "fresh positive control")
    yield* warm.world.advance(8_000)
    expect(warm.primary()).toHaveLength(1)
    stale.reading["a"] = quota(0.85, 0)
    stale.unavailable = true
    yield* warm.world.advance(31 * 60_000)
    // E1 (option a): after one bounded failed read, the already-measured login sends as unmeasured;
    // its response headers report the 85% week and hold the next prompt at the even line.
    expect(yield* warm.pace(second)).toMatchObject({ ok: true, measured: false, eligible: ["a"] })
    yield* warm.world.prompt(second, "stale cached continuation")
    yield* warm.world.advance(10_000)
    expect(warm.primary()).toHaveLength(2)
    expect(yield* warm.pace(second)).toMatchObject({ ok: false, measured: true, reasonCode: "even-line" })
    yield* warm.world.prompt(second, "held once response headers restore the over-line week")
    yield* warm.world.advance(10_000)
    expect(warm.primary()).toHaveLength(2)
  }),
)

seeded("B4: an already-redeemed answer while another actor's refund shows sends nothing", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(1, 0.68) }, (self, account) => (refunds(self, account), "already_used"), Option.some("a"))
    const { world, session, pace, primary, claims } = yield* fleet(made)
    const id = yield* session("redeemed")
    yield* pace(id)
    yield* world.advance(20_000)
    expect(yield* pace(id)).toMatchObject({ ok: false })
    yield* world.prompt(id, "must not spend somebody else's refund")
    yield* world.advance(200)
    expect({ claims: claims(), sent: primary().length }).toEqual({ claims: ["already_used"], sent: 0 })
  }),
)

seeded("M1: a claim that went through with its reading after it unread reopens on the first fresh reading, never sending the claim again", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture(
      { a: quota(1, 0.68) },
      (self) => {
        self.unavailable = true
        return "reset"
      },
      Option.some("a"),
    )
    const { world, session, pace, primary, claims } = yield* fleet(made)
    const id = yield* session("delayed")
    yield* pace(id)
    yield* world.advance(20_000)
    expect(claims()).toEqual(["reset"])
    yield* world.prompt(id, "claim effect not yet observed")
    yield* world.advance(200)
    expect(primary()).toHaveLength(0)
    made.reading["a"] = claimEffect(readOf(made, "a"), fable)
    made.unavailable = false
    yield* world.advance(20_000)
    expect(yield* pace(id)).toMatchObject({ ok: true, admission: "backed" })
    yield* world.prompt(id, "verified delayed refund")
    yield* world.advance(200)
    expect({ claims: claims(), sent: primary().length }).toEqual({ claims: ["reset"], sent: 1 })
  }),
)

seeded("two hosts, one refund: only the claim's host spends its room, at the same instant as the other host's dispatch", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(1, 0.68) }, refunds, Option.some("a"))
    const owner = yield* fleet(made)
    const ownerID = yield* owner.session("owner")
    yield* owner.pace(ownerID)
    yield* owner.world.advance(20_000)
    const peer = yield* fleet(made, { beside: owner.world })
    const peerID = yield* peer.session("peer")
    const views = [(yield* owner.pace(ownerID)).ok, (yield* peer.pace(peerID)).ok]
    yield* Effect.all([owner.world.prompt(ownerID, "owner dispatch"), peer.world.prompt(peerID, "peer dispatch")], { concurrency: "unbounded" })
    yield* owner.world.advance(200)
    expect({ views, counts: [owner.primary().length, peer.primary().length], outcomes: [owner.claims(), peer.claims()] }).toEqual({
      views: [true, false],
      counts: [1, 0],
      outcomes: [["reset"], []],
    })
  }),
)

seeded("a 100%-spent Fable cache rotates to a fresh Fable login (good placement kept)", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(0.2, 0.2), b: quota(0.2, 1) }, refunds)
    const { world, session, primary } = yield* fleet(made, { model: "claude-fable-5-2" })
    const id = yield* session("fable_model")
    yield* world.prompt(id, "warm a")
    yield* world.advance(7_000)
    made.reading["a"] = quota(0.2, 1)
    made.reading["b"] = quota(0.2, 0.2)
    yield* world.advance(7_000)
    yield* world.prompt(id, "rotate this Fable")
    yield* world.advance(200)
    expect(primary().map((request) => [request.account, request.model])).toEqual([
      ["a", "claude-fable-5-2"],
      ["b", "claude-fable-5-2"],
    ])
  }),
)
