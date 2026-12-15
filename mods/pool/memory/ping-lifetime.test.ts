// The keep-warm ping's lifetime (the daily riff of 2026-12-15): a ping reads the prefix the session's newest
// conversational request wrote, so it asks for the lifetime that prefix was written with, however long the wait
// before it (a ping held by the pace, or tried again, comes after its agent's lifetime has passed). The pool's
// lifetime header (cmd/pool/server.ts: named when the placed lifetime differs from the agent's) is then the same
// one the request carried, and the cache mod's ping guard (mods/cache/ping-guard.ts) admits the ping.
import { describe, expect, it } from "effect-bun-test"
import { Array as Arr, Effect, Option } from "effect"
import { AccountPool, type AccountPoolState, type Command, empty, LoginsListed, PlaceRequest, RecordStep, type RequestPlaced } from "../account-pool.ts"
import { ttlOf, type RequestKind, type Rules } from "../accounts.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const T0 = Date.parse("2026-12-15T12:00:00Z")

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

/** One of `options`, drawn by `next`. */
const pickWith = (next: () => number) => <A>(options: Arr.NonEmptyReadonlyArray<A>): A =>
  Option.getOrElse(Arr.get(options, Math.floor(next() * options.length)), () => Arr.headNonEmpty(options))

/** The lifetime a placement wrote, and the header the pool's place step names for it (cmd/pool/server.ts's rule). */
interface Written {
  readonly lifeMs: Option.Option<number>
  readonly header: Option.Option<string>
}
const writtenBy = (placed: RequestPlaced, declared: Option.Option<number>): Written => {
  const lifeMs = Option.fromUndefinedOr(placed.cacheLifeMs)
  return { lifeMs, header: Option.map(Option.filter(lifeMs, (life) => !Option.contains(declared, life)), ttlOf) }
}

/** One generated session: a primary request, then requests and keep-warm pings after waits; each ping as placed beside the prefix it reads. */
const session = (seed: number) =>
  Effect.gen(function* () {
    const next = mulberry(seed)
    const pick = pickWith(next)
    const rules: Rules = { cacheLifeMs: pick([5 * MINUTE, 30 * MINUTE, HOUR]) }
    const declared = pick([Option.none<number>(), Option.some(5 * MINUTE), Option.some(HOUR)])
    const decider = AccountPool(rules)
    let state: AccountPoolState = decider.evolve(empty, LoginsListed.make({ credentials: ["a", "b"] }))
    let now = T0
    const send = (command: Command) =>
      Effect.map(Effect.orDie(decider.decide(state, command, now)), (events) => {
        state = events.reduce(decider.evolve, state)
        return events
      })
    const place = (kind: RequestKind) =>
      send(PlaceRequest.make({ sessionID: "s", kind, ...Option.match(declared, { onNone: () => ({}), onSome: (cacheLifeMs) => ({ cacheLifeMs }) }) })).pipe(
        Effect.map(Arr.findFirst((event): event is RequestPlaced => event._tag === "RequestPlaced")),
        Effect.flatMap(Effect.fromOption),
        Effect.orDie,
      )
    const pings: Array<{ readonly seed: number; readonly ping: Written; readonly read: Written }> = []
    let written = writtenBy(yield* place("primary"), declared)
    for (let n = 0; n < 12; n++) {
      const kind = pick<RequestKind>(["primary", "generate", "generate", "generate"])
      // A wait: within the lifetime mostly, past it at times (a ping held by the pace, or tried again).
      now += 2_000 + Math.floor(next() * 1.3 * Option.getOrElse(written.lifeMs, () => rules.cacheLifeMs))
      const placed = writtenBy(yield* place(kind), declared)
      if (kind === "generate") pings.push({ seed, ping: placed, read: written })
      else written = placed
      now += 2_000
      yield* send(RecordStep.make({ sessionID: "s", cost: 0, ...Option.match(Option.liftPredicate(kind, (each) => each === "generate"), { onNone: () => ({}), onSome: () => ({ keepWarm: true as const }) }) }))
    }
    return pings
  })

describe("a keep-warm ping's lifetime", () => {
  it.effect("a ping after any number of waits carries the lifetime the session's cached prefix was written with", () =>
    Effect.gen(function* () {
      const pings = (yield* Effect.forEach(Arr.range(1, 400), session)).flat()
      expect(pings.length).toBeGreaterThan(1_000)
      expect(pings.map((each) => ({ seed: each.seed, lifetime: each.ping }))).toEqual(pings.map((each) => ({ seed: each.seed, lifetime: each.read })))
    }))
})
