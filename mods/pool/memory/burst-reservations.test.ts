// Post-hold burst starts are spread over the eligible logins and keep the login they were admitted
// onto until their first request: the daily riff of 2026-12-19 (654k cache rewrites when four held
// workers landed on one login and were moved 0.1 min later). The pool's memory layers and TestClock.
import { describe, expect, it } from "effect-bun-test"
import { Clock, Context, Effect, Layer, Option, type Schema } from "effect"
import { TestClock } from "effect/testing"
import { PoolId } from "../account-pool.ts"
import { CACHE_LIFE_MS } from "../accounts.ts"
import * as Model from "../model.ts"
import type { QuotaReading } from "../quota.ts"
import * as FleetTest from "./fleet.ts"
import * as LedgerTest from "./ledger.ts"
import * as Lease from "../lease.ts"
import * as LoginsTest from "./logins.ts"
import * as OwnerTest from "./owner.ts"
import * as PeersTest from "./peers.ts"
import * as QuotaTest from "./quota.ts"
import * as ResetsTest from "./resets.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-19T22:00:00Z")
const POOL = PoolId.make("anthropic")
const PROVIDER = "anthropic"
const MODEL = "claude-opus-5-5"

/** One login's reading: its 5-hour share `five`, week `week`, with those windows resetting at fixed times. */
const reading = (at: number, five: number, week: number, resetAt = { five: T0 + 2 * HOUR, week: T0 + 3 * DAY }): QuotaReading => ({
  at,
  windows: [
    { name: "5h", utilization: five, resetAt: resetAt.five },
    { name: "7d", utilization: week, resetAt: resetAt.week },
  ],
})

/** The pool on the memory fakes: the logins listed and their readings, changed in place. */
const world = (logins: ReadonlyArray<string>, readings: Map<string, QuotaReading>) => {
  const stored = new Map<PoolId, Map<string, QuotaReading>>([[POOL, readings]])
  const externals = Layer.mergeAll(
    Layer.succeed(Lease.Leases, Lease.make({ quietMs: 0 })),
    LoginsTest.layer({
      connections: new Map([[POOL, logins.map((id) => ({ type: "credential" as const, method: "oauth" as const, id, label: id }))]]),
      marks: [],
    }),
    QuotaTest.layer(stored, new Map()),
    LedgerTest.layer(new Map<string, Schema.Json>()),
    PeersTest.layer(new Map()),
    FleetTest.layer(new Map()),
    ResetsTest.layer(new Map()),
    OwnerTest.layer(OwnerTest.empty()),
  )
  const config: Model.Config = { providers: { [PROVIDER]: POOL }, cacheLifeMs: CACHE_LIFE_MS, fleet: { ...Model.DEFAULT_FLEET, host: "test-host" } }
  return Effect.map(Layer.build(Model.layer(config).pipe(Layer.provide(externals))), (services) => Context.get(services, Model.Pool))
}

const launchID = (index: number) => `call/parent/${index}`
const child = (index: number) => `ses_child_${index}`

/** Admit one start on the synthetic provider and return its pace answer. */
const reserve = (pool: Model.Pool["Service"], index: number) =>
  pool.reserveLaunch({ providerID: PROVIDER, model: MODEL, sessionID: "ses_parent", launchID: launchID(index) })

/** Bind a start to its child and make its first request. */
const firstRequest = (pool: Model.Pool["Service"], index: number) =>
  Effect.gen(function* () {
    yield* pool.bindLaunch(launchID(index), child(index))
    return yield* pool.place({ providerID: PROVIDER, model: MODEL, sessionID: child(index), kind: "primary" })
  })

/** A deterministic stream for property generators. */
const generator = (seed: number) => {
  let state = Math.max(seed >>> 0, 1)
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
}

const touched = (samples: Map<string, QuotaReading>, make: (id: string, at: number) => QuotaReading, ids: ReadonlyArray<string>, at: number) =>
  Effect.sync(() => { for (const id of ids) samples.set(id, make(id, at)) })

const statusLive = (pool: Model.Pool["Service"]) =>
  Effect.map(pool.status, (answer) =>
    new Map((answer[POOL]?.accounts ?? []).map((account) => [account.credentialID, account.live])))

describe("a post-hold burst of starts", () => {
  it.scoped("spreads N starts released together (same instant or within 10 s) over K equal logins, and every start's first request stays on its admitted login", () =>
    Effect.gen(function* () {
      for (let k = 1; k <= 4; k++) {
        const ids = Array.from({ length: k }, (_, index) => `login_${index}`)
        for (let n = 2; n <= 8; n++) {
          for (const stagger of [false, true]) {
            yield* TestClock.setTime(T0)
            const samples = new Map<string, QuotaReading>()
            const pool = yield* world(ids, samples)
            yield* touched(samples, (_, at) => reading(at, 0.05, 0.2), ids, T0)
            const order = Array.from({ length: n }, (_, index) => index)
            const offsets = Array.from({ length: n }, (_, index) => {
              if (!stagger || n <= 1) return 0
              return Math.floor((index * 10_000) / (n - 1))
            })
            const release = (index: number) => Effect.gen(function* () {
              if (stagger) {
                let previous = 0
                if (index > 0) previous = offsets[index - 1] ?? 0
                const current = offsets[index] ?? 0
                if (current > previous) yield* TestClock.adjust(current - previous)
                const now = yield* Clock.currentTimeMillis
                yield* touched(samples, (_, at) => reading(at, 0.05, 0.2), ids, now)
              }
              const answered = yield* reserve(pool, index)
              expect(answered.ok).toBe(true)
              return yield* pool.reservedLogin(launchID(index))
            })
            let admitted: ReadonlyArray<Option.Option<string>>
            if (stagger) admitted = yield* Effect.forEach(order, release, { concurrency: 1 })
            else admitted = yield* Effect.forEach(order, release, { concurrency: n })
            expect(admitted.every(Option.isSome)).toBe(true)
            const held = new Map<string, number>()
            for (const login of admitted) {
              if (Option.isSome(login)) held.set(login.value, (held.get(login.value) ?? 0) + 1)
            }
            expect(Math.max(...held.values()), `N=${n} K=${k} stagger=${stagger}`).toBeLessThanOrEqual(Math.ceil(n / k))
            const placed = yield* Effect.forEach(order, (index) =>
              Effect.map(firstRequest(pool, index), (answer) => Option.fromUndefinedOr(answer?.credentialID)), { concurrency: n })
            expect(placed, `N=${n} K=${k} stagger=${stagger}`).toEqual([...admitted])
          }
        }
      }
    }))

  it.scoped("with unequal room, the burst's assignment equals admitting the starts one by one with full knowledge", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 24; seed++) {
        const random = generator(seed)
        const k = 2 + Math.floor(random() * 3)
        const n = 2 + Math.floor(random() * 5)
        const ids = Array.from({ length: k }, (_, index) => `login_${index}`)
        const grades = ids.map(() => ({
          five: 0.05 + random() * 0.7,
          week: 0.01 + random() * 0.12,
          weekIn: 1 + Math.floor(random() * 6),
          fiveIn: 1 + Math.floor(random() * 5),
        }))
        const fill = (samples: Map<string, QuotaReading>, at: number) => Effect.sync(() => {
          for (const [index, id] of ids.entries()) {
            const each = Option.fromUndefinedOr(grades[index])
            if (Option.isNone(each)) continue
            samples.set(id, reading(at, each.value.five, each.value.week, { five: T0 + each.value.fiveIn * HOUR, week: T0 + each.value.weekIn * DAY }))
          }
        })
        // The reference: each start is admitted and makes its first request before the next is admitted.
        yield* TestClock.setTime(T0)
        const referenceSamples = new Map<string, QuotaReading>()
        const reference = yield* world(ids, referenceSamples)
        yield* fill(referenceSamples, T0)
        const expected: Array<Option.Option<string>> = []
        for (let index = 0; index < n; index++) {
          expect((yield* reserve(reference, index)).ok, `seed ${seed} reference ${index}`).toBe(true)
          const placed = yield* firstRequest(reference, index)
          expected.push(Option.fromUndefinedOr(placed?.credentialID))
        }
        // The burst: every start is admitted before any makes its first request.
        yield* TestClock.setTime(T0)
        const burstSamples = new Map<string, QuotaReading>()
        const burst = yield* world(ids, burstSamples)
        yield* fill(burstSamples, T0)
        const answers = yield* Effect.forEach(Array.from({ length: n }, (_, index) => index), (index) => reserve(burst, index), { concurrency: n })
        expect(answers.every((answer) => answer.ok), `seed ${seed}`).toBe(true)
        const admitted = yield* Effect.forEach(Array.from({ length: n }, (_, index) => index), (index) => poolReserved(burst, index))
        const placed = yield* Effect.forEach(Array.from({ length: n }, (_, index) => index),
          (index) => Effect.map(firstRequest(burst, index), (answer) => Option.fromUndefinedOr(answer?.credentialID)), { concurrency: n })
        expect(placed, `seed ${seed}`).toEqual(expected)
        expect(admitted, `seed ${seed}`).toEqual(expected)
      }
    }))

  it.scoped("a start whose admitted login became unusable makes exactly one move, reported with its reason", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const ids = ["login_0", "login_1"]
      const samples = new Map<string, QuotaReading>()
      const pool = yield* world(ids, samples)
      yield* touched(samples, (_, at) => reading(at, 0.05, 0.2), ids, T0)
      expect((yield* reserve(pool, 0)).ok).toBe(true)
      const admitted = yield* pool.reservedLogin(launchID(0))
      expect(admitted).toEqual(Option.some("login_0"))
      // The admitted login becomes unusable: its 5-hour window is spent at its reset.
      samples.set(ids[0]!, reading(T0, 1, 0.2, { five: T0 + 2 * HOUR, week: T0 + 3 * DAY }))
      // A probe request takes the new reading in (the admitted start's own clock is untouched).
      const probe = yield* pool.place({ providerID: PROVIDER, model: MODEL, sessionID: "ses_probe", kind: "title" })
      expect(probe?.credentialID).toBe(ids[1])
      yield* pool.bindLaunch(launchID(0), child(0))
      const move = Option.getOrUndefined(yield* pool.moving({ providerID: PROVIDER, model: MODEL, sessionID: child(0), kind: "primary" }))
      expect(move).toEqual({ from: ids[0], to: ids[1], fromServes: false })
      const placed = yield* firstRequest(pool, 0)
      expect(placed?.credentialID).toBe(ids[1])
      expect(Option.isNone(yield* pool.reservedLogin(launchID(0)))).toBe(true)
    }))

  it.scoped("a reservation is released at the launch timeout, leaving no cancelled start counted as loaded, over cancelled starts", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 16; seed++) {
        const random = generator(seed)
        const k = 1 + Math.floor(random() * 4)
        const n = 2 + Math.floor(random() * 7)
        const ids = Array.from({ length: k }, (_, index) => `login_${index}`)
        yield* TestClock.setTime(T0)
        const samples = new Map<string, QuotaReading>()
        const pool = yield* world(ids, samples)
        yield* touched(samples, (_, at) => reading(at, 0.05, 0.2), ids, T0)
        const answers = yield* Effect.forEach(Array.from({ length: n }, (_, index) => index), (index) => reserve(pool, index), { concurrency: n })
        expect(answers.every((answer) => answer.ok), `seed ${seed}`).toBe(true)
        const requested = new Map<string, number>()
        const cancelled: Array<number> = []
        for (let index = 0; index < n; index++) {
          if (random() < 0.5) {
            const placed = yield* firstRequest(pool, index)
            Option.match(Option.fromUndefinedOr(placed?.credentialID), {
              onNone: () => {},
              onSome: (login) => requested.set(login, (requested.get(login) ?? 0) + 1),
            })
          } else cancelled.push(index)
        }
        // Before the timeout every admitted start still counts on its login.
        const admitted = yield* Effect.forEach(cancelled, (index) => pool.reservedLogin(launchID(index)))
        expect(admitted.every(Option.isSome)).toBe(true)
        yield* TestClock.adjust(Model.DEFAULT_FLEET.settleMs)
        for (const index of cancelled) expect(Option.isNone(yield* pool.reservedLogin(launchID(index))), `seed ${seed} start ${index}`).toBe(true)
        for (let index = 0; index < n; index++) expect(Option.isNone(yield* pool.reservedLogin(launchID(index))), `seed ${seed} start ${index}`).toBe(true)
        const live = yield* statusLive(pool)
        for (const id of ids) expect(live.get(id) ?? 0, `seed ${seed} login ${id}`).toBe(requested.get(id) ?? 0)
      }
    }))
})

/** The login a pool reserved for a launch, read through the pool service. */
const poolReserved = (pool: Model.Pool["Service"], index: number) => pool.reservedLogin(launchID(index))
