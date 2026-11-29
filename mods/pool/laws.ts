// What every implementation of a contract in service.ts owes, as shared test
// suites. Each implementation's test beside it runs the suite over its Layer.
import { describe, expect, test } from "bun:test"
import { Clock, Effect, Layer, Queue, Result, Stream } from "effect"
import {
  LedgerPruned,
  LoginsListed,
  ModelRefused,
  PoolId,
  ReadingTaken,
  RequestPlaced,
  RequestRefused,
  RunReleased,
  StepRecorded,
} from "./account-pool.ts"
import { fold } from "@dotfiles/decider/decider"
import { type Event as FleetEvent, Fleet, PeerMissed, PeerReported, PollClaimed, StartRecorded, StartsExpired } from "./fleet.ts"
import type { QuotaReading } from "./quota.ts"
import { type Claim, ClaimDue, ClaimSettled, type Event as ResetsEvent, MAX_CLAIMS, type Reset, Resets, ResetsForgotten, WaitNoted } from "./resets.ts"
import { FleetStore, Ledger, Logins, Peers, Quota, ResetsStore, type PublishedReading } from "./service.ts"
import type { Report } from "./status.ts"

const pool = PoolId.make("law-pool")
const other = PoolId.make("law-other")
const missing = PoolId.make("law-missing")

const check = <A, E, R>(layer: Layer.Layer<R>, body: Effect.Effect<A, E, R>) =>
  Effect.runPromise(body.pipe(Effect.provide(layer)))

const reading = (at: number, utilization: number): QuotaReading => ({
  at,
  status: "allowed",
  windows: [{ name: "5h", utilization, resetAt: at + 3_600_000 }],
})

// ── Ledger ──

const hold = { kind: "rate-limit", until: 2_000, at: 1_000 } as const
const step = (at: number, sessionID = "ses_law") => ({ at, sessionID, credentialID: "cred-a", cost: 0.25 })

const EMPTY = { holds: {}, readings: {}, steps: [], recent: {} }

/** `layer` makes a fresh, empty ledger each time it is called. */
export const ledgerLaws = (name: string, layer: () => Layer.Layer<Ledger>) =>
  describe(`${name} keeps the Ledger laws`, () => {
    test("a pool never recorded restores empty", () =>
      check(
        layer(),
        Effect.gen(function* () {
          expect(yield* (yield* Ledger).restore(pool)).toEqual(EMPTY)
        }),
      ))

    test("restores the holds, readings and priced steps it recorded", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          yield* ledger.record(pool, [
            ReadingTaken.make({ credentialID: "cred-a", reading: reading(1_000, 0.5) }),
            ReadingTaken.make({ credentialID: "cred-b", reading: reading(1_000, 1), hold: { ...hold, kind: "usage-limit" } }),
            RequestRefused.make({ credentialID: "cred-a", hold }),
            StepRecorded.make({ step: step(1_000) }),
            StepRecorded.make({ step: step(1_500, "ses_other") }),
          ])
          const restored = yield* ledger.restore(pool)
          expect(restored.holds).toEqual({ "cred-a": hold, "cred-b": { ...hold, kind: "usage-limit" } })
          expect(restored.readings).toEqual({ "cred-a": reading(1_000, 0.5), "cred-b": reading(1_000, 1) })
          expect([...restored.steps].sort((left, right) => left.at - right.at)).toEqual([step(1_000), step(1_500, "ses_other")])
        }),
      ))

    test("a newer reading or hold of an account replaces the older one", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          yield* ledger.record(pool, [ReadingTaken.make({ credentialID: "cred-a", reading: reading(1_000, 0.5), hold })])
          yield* ledger.record(pool, [
            ReadingTaken.make({ credentialID: "cred-a", reading: reading(2_000, 0.75), hold: { ...hold, until: 9_000 } }),
          ])
          const restored = yield* ledger.restore(pool)
          expect(restored.readings).toEqual({ "cred-a": reading(2_000, 0.75) })
          expect(restored.holds).toEqual({ "cred-a": { ...hold, until: 9_000 } })
        }),
      ))

    test("a pruned step or hold is gone; the rest stays", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          yield* ledger.record(pool, [
            RequestRefused.make({ credentialID: "cred-a", hold }),
            RequestRefused.make({ credentialID: "cred-b", hold }),
            StepRecorded.make({ step: step(1_000) }),
            StepRecorded.make({ step: step(2_000) }),
          ])
          yield* ledger.record(pool, [LedgerPruned.make({ steps: [step(1_000)], holds: ["cred-a"], runs: [], caches: [] })])
          const restored = yield* ledger.restore(pool)
          expect(restored.holds).toEqual({ "cred-b": hold })
          expect(restored.steps).toEqual([step(2_000)])
        }),
      ))

    test("restores where each session's cache is: its newest request or priced step; a pruned cache is gone", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          yield* ledger.record(pool, [
            RequestPlaced.make({ sessionID: "ses_law", kind: "primary", credentialID: "cred-b", at: 500 }),
            StepRecorded.make({ step: step(1_000) }),
            RequestPlaced.make({ sessionID: "ses_other", kind: "title", credentialID: "cred-b", at: 1_200 }),
            RequestPlaced.make({ sessionID: "ses_gone", kind: "primary", credentialID: "cred-a", at: 100 }),
          ])
          yield* ledger.record(pool, [LedgerPruned.make({ steps: [], holds: [], runs: [], caches: [{ sessionID: "ses_gone", at: 100 }] })])
          expect((yield* ledger.restore(pool)).recent).toEqual({
            ses_law: { credentialID: "cred-a", at: 1_000 },
            ses_other: { credentialID: "cred-b", at: 1_200 },
          })
        }),
      ))

    test("a cache pruned as an older mark keeps the newer one another copy of the plugin wrote", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          yield* ledger.record(pool, [RequestPlaced.make({ sessionID: "ses_law", kind: "primary", credentialID: "cred-a", at: 5_000 })])
          // Another copy saw the session's mark of time 100 expire.
          yield* ledger.record(pool, [LedgerPruned.make({ steps: [], holds: [], runs: [], caches: [{ sessionID: "ses_law", at: 100 }] })])
          expect((yield* ledger.restore(pool)).recent).toEqual({ ses_law: { credentialID: "cred-a", at: 5_000 } })
        }),
      ))

    test("events the ledger does not keep leave it as it was", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          yield* ledger.record(pool, [LoginsListed.make({ credentials: ["cred-a"] }), RunReleased.make({ sessionID: "ses_law" })])
          expect(yield* ledger.restore(pool)).toEqual(EMPTY)
        }),
      ))

    test("one pool's ledger is not another's", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          yield* ledger.record(pool, [RequestRefused.make({ credentialID: "cred-a", hold }), StepRecorded.make({ step: step(1_000) })])
          expect(yield* ledger.restore(other)).toEqual(EMPTY)
        }),
      ))

    test("a model's own hold on a login is restored for that model alone, and pruned once it has passed", () =>
      check(
        layer(),
        Effect.gen(function* () {
          const ledger = yield* Ledger
          const model = "claude-opus-5-5-fast"
          const now = yield* Clock.currentTimeMillis
          const live = { kind: "rate-limit", at: now, until: now + 60_000 } as const
          yield* ledger.record(pool, [ModelRefused.make({ credentialID: "cred-a", model, hold: live })])
          const restored = yield* ledger.restore(pool)
          expect(restored.holds).toEqual({})
          expect(restored.modelHolds).toEqual({ "cred-a": { [model]: live } })
          yield* ledger.record(pool, [LedgerPruned.make({ steps: [], holds: [], runs: [], caches: [], models: [{ credentialID: "cred-a", model }] })])
          expect(yield* ledger.restore(pool)).toEqual(EMPTY)
        }),
      ))
  })

// ── Logins ──

/** The logins a Logins implementation reads, for the laws: each readable pool's, in order. No outside store. */
export interface LoginsWorld {
  readonly logins: ReadonlyMap<PoolId, ReadonlyArray<string>>
  /** The name the integration shows for a login, by its id; a login absent here has none. */
  readonly labels: ReadonlyMap<string, string>
}

export const loginsLaws = (name: string, layer: (world: LoginsWorld) => Layer.Layer<Logins>) =>
  describe(`${name} keeps the Logins laws`, () => {
    const world: LoginsWorld = {
      logins: new Map([
        [pool, ["cred-a", "cred-b"]],
        [other, []],
      ]),
      labels: new Map([["cred-a", "Claude OAuth • 0123ABCD"]]),
    }

    test("names a listed login by its label, and a login without one, or not listed, by its id", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const logins = yield* Logins
          yield* logins.list(pool, true)
          expect(yield* logins.label(pool, "cred-a")).toBe("Claude OAuth • 0123ABCD")
          expect(yield* logins.label(pool, "cred-b")).toBe("cred-b")
          expect(yield* logins.label(pool, "cred-unknown")).toBe("cred-unknown")
          expect(yield* logins.label(missing, "cred-a")).toBe("cred-a")
        }),
      ))

    test("lists a pool's logins in order, read now or from the recent list", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const logins = yield* Logins
          expect(yield* logins.list(pool, true)).toEqual(["cred-a", "cred-b"])
          expect(yield* logins.list(pool, false)).toEqual(["cred-a", "cred-b"])
          expect(yield* logins.list(other, true)).toEqual([])
        }),
      ))

    test("a pool whose logins cannot be read fails LoginsUnavailable, naming it", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const unavailable = yield* Effect.flip((yield* Logins).list(missing, true))
          expect(unavailable._tag).toBe("LoginsUnavailable")
          expect(unavailable.pool).toBe(missing)
          expect(unavailable.message.length).toBeGreaterThan(0)
        }),
      ))

    test("a pool with no outside store lists no sources", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          expect(yield* (yield* Logins).sources(pool)).toEqual([])
        }),
      ))

    test("a pool with no outside store reports no refreshes, whether or not its logins can be read", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const logins = yield* Logins
          expect(yield* logins.refreshes(pool)).toEqual([])
          expect(yield* logins.refreshes(missing)).toEqual([])
        }),
      ))

    test("marking a login, listed or not, never fails", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const logins = yield* Logins
          yield* logins.list(pool, true)
          yield* logins.markSignIn(pool, "cred-a", true)
          yield* logins.markSignIn(pool, "cred-a", true)
          yield* logins.markSignIn(pool, "cred-a", false)
          yield* logins.markSignIn(pool, "cred-unknown", true)
          yield* logins.markSignIn(missing, "cred-a", true)
        }),
      ))
  })

// ── Quota ──

/** What a Quota implementation reads, for the laws: each pool's newest reading by login, and its published readings. */
export interface QuotaWorld {
  readonly readings: ReadonlyMap<PoolId, ReadonlyMap<string, QuotaReading>>
  readonly published: ReadonlyMap<PoolId, Queue.Dequeue<PublishedReading>>
}

export const quotaLaws = (name: string, layer: (world: QuotaWorld) => Layer.Layer<Quota>) =>
  describe(`${name} keeps the Quota laws`, () => {
    const newest = reading(1_000, 0.5)
    const refused: QuotaReading = { at: 2_000, status: "rejected", windows: [], refusal: { kind: "signin", until: 9_000 } }
    const readings = new Map([[pool, new Map([["cred-a", newest], ["cred-b", refused]])]])

    test("reading and usage answer a login's newest reading, and none for a login without one (usage: unread, with a cause)", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const published = new Map([[pool, yield* Queue.unbounded<PublishedReading>()]])
          yield* Effect.gen(function* () {
            const quota = yield* Quota
            expect(yield* quota.reading(pool, "cred-a")).toEqual(newest)
            expect(yield* quota.usage(pool, "cred-a")).toEqual(Result.succeed(newest))
            expect(yield* quota.reading(pool, "cred-b")).toEqual(refused)
            expect(yield* quota.reading(pool, "cred-unknown")).toBeUndefined()
            expect(Result.isFailure(yield* quota.usage(other, "cred-a"))).toBe(true)
          }).pipe(Effect.provide(layer({ readings, published })))
        }),
      ))

    test("readings streams what the pool's auth plugin publishes, in order", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<PublishedReading>()
          const published = new Map([[pool, queue]])
          yield* Queue.offerAll(queue, [
            { credentialID: "cred-a", reading: newest },
            { credentialID: "cred-b", reading: refused },
          ])
          const taken = yield* Effect.gen(function* () {
            return yield* (yield* Quota).readings(pool).pipe(Stream.take(2), Stream.runCollect)
          }).pipe(Effect.provide(layer({ readings, published })))
          expect([...taken]).toEqual([
            { credentialID: "cred-a", reading: newest },
            { credentialID: "cred-b", reading: refused },
          ])
        }),
      ))
  })

// ── Peers ──

/** Each peer, in the config's order: what it reports now, or that it cannot be read and why. */
export type PeersWorld = ReadonlyArray<{ readonly name: string; readonly answer: Report | { readonly down: string } }>

const peerReport = (host: string, at: number): Report => ({
  host,
  at,
  starts: [{ providerID: "anthropic", at: at - 60_000 }],
  readings: [{ pool: "anthropic", credentialID: "store:alpha", reading: reading(at - 30_000, 0.4) }],
})

export const peersLaws = (name: string, layer: (world: PeersWorld) => Layer.Layer<Peers>) =>
  describe(`${name} keeps the Peers laws`, () => {
    const world: PeersWorld = [
      { name: "workbox", answer: peerReport("bite-cristian", 1_800_000_000_000) },
      { name: "laptop", answer: { down: "no route to host" } },
      { name: "studio", answer: peerReport("studio.local", 1_800_000_100_000) },
    ]

    test("names the peers in the config's order", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          expect((yield* Peers).names).toEqual(["workbox", "laptop", "studio"])
        }),
      ))

    test("answers each peer's report as it gave it", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const peers = yield* Peers
          expect(yield* peers.report("workbox")).toEqual(peerReport("bite-cristian", 1_800_000_000_000))
          expect(yield* peers.report("studio")).toEqual(peerReport("studio.local", 1_800_000_100_000))
        }),
      ))

    test("a peer that cannot be read, or one it does not list, fails as unreachable, naming the peer", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const peers = yield* Peers
          const down = yield* Effect.flip(peers.report("laptop"))
          expect(down._tag).toBe("PeerUnreachable")
          expect(down.peer).toBe("laptop")
          expect(down.message.length).toBeGreaterThan(0)
          expect((yield* Effect.flip(peers.report("nowhere"))).peer).toBe("nowhere")
        }),
      ))
  })

// ── FleetStore ──

/**
 * `host` makes a fresh, empty host each time it is called; the function it
 * answers makes one more plugin instance on that host, over the same storage.
 */
export const fleetStoreLaws = (name: string, host: () => () => Layer.Layer<FleetStore>) =>
  describe(`${name} keeps the FleetStore laws`, () => {
    const T0 = 1_800_000_000_000
    const start = (at: number, providerID = "anthropic") => StartRecorded.make({ start: { providerID, at } })
    /** Fold `events` into what `store` reads now, and record them there. */
    const record = (store: FleetStore["Service"], events: ReadonlyArray<FleetEvent>) =>
      Effect.gen(function* () {
        const state = fold(Fleet, events, yield* store.read)
        yield* store.record(events, state)
        return state
      })

    test("a host never recorded reads an empty fleet", () =>
      check(
        host()(),
        Effect.gen(function* () {
          expect(yield* (yield* FleetStore).read).toEqual({ starts: [], peers: {} })
        }),
      ))

    test("reads back the starts it recorded, oldest first, and each peer as it last recorded it", () =>
      check(
        host()(),
        Effect.gen(function* () {
          const store = yield* FleetStore
          const report = peerReport("bite-cristian", T0)
          yield* record(store, [start(T0 + 2_000, "openai"), start(T0 + 1_000), start(T0 + 1_000)])
          yield* record(store, [PeerReported.make({ peer: "workbox", report, at: T0 }), PollClaimed.make({ peer: "workbox", at: T0 + 5 })])
          yield* record(store, [PeerMissed.make({ peer: "laptop/2", at: T0, message: "no route to host" })])
          expect(yield* store.read).toEqual({
            starts: [
              { providerID: "anthropic", at: T0 + 1_000 },
              { providerID: "anthropic", at: T0 + 1_000 },
              { providerID: "openai", at: T0 + 2_000 },
            ],
            peers: {
              workbox: { report, seenAt: T0, polledAt: T0 + 5 },
              "laptop/2": { missed: { since: T0, message: "no route to host" } },
            },
          })
        }),
      ))

    test("every instance on the host reads the starts each one records, even recorded at once", () => {
      const instance = host()
      const first = instance()
      const second = instance()
      return Effect.runPromise(
        Effect.gen(function* () {
          const [one, two] = yield* Effect.all([FleetStore.pipe(Effect.provide(first)), FleetStore.pipe(Effect.provide(second))])
          // Both read the same fleet, then both record: neither start is lost.
          const before = yield* Effect.all([one.read, two.read])
          yield* Effect.all(
            [
              one.record([start(T0)], fold(Fleet, [start(T0)], before[0])),
              two.record([start(T0, "openai")], fold(Fleet, [start(T0, "openai")], before[1])),
            ],
            { concurrency: "unbounded" },
          )
          for (const store of [one, two])
            expect([...(yield* store.read).starts].sort((left, right) => left.providerID.localeCompare(right.providerID))).toEqual([
              { providerID: "anthropic", at: T0 },
              { providerID: "openai", at: T0 },
            ])
        }),
      )
    })

    test("the starts that expired are gone for every instance, the later ones kept", () => {
      const instance = host()
      return Effect.runPromise(
        Effect.gen(function* () {
          const one = yield* FleetStore.pipe(Effect.provide(instance()))
          const two = yield* FleetStore.pipe(Effect.provide(instance()))
          yield* record(one, [start(T0), start(T0 + 1), start(T0 + 2)])
          yield* record(two, [StartsExpired.make({ before: T0 + 1 })])
          expect((yield* one.read).starts).toEqual([{ providerID: "anthropic", at: T0 + 2 }])
        }),
      )
    })
  })

// ── ResetsStore ──

/** What every ResetsStore owes: it reads back what was recorded, and two instances on one host share it. */
export const resetsStoreLaws = (name: string, host: () => () => Layer.Layer<ResetsStore>) =>
  describe(`${name} keeps the ResetsStore laws`, () => {
    const T0 = 1_800_000_000_000
    const record = (store: ResetsStore["Service"], events: ReadonlyArray<ResetsEvent>) =>
      Effect.gen(function* () {
        const state = fold(Resets, events, yield* store.read)
        yield* store.record(events, state)
        return state
      })
    const reset = (key: string, at = T0): Reset => ({
      key,
      pool: "openai",
      provider: "codex",
      credentialID: "codex-a",
      label: "codex a",
      creditID: "credit-a",
      requestID: `pool-${key.length}`,
      why: "held",
      stage: "claiming",
      at,
      attempts: 0,
    })
    const claim = (key: string, at: number): Claim => ({
      key,
      pool: "openai",
      provider: "codex",
      credentialID: "codex-a",
      label: "codex a",
      creditID: "credit-a",
      requestID: "pool-1",
      at,
      outcome: "reset",
      before: [{ name: "7d", utilization: 1, resetAt: T0 + 1000 }],
      after: [{ name: "7d", utilization: 0, resetAt: T0 + 7 * 86_400_000 }],
      weekly: "moved",
    })

    test("a host never recorded reads empty", () =>
      check(
        host()(),
        Effect.gen(function* () {
          expect(yield* (yield* ResetsStore).read).toEqual({ waits: {}, resets: {}, claims: [] })
        }),
      ))

    test("reads back the waits, the resets (keys with any characters) and the claims it recorded, as the aggregate folds them", () =>
      check(
        host()(),
        Effect.gen(function* () {
          const store = yield* ResetsStore
          yield* record(store, [WaitNoted.make({ pool: "anthropic/x", wait: { at: T0, sessionID: "ses_1" } })])
          yield* record(store, [ClaimDue.make({ reset: reset("codex:openai:a/b:1") })])
          const state = yield* record(store, [ClaimSettled.make({ claim: claim("codex:openai:a/b:1", T0 + 5), stage: "settled" })])
          expect(yield* store.read).toEqual(state)
          expect(state.resets["codex:openai:a/b:1"]).toMatchObject({ stage: "settled", attempts: 1, outcome: "reset" })
          yield* record(store, [ResetsForgotten.make({ keys: ["codex:openai:a/b:1"] })])
          expect((yield* store.read).resets).toEqual({})
          expect((yield* store.read).claims).toHaveLength(1)
        }),
      ))

    test("keeps the newest MAX_CLAIMS claims, oldest first", () =>
      check(
        host()(),
        Effect.gen(function* () {
          const store = yield* ResetsStore
          for (let at = 0; at < MAX_CLAIMS + 3; at++) {
            yield* record(store, [ClaimDue.make({ reset: reset(`k${at}`) })])
            yield* record(store, [ClaimSettled.make({ claim: claim(`k${at}`, T0 + at), stage: "settled" })])
          }
          const claims = (yield* store.read).claims
          expect(claims).toHaveLength(MAX_CLAIMS)
          expect(claims[0]?.at).toBe(T0 + 3)
        }),
      ))

    test("two instances on one host work the same holds", () => {
      const instance = host()
      return Effect.runPromise(
        Effect.gen(function* () {
          const one = yield* ResetsStore.pipe(Effect.provide(instance()))
          const two = yield* ResetsStore.pipe(Effect.provide(instance()))
          yield* record(one, [ClaimDue.make({ reset: reset("k") })])
          expect(Object.keys((yield* two.read).resets)).toEqual(["k"])
        }),
      )
    })
  })
