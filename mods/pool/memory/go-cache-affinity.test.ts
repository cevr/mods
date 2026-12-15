// A session's login on OpenCode Go holds for Go's own cache lifetime (the daily riff of 2026-12-15: 34 moves between
// two Go logins inside a warm 30-minute cache, 1.23M tokens read uncached). Go keeps a prompt's cache 30 minutes on
// the key that wrote it, whatever lifetime the session's agent keeps on Anthropic (an orchestration role's 5
// minutes): over a generated sequence of usage sweeps and turns within that lifetime, with the logins' standing
// changing between sweeps, a session's login never changes while that login stays usable.
import { describe, expect, it } from "effect-bun-test"
import { Array as Arr, Clock, Context, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { PoolId } from "../account-pool.ts"
import * as FleetTest from "./fleet.ts"
import * as LedgerTest from "./ledger.ts"
import * as LoginsTest from "./logins.ts"
import * as OwnerTest from "./owner.ts"
import * as PeersTest from "./peers.ts"
import * as QuotaTest from "./quota.ts"
import * as ResetsTest from "./resets.ts"
import * as Model from "../model.ts"
import type { QuotaReading } from "../quota.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-14T19:00:00Z")
const GO = PoolId.make("opencode-go")
const KEYS = ["ef", "f6"]
/** Go's own cache lifetime (mods/pool/go/data.ts). */
const GO_CACHE_MS = 30 * MINUTE

/** A seeded generator (mulberry32): each run is the same run again. */
const mulberry = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** A Go key's meter read at `now`: its week `week` used, its 5 hours and month well within. */
const reading = (now: number, week: number): QuotaReading => ({
  at: now,
  windows: [
    { name: "5h", utilization: 0.05, resetAt: now + 2 * HOUR },
    { name: "7d", utilization: week, resetAt: now + 3 * DAY },
    { name: "1mo", utilization: 0.3, resetAt: now + 20 * DAY },
  ],
})

/** The pool as the owner's hosts run it, on memory layers: Claude's hour as the pool's lifetime, Go placed and paced. */
const goPool = (readings: Map<PoolId, Map<string, QuotaReading>>) => {
  const externals = Layer.mergeAll(
    LoginsTest.layer({ connections: new Map([[GO, KEYS.map((id) => ({ type: "credential" as const, method: "oauth" as const, id, label: id }))]]), marks: [] }),
    QuotaTest.layer(readings, new Map(), () => ({ outcome: "reset" })),
    LedgerTest.layer(new Map()),
    PeersTest.layer(new Map()),
    FleetTest.layer(),
    ResetsTest.layer(new Map()),
    OwnerTest.layer(OwnerTest.empty()),
  )
  const config: Model.Config = { providers: {}, paced: { "opencode-go": GO }, placedPaced: { "opencode-go": GO }, cacheLifeMs: HOUR }
  return Effect.map(Layer.build(Model.layer(config).pipe(Layer.provide(externals))), (services) => Context.get(services, Model.Pool))
}

/** One generated session: its agent's own lifetime, and the logins its turns went out on. */
const session = (seed: number) =>
  Effect.scoped(Effect.gen(function* () {
    const next = mulberry(seed)
    yield* TestClock.setTime(T0)
    const readings = new Map<PoolId, Map<string, QuotaReading>>()
    const pool = yield* goPool(readings)
    // Each key's meter read now, its week anywhere from 5% to 55%: the logins' standing changes from sweep to sweep.
    const samples = new Map<string, QuotaReading>()
    readings.set(GO, samples)
    const sweep = Clock.currentTimeMillis.pipe(
      Effect.tap((now) => Effect.sync(() => KEYS.forEach((key) => samples.set(key, reading(now, 0.05 + next() * 0.5))))),
      Effect.andThen(pool.sweep),
    )
    // The session's agent keeps its own lifetime on Anthropic (an orchestration role's 5 minutes, an hour), or none.
    const declared = Option.getOrElse(Arr.get([Option.none<number>(), Option.some(5 * MINUTE), Option.some(HOUR)], Math.floor(next() * 3)), () => Option.none<number>())
    const turn = { providerID: "opencode-go", model: "deepseek-v4.1-flash", sessionID: "ses_wait", kind: "primary" as const, ...Option.match(declared, { onNone: () => ({}), onSome: (cacheLifeMs) => ({ cacheLifeMs }) }) }
    yield* sweep
    const logins: Array<Option.Option<string>> = []
    for (let step = 0; step < 10; step++) {
      // A wait inside the cache's lifetime from the last step's end, the sweeps running through it.
      const wait = Math.floor((0.02 + next() * 0.95) * GO_CACHE_MS)
      for (let waited = 0; waited < wait;) {
        const gap = Math.min(wait - waited, Math.floor((0.2 + next()) * 10 * MINUTE))
        yield* TestClock.adjust(gap)
        waited += gap
        if (next() < 0.8) yield* sweep
      }
      logins.push(Option.map(Option.fromUndefinedOr(yield* pool.place(turn)), (placed) => placed.credentialID))
      yield* pool.stepStarted(turn.sessionID, turn.providerID)
      yield* TestClock.adjust(5_000)
      yield* pool.stepEnded(turn.sessionID, 0.001)
      yield* pool.release(turn.sessionID)
    }
    return { seed, declared, logins: Arr.dedupe(Arr.getSomes(logins)).length }
  }))

describe("a session on OpenCode Go", () => {
  it.effect("over generated sweeps and turns within Go's cache lifetime, a session's login never changes while it stays usable", () =>
    Effect.gen(function* () {
      const sessions = yield* Effect.forEach(Arr.range(1, 60), session)
      expect(sessions.filter((each) => each.logins !== 1)).toEqual([])
    }))
})
