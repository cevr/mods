import { Clock, Context, Effect, Fiber, Layer, Match, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { PoolId } from "../account-pool.ts"
import * as Model from "../model.ts"
import * as Lease from "../lease.ts"
import { lineOf } from "../weekly-pace.ts"
import { Peers, PeerUnreachable } from "../service.ts"
import { asked, silentPeerWorld, sshThird, throughPoolPace } from "./launch-world.fixture.ts"
import * as PoolPaceLive from "../../orchestrate/opencode/pool-pace.ts"
import { PoolPace } from "../../orchestrate/service.ts"
import * as Fleet from "./fleet.ts"
import * as Ledger from "./ledger.ts"
import * as Logins from "./logins.ts"
import * as Owner from "./owner.ts"
import * as Quota from "./quota.ts"
import * as Resets from "./resets.ts"

const NOW = Date.parse("2026-11-25T19:00:00Z")
const HOUR = 3_600_000
const WEEK = 7 * 24 * 3_600_000
// Ten points under the spend-evenly line at NOW (over the week's working time, working-time.ts): room for one 5% worker, not three.
const USED = lineOf(NOW + WEEK / 2, NOW) - 0.1
const ANTHROPIC = PoolId.make("anthropic")

it.effect("Mac and Workbox negotiate one remaining launch slot, including restart and idempotent retry", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const pools = new Map<string, Model.Pool["Service"]>()
  const down = new Set<string>()
  const legacy = new Set<string>()
  const states = new Map<string, Map<string, Schema.Json>>()
  const boot = (host: string, peer: string) => Effect.gen(function* () {
    const entries = Option.getOrElse(Option.fromNullishOr(states.get(host)), () => new Map<string, Schema.Json>())
    states.set(host, entries)
    const other = () => Option.filter(Option.fromNullishOr(pools.get(peer)), () => !down.has(peer))
    const unreachable = () => new PeerUnreachable({ peer, message: "offline" })
    const network = Layer.succeed(Peers, Peers.of({
      names: [peer],
      report: () => Option.match(other(), {
        onNone: () => Effect.fail(unreachable()),
        onSome: (pool) => pool.report.pipe(Effect.map((report) => {
          if (legacy.has(peer)) { const { launchProtocol: _version, ...old } = report; return old }
          return report
        })),
      }),
      lease: (_peer, message) => Option.match(other(), { onNone: () => Effect.fail(unreachable()), onSome: (pool) => pool.lease(message) }),
      push: () => Effect.fail(unreachable()),
    }))
    const externals = Layer.mergeAll(
      network, Layer.succeed(Lease.Leases, Lease.make({ quietMs: 0 })),
      Logins.layer({ connections: new Map([[ANTHROPIC, [{ type: "credential", method: "oauth", id: "a", label: "Claude" }]]]), marks: [] }),
      Quota.layer(new Map([[ANTHROPIC, new Map([["a", { at: NOW, windows: [{ name: "5h", utilization: 0.1, resetAt: NOW + 3_600_000 }, { name: "7d", utilization: 0.044, resetAt: NOW + WEEK }] }]])]]), new Map()),
      Ledger.layer(), Fleet.layer(entries), Resets.layer(), Owner.layer(Owner.empty()),
    )
    const services = yield* Layer.build(Model.layer({ cacheLifeMs: HOUR, providers: { anthropic: ANTHROPIC }, fleet: { ...Model.DEFAULT_FLEET, host } }).pipe(Layer.provide(externals)))
    const pool = Context.get(services, Model.Pool)
    pools.set(host, pool)
    return pool
  })
  const mac = yield* boot("mac", "workbox")
  const workbox = yield* boot("workbox", "mac")
  const launch = (pool: Model.Pool["Service"], launchID: string) => pool.reserveLaunch({ providerID: "anthropic", model: "claude-opus-5-5", sessionID: "parent", launchID })
  const replies = yield* Effect.all([launch(mac, "mac-one"), launch(workbox, "workbox-one")], { concurrency: 2 })
  expect(replies.filter((answer) => answer.ok)).toHaveLength(1)
  const reports = yield* Effect.all([mac.report, workbox.report])
  expect(reports.flatMap((report) => report.starts)).toHaveLength(1)
  // Neither the quota endpoint nor a process restart has yet observed the admitted worker's spend.
  const restarted = yield* boot("mac", "workbox")
  expect((yield* launch(restarted, "another")).ok).toBe(false)
  expect((yield* launch(workbox, "another")).ok).toBe(false)
  for (const report of reports) for (const start of report.starts) {
    const pool = Option.getOrThrow(Option.fromNullishOr(pools.get(report.host)))
    const originalID = Option.getOrThrow(Option.fromUndefinedOr(start.id)).slice(`${report.host}:`.length)
    expect((yield* launch(pool, originalID)).ok).toBe(true)
  }
  const macWon = reports.some((report) => report.host === "mac" && report.starts.length > 0)
  down.add("workbox")
  const offline = yield* launch(restarted, "offline")
  // A silent peer never holds the launch with fleet-unavailable: this host decides on its own reservation.
  if (!offline.ok) expect(offline.reasonCode).not.toBe("fleet-unavailable")
  if (macWon) expect(offline).toMatchObject({ ok: false, reasonCode: "even-line" })
  else expect(offline).toMatchObject({ ok: true, reason: expect.stringContaining("launch agreement skipped workbox: offline") })
  down.clear()
  legacy.add("workbox")
  // Past SILENT_PEER_MS the peer is asked again; its legacy report holds the launch with fleet-unavailable.
  yield* TestClock.adjust(`${Model.SILENT_PEER_MS} millis`)
  expect(yield* launch(restarted, "old-peer")).toMatchObject({ ok: false, reasonCode: "fleet-unavailable" })
  // Existing owner messages do not require this worker agreement.
  expect(yield* restarted.place({ providerID: "anthropic", sessionID: "parent", kind: "primary", model: "claude-opus-5-5", priority: true })).toMatchObject({ credentialID: "a" })
}).pipe(Effect.scoped))

// A host that does not pace a provider still reports the workers it launches on it: a peer that paces that provider on
// the same accounts (`paced`) counts them, once, before any reading shows their spend (launch-admission.md).
const unpacedWorld = Effect.gen(function* () {
  const pools = new Map<string, Model.Pool["Service"]>()
  const stores = new Map<string, Map<string, Schema.Json>>()
  const boot = (host: string, peer: Option.Option<string>, config: Omit<Model.Config, "cacheLifeMs">) => Effect.gen(function* () {
    // A restart keeps the host's storage: the same map under a new layer.
    const entries = Option.getOrElse(Option.fromNullishOr(stores.get(host)), () => new Map<string, Schema.Json>())
    stores.set(host, entries)
    const unreachable = (name: string) => new PeerUnreachable({ peer: name, message: "offline" })
    const other = (name: string) => Option.match(Option.fromNullishOr(pools.get(name)), { onNone: () => Effect.fail(unreachable(name)), onSome: Effect.succeed })
    const network = Layer.succeed(Peers, Peers.of({
      names: Option.toArray(peer),
      report: (name) => Effect.flatMap(other(name), (pool) => pool.report),
      lease: (name, message) => Effect.flatMap(other(name), (pool) => pool.lease(message)),
      push: (name) => Effect.fail(unreachable(name)),
    }))
    const externals = Layer.mergeAll(
      network, Layer.succeed(Lease.Leases, Lease.make({ quietMs: 0 })),
      Logins.layer({ connections: new Map([[ANTHROPIC, [{ type: "credential", method: "oauth", id: "a", label: "Claude" }]]]), marks: [] }),
      Quota.layer(new Map([[ANTHROPIC, new Map([["a", { at: NOW, windows: [{ name: "5h", utilization: 0.1, resetAt: NOW + HOUR }, { name: "7d", utilization: USED, resetAt: NOW + WEEK / 2 }] }]])]]), new Map()),
      Ledger.layer(), Fleet.layer(entries), Resets.layer(), Owner.layer(Owner.empty()),
    )
    const services = yield* Layer.build(Model.layer({ cacheLifeMs: HOUR, ...config }).pipe(Layer.provide(externals)))
    const pool = Context.get(services, Model.Pool)
    pools.set(host, pool)
    return pool
  })
  // Host A paces nothing: its scripted provider spends the accounts host B paces.
  const bootA = boot("a", Option.none(), { providers: {}, fleet: { ...Model.DEFAULT_FLEET, host: "a" } })
  const b = yield* boot("b", Option.some("a"), { providers: {}, paced: { sim: ANTHROPIC }, fleet: { ...Model.DEFAULT_FLEET, host: "b", startCost: 0.05 } })
  const launch = (pool: Model.Pool["Service"], launchID: string) => pool.reserveLaunch({ providerID: "sim", model: "sim-model", sessionID: "parent", launchID })
  return { bootA, b, launch }
})

it.effect("a launch on a provider this host does not pace is reserved for the peer that paces it, once", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const { bootA, b, launch } = yield* unpacedWorld
  const a = yield* bootA
  // On its readings alone B has room for one more worker: USED plus its own 5% stays under the line.
  expect(yield* b.pace("sim", "sim-model")).toMatchObject({ ok: true, measured: true })
  for (const launchID of ["first", "second", "first"]) expect(yield* launch(a, launchID)).toMatchObject({ ok: true, measured: false })
  const starts = (yield* a.report).starts
  // Not priced here (A has no reading of the accounts), and typed so: each reader counts it at its own launch estimate.
  expect(starts).toEqual([
    { id: "a:first", providerID: "sim", model: "sim-model", unpaced: true, at: NOW },
    { id: "a:second", providerID: "sim", model: "sim-model", unpaced: true, at: NOW },
  ])
  expect(yield* a.fleet).toMatchObject({ host: "a", starts: 2 })
  // B's next worker is held by A's two: USED, plus B's 5% estimate each over one account and its own 5%, past the line.
  const held = yield* b.reserveLaunch({ providerID: "sim", model: "sim-model", sessionID: "parent", launchID: "third" })
  expect(held).toMatchObject({ ok: false, measured: true })
  expect(held.reason).toContain("plus 10.0% of the week counted for 2 agents started in the last 10 min")
  // They settle as any start does: after the settle time neither host counts them, and B's worker goes.
  yield* TestClock.adjust(Model.DEFAULT_FLEET.settleMs)
  yield* b.poll
  expect(yield* a.fleet).toMatchObject({ starts: 0 })
  expect(yield* b.fleet).toMatchObject({ peers: [{ name: "a", starts: 0 }] })
  expect(yield* b.reserveLaunch({ providerID: "sim", model: "sim-model", sessionID: "parent", launchID: "fourth" })).toMatchObject({ ok: true, measured: true })
}).pipe(Effect.scoped))

/** A seeded generator: the same seed, the same sequence. */
const generator = (seed: number) => {
  const state = { value: Math.max((seed * 2654435761) >>> 0, 1) }
  return () => {
    state.value ^= state.value << 13
    state.value ^= state.value >>> 17
    state.value ^= state.value << 5
    return (state.value >>> 0) / 4294967296
  }
}

// Property: whatever mix of retries, new launches, restarts of the launching host and reads by its peer, the peer counts
// each distinct unpaced launch exactly once.
it.effect("an unpaced launch counts once on the peer across retries, restarts and repeated reads", () => Effect.gen(function* () {
  for (const seed of Array.from({ length: 30 }, (_, index) => index + 1)) {
    yield* TestClock.setTime(NOW)
    const random = generator(seed)
    const { bootA, b, launch } = yield* unpacedWorld
    const host = { a: yield* bootA }
    const launched = new Set<string>()
    for (const _step of Array.from({ length: 12 })) {
      yield* TestClock.adjust(Model.DEFAULT_FLEET.pollMs)
      const roll = random()
      if (roll < 0.6) {
        const launchID = `w${Math.floor(random() * 4)}`
        launched.add(launchID)
        expect(yield* launch(host.a, launchID)).toMatchObject({ ok: true, measured: false })
      } else if (roll < 0.8) host.a = yield* bootA
      else yield* b.poll
    }
    yield* TestClock.adjust(Model.DEFAULT_FLEET.pollMs)
    yield* b.poll
    const ids = (yield* host.a.report).starts.map((start) => start.id)
    expect({ seed, ids: ids.toSorted() }).toEqual({ seed, ids: [...launched].map((id) => `a:${id}`).toSorted() })
    expect({ seed, fleet: yield* b.fleet }).toMatchObject({ seed, fleet: { peers: [{ name: "a", starts: launched.size }] } })
    const quoted = (yield* b.pace("sim", "sim-model")).reason
    if (launched.size > 0) expect({ seed, quoted }).toMatchObject({ seed, quoted: expect.stringContaining(`counted for ${launched.size} agent`) })
  }
}).pipe(Effect.scoped))


// Law: a silent peer never holds an Anthropic or OpenAI start past 30 s of simulated time; each names the skipped
// peer and a burst pays one wait (SILENT_PEER_MS). Refusing, legacy and clock-skewed peers still hold as before.
it.effect("Anthropic and OpenAI starts pass a silent peer within 30 s, pay one wait per burst, and still hold on refuses, legacy and skewed", () => Effect.gen(function* () {
  for (const [providerID, model] of [["anthropic", "claude-opus-5-5"], ["openai", "gpt-6.1-sol"]] as const) {
    yield* TestClock.setTime(NOW)
    const launch = yield* silentPeerWorld("hangs")
    const timed = (id: string) => Effect.gen(function* () {
      const began = yield* Clock.currentTimeMillis
      const answer = yield* launch(providerID, model, id)
      return { id, answer, ms: (yield* Clock.currentTimeMillis) - began }
    })
    const burst = yield* Effect.forkChild(Effect.forEach(["w1", "w2", "w3", "w4"], timed, { concurrency: "unbounded" }))
    yield* TestClock.adjust("30 seconds")
    const answers = yield* Fiber.join(burst)
    const first = Option.getOrThrow(Option.fromUndefinedOr(answers[0]))
    expect(first.answer).toMatchObject({ ok: true })
    expect(first.answer.reason).toContain("launch agreement skipped third: no answer in 10s")
    expect(first.ms).toBe(10_000)
    expect(Math.max(...answers.map((each) => each.ms))).toBeLessThanOrEqual(30_000)
    expect(answers.filter((each) => !each.answer.ok && each.answer.reasonCode === "fleet-unavailable")).toEqual([])
    expect(asked.third).toBe(1)

    // Within SILENT_PEER_MS a follow-up start pays no wait and asks the silent peer no more.
    const soon = yield* Effect.forkChild(timed("w5"))
    yield* TestClock.adjust("1 second")
    const fifth = yield* Fiber.join(soon)
    expect(fifth.ms).toBe(0)
    expect(asked.third).toBe(1)

    // Past SILENT_PEER_MS the peer is asked again.
    yield* TestClock.adjust(`${Model.SILENT_PEER_MS} millis`)
    const later = yield* Effect.forkChild(timed("w6"))
    yield* TestClock.adjust("30 seconds")
    const sixth = yield* Fiber.join(later)
    expect(sixth.ms).toBe(10_000)
    expect(asked.third).toBe(2)

    // Refusing, legacy and clock-skewed peers still hold as today.
    yield* TestClock.setTime(NOW)
    const agreed = yield* (yield* silentPeerWorld("agrees"))(providerID, model)
    expect(agreed).toMatchObject({ ok: true })
    expect(agreed.reason).not.toContain("skipped")
    expect(yield* (yield* silentPeerWorld("refuses"))(providerID, model)).toMatchObject({ ok: false, reasonCode: "fleet-busy", reason: expect.stringContaining("launch agreement held: third") })
    expect(yield* (yield* silentPeerWorld("legacy"))(providerID, model)).toMatchObject({ ok: false, reasonCode: "fleet-unavailable", reason: expect.stringContaining("third: has not installed negotiated launch admission") })
    expect(yield* (yield* silentPeerWorld("skewed"))(providerID, model)).toMatchObject({ ok: false, reasonCode: "fleet-unavailable", reason: expect.stringContaining("third: clock is outside") })
  }
}).pipe(Effect.scoped))

// A peer's silence on any paced provider's start: the start goes on the agreement of the peers that answered and says
// whom it skipped; a refusal, an old peer and a clock-skewed peer still hold.
it.effect("a Go start goes on past a peer that does not answer, and says which peer it skipped", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const launch = yield* silentPeerWorld("silent")
  const answer = yield* launch("opencode-go", "deepseek-v4-pro")
  expect(answer).toMatchObject({ ok: true })
  expect(answer.reason).toContain("launch agreement skipped third: no answer in 15s")
}).pipe(Effect.scoped))

it.effect("Anthropic and OpenAI starts go on past a peer that does not answer, and say which peer they skipped", () => Effect.gen(function* () {
  for (const [providerID, model] of [["anthropic", "claude-opus-5-5"], ["openai", "gpt-6.1-sol"]] as const) {
    yield* TestClock.setTime(NOW)
    const launch = yield* silentPeerWorld("silent")
    const answer = yield* launch(providerID, model)
    expect(answer).toMatchObject({ ok: true })
    expect(answer.reason).toContain("launch agreement skipped third: no answer in 15s")
  }
}).pipe(Effect.scoped))

it.effect("a paced start is held by a peer that answers and refuses, an old peer and a clock-skewed peer", () => Effect.gen(function* () {
  for (const [providerID, model] of [["opencode-go", "deepseek-v4-pro"], ["anthropic", "claude-opus-5-5"], ["openai", "gpt-6.1-sol"]] as const) {
    yield* TestClock.setTime(NOW)
    const agreed = yield* (yield* silentPeerWorld("agrees"))(providerID, model)
    expect(agreed).toMatchObject({ ok: true })
    expect(agreed.reason).not.toContain("skipped")
    expect(yield* (yield* silentPeerWorld("refuses"))(providerID, model)).toMatchObject({ ok: false, reasonCode: "fleet-busy", reason: expect.stringContaining("launch agreement held: third") })
    expect(yield* (yield* silentPeerWorld("legacy"))(providerID, model)).toMatchObject({ ok: false, reasonCode: "fleet-unavailable", reason: expect.stringContaining("third: has not installed negotiated launch admission") })
    expect(yield* (yield* silentPeerWorld("skewed"))(providerID, model)).toMatchObject({ ok: false, reasonCode: "fleet-unavailable", reason: expect.stringContaining("third: clock is outside") })
  }
}).pipe(Effect.scoped))

// Parallel Go starts while a peer's ssh connects and never answers (one host's root fanned out 17 workers so: each
// start waited 10 s for that peer's lease answer, one after another behind the provider's lock, so the third and every
// later one passed the orchestrator's 25 s deadline and was held). The burst costs that silence one wait, every start
// answers inside the deadline, and the peer's silence is remembered for a bounded time: a start in that time does not
// ask it again; one after it does.
it.effect("parallel Go starts past a peer that never answers all answer inside the orchestrator's deadline, and its silence is asked once", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const launch = yield* silentPeerWorld("hangs")
  const reserve: PoolPaceLive.Reserve = (input) => launch(input.providerID, input.model, input.launchID)
  const pace = Context.get(yield* Layer.build(PoolPaceLive.layer(() => Effect.void, () => Effect.void, Option.some(reserve))), PoolPace)
  const start = (id: string) => Effect.gen(function* () {
    const began = yield* Clock.currentTimeMillis
    const reply = yield* pace.reserveLaunch("opencode-go", "opencode-go/deepseek-v4-pro", `parent-${id}`, id)
    return { id, reply, ms: (yield* Clock.currentTimeMillis) - began }
  })
  const burst = yield* Effect.forkChild(Effect.forEach(["w1", "w2", "w3", "w4", "w5", "w6"], start, { concurrency: "unbounded" }))
  yield* TestClock.adjust("25 seconds")
  const answers = yield* Fiber.join(burst)
  const held = answers.filter((answer) => answer.reply._tag !== "Answered" || answer.reply.pace.reason.includes("launch agreement is unavailable"))
  expect(held.map((answer) => `${answer.id} held after ${answer.ms / 1000}s`)).toEqual([])
  // One wait for the silent peer, shared by the burst.
  expect(Math.max(...answers.map((answer) => answer.ms))).toBeLessThanOrEqual(10_000)
  expect(asked.third).toBe(1)
  // Fifteen seconds after it was found silent the peer is still remembered so: a start does not ask it, and answers at once.
  const again = yield* Effect.forkChild(start("w7"))
  yield* TestClock.adjust("1 second")
  const seventh = yield* Fiber.join(again)
  expect(seventh.ms).toBe(0)
  expect(seventh.reply).not.toMatchObject({ pace: { reason: expect.stringContaining("launch agreement is unavailable") } })
  expect(asked.third).toBe(1)
  // Past the memory's bound it is asked again.
  yield* TestClock.adjust(`${Model.SILENT_PEER_MS} millis`)
  const later = yield* Effect.forkChild(start("w8"))
  yield* TestClock.adjust("60 seconds")
  yield* Fiber.join(later)
  expect(asked.third).toBe(2)
}).pipe(Effect.scoped))

// A stalled loop makes a Go start's reservation pass the orchestrator's 25 s deadline (its first 20 s lost to stalls,
// then the silent peer's 10 s lease wait): the start is held with that cause, and its next try is a retry, on which the
// pool passes the peer it found silent at once however late the try comes (here a 60 s stall past its memory of the
// peer, SILENT_PEER_MS). A peer that cannot be reached holds the start for one try more, never more; it is asked once.
// (The orchestrator used to try again only after 60 s, past that memory, so every try waited on the peer again and,
// stalled, timed out again.)
it.effect("a Go start whose reservation passes the deadline on a stalled loop is held with that cause, and its next try passes the silent peer", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const launch = yield* silentPeerWorld("hangs")
  let tries = 0
  const reserve: PoolPaceLive.Reserve = (input) => Effect.suspend(() => {
    tries += 1
    const reservation = launch(input.providerID, input.model, input.launchID, input.retry)
    // The first try's first 20 s go to a stalled loop.
    return Match.value(tries).pipe(Match.when(1, () => Effect.delay(reservation, "20 seconds")), Match.orElse(() => reservation))
  })
  const pace = Context.get(yield* Layer.build(PoolPaceLive.layer(() => Effect.void, () => Effect.void, Option.some(reserve))), PoolPace)
  const first = yield* Effect.forkChild(pace.reserveLaunch("opencode-go", "opencode-go/deepseek-v4-pro", "parent", "parent/call_go/1"))
  yield* TestClock.adjust("25 seconds")
  const held = yield* Fiber.join(first)
  expect(held).toMatchObject({ pace: { ok: false, reason: "launch agreement is unavailable: the pool did not answer in 25 seconds; no worker was started", retryAt: NOW + 25_000 + PoolPaceLive.UNANSWERED_RETRY_MS } })
  // The pool's round goes on and finds the peer silent; the next try, a stall past the pool's memory of it late, passes it at once.
  yield* TestClock.adjust(PoolPaceLive.UNANSWERED_RETRY_MS + 60_000)
  expect(PoolPaceLive.UNANSWERED_RETRY_MS + 60_000 + 25_000 - 30_000).toBeGreaterThan(Model.SILENT_PEER_MS)
  const second = yield* Effect.forkChild(pace.reserveLaunch("opencode-go", "opencode-go/deepseek-v4-pro", "parent", "parent/call_go/2"))
  yield* TestClock.adjust("1 second")
  expect(yield* Fiber.join(second)).toMatchObject({ pace: { ok: true, reason: expect.stringContaining("launch agreement skipped third") } })
  expect(asked.third).toBe(1)
  expect(tries).toBe(2)
}).pipe(Effect.scoped))

// A lease holds only its own provider's launches: another host's Claude lease (a reset claim, a Claude launch round)
// never holds a Go start, whose provider keeps no reset lease of its own (it used to take the default integration's
// key, so a peer's claude lease held it: "<host> holds the claude lease until <time>" on an opencode-go start). A
// Claude start is still held by it.
it.effect("another host's claude lease holds a claude start and never a Go start", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const launch = yield* silentPeerWorld("agrees")
  const mac = launch.pools.get("mac")!
  const lent = yield* mac.lease(Lease.LeaseAsk.make({ host: "workbox", id: "claim-1", provider: "claude", grants: [], readAt: NOW, requestedAt: NOW, holdMs: 120_000 }))
  expect(lent).toEqual({ granted: true })
  const go = yield* launch("opencode-go", "deepseek-v4-pro")
  expect(go).toMatchObject({ ok: true })
  expect(go.reason).not.toContain("lease")
  expect(yield* launch("anthropic", "claude-opus-5-5")).toMatchObject({ ok: false, reason: expect.stringContaining("workbox holds the claude lease until") })
}).pipe(Effect.scoped))

// The real path, timed: the orchestrator's PoolPace (its own 25 s deadline) over the pool, whose third peer is reached
// through the SSH peers layer and runs, connected, and never writes a byte (as an ssh session whose host's pool hangs;
// `sleep` past every timeout, killed by the layer's own). The silence costs the lease wait once; the report read does
// not wait on that peer again.
it.live("through the orchestrator's PoolPace, starts on every paced provider pass a peer that connects and never answers, well inside the deadline", () => Effect.gen(function* () {
  const third = yield* sshThird(["sleep", "60"])
  const results = yield* Effect.all([
    throughPoolPace(third, "opencode-go", "deepseek-v4-pro"),
    throughPoolPace(third, "anthropic", "claude-opus-5-5"),
    throughPoolPace(third, "openai", "gpt-6.1-sol"),
  ], { concurrency: 3 })
  for (const result of results) {
    expect(result.reply).toMatchObject({ pace: { ok: true, reason: expect.stringContaining("launch agreement skipped third: no answer in 10s") } })
    // The lease wait (10 s) alone: 15 s of the caller's 25 s are left.
    expect(result.ms).toBeLessThan(15_000)
  }
}).pipe(Effect.scoped), 90_000)

// A peer that answers, with something that is no lease answer and no report (another version's program, a broken
// one): it answered, so it is not silence; it holds any paced start as an incompatible peer does (launch-admission.md).
it.live("a peer that answers with no report or lease answer holds any paced start, quickly", () => Effect.gen(function* () {
  const third = yield* sshThird(["sh", "-c", "cat > /dev/null; echo nonsense"])
  for (const [providerID, model] of [["opencode-go", "deepseek-v4-pro"], ["anthropic", "claude-opus-5-5"], ["openai", "gpt-6.1-sol"]] as const) {
    const result = yield* throughPoolPace(third, providerID, model)
    expect(result.reply).toMatchObject({ pace: { ok: false, reasonCode: "fleet-unavailable", reason: expect.stringContaining("launch agreement unavailable: third") } })
    expect(result.ms).toBeLessThan(5_000)
  }
}).pipe(Effect.scoped), 30_000)
