// The lifetime a grown session earns: generated sessions of turns, steps that grow the prompt past the threshold,
// waits within and past each lifetime, keep-warm pings and compactions, placed through the pool's decider as the
// pool's server places them (`grownLifetime` of the provider's data). The provider is modelled beside it: a request
// that names another lifetime than its warm prefix's reads none of it and writes it all again.
import { describe, expect, it } from "effect-bun-test"
import { Array as Arr, Effect, Match, Option } from "effect"
import { AccountPool, type AccountPoolState, type Command, empty, LoginsListed, PlaceRequest, PruneLedger, RecordStep, type RequestPlaced } from "../account-pool.ts"
import type { RequestKind, Rules } from "../accounts.ts"
import { type Grown, grownLifetime } from "../lifetimes.ts"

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

const pickWith = (next: () => number) => <A>(options: Arr.NonEmptyReadonlyArray<A>): A =>
  Option.getOrElse(Arr.get(options, Math.floor(next() * options.length)), () => Arr.headNonEmpty(options))

/** One request as placed, beside what the provider held for the session when it went out. */
interface Asked {
  readonly n: number
  readonly kind: RequestKind
  readonly lifeMs: number
  /** The warm prefix's lifetime when the request went out; none when the request writes its prompt anyway. */
  readonly warm: Option.Option<number>
  /** The prompt size the session's newest step reported, and whether a compaction came since. */
  readonly tokens: number
  readonly compacted: boolean
}

const ROLES: Arr.NonEmptyReadonlyArray<{ readonly providerID: string; readonly agent: string }> = [
  { providerID: "anthropic", agent: "implementor" },
  { providerID: "anthropic", agent: "verifier" },
  { providerID: "anthropic", agent: "worker" },
  { providerID: "openai", agent: "implementor" },
]

/** One generated session of `seed`, its role's grown lifetime given (`grown`) or withheld (today's pool). */
const session = (seed: number, grown: boolean) =>
  Effect.gen(function* () {
    const next = mulberry(seed)
    const pick = pickWith(next)
    const rules: Rules = { cacheLifeMs: pick([5 * MINUTE, 30 * MINUTE, HOUR]) }
    const role = pick(ROLES)
    const earned = Option.filter(grownLifetime(role.providerID, role.agent), () => grown)
    const declared = 5 * MINUTE
    const decider = AccountPool(rules)
    let state: AccountPoolState = decider.evolve(empty, LoginsListed.make({ credentials: ["a", "b"] }))
    let now = T0
    const send = (command: Command) =>
      Effect.map(Effect.orDie(decider.decide(state, command, now)), (events) => {
        state = events.reduce(decider.evolve, state)
        return events
      })
    const grownOf = Option.match(earned, { onNone: () => ({}), onSome: (each: Grown) => ({ grown: each }) })
    // The session's size as the host's store keeps it (its newest step's usage; none before its first step or after a
    // compaction until the next step reports), passed as the pool's server reads it for a role that may grow.
    let stored = Option.none<number>()
    const place = (kind: RequestKind) =>
      send(PlaceRequest.make({ sessionID: "s", kind, cacheLifeMs: declared, ...grownOf, ...Option.match(Option.filter(stored, () => Option.isSome(earned)), { onNone: () => ({}), onSome: (promptTokens) => ({ promptTokens }) }) })).pipe(
        Effect.map(Arr.findFirst((event): event is RequestPlaced => event._tag === "RequestPlaced")),
        Effect.flatMap(Effect.fromOption),
        Effect.orDie,
      )
    let prefix = Option.none<{ readonly lifeMs: number; readonly at: number }>()
    let tokens = 20_000 + Math.floor(next() * 60_000)
    let compacted = false
    const asked: Array<Asked> = []
    const request = (n: number, kind: RequestKind) =>
      Effect.map(place(kind), (placed) => {
        const lifeMs = placed.cacheLifeMs ?? rules.cacheLifeMs
        const warm = Option.map(Option.filter(prefix, (held) => now - held.at < held.lifeMs), (held) => held.lifeMs)
        asked.push({ n, kind, lifeMs, warm, tokens, compacted })
        // A request that names its prefix's lifetime reads it and renews it; one that names another, or finds none, writes it.
        prefix = Option.some({ lifeMs, at: now })
        return placed
      })
    yield* request(0, "primary")
    for (let n = 1; n <= 40; n++) {
      const kind = pick<RequestKind>(["primary", "primary", "primary", "generate", "compaction"])
      const life = Option.match(prefix, { onNone: () => rules.cacheLifeMs, onSome: (held) => held.lifeMs })
      now += 2_000 + Math.floor(next() * pick([0.5, 1.3, 2.5]) * life)
      // The pool's server prunes its ledger as time passes: a mark past its lifetime goes, its session's size stays.
      yield* send(PruneLedger.make({}))
      yield* request(n, kind)
      if (kind === "compaction") {
        // The compaction read the old prefix and wrote its summary: the next request writes a new, short prompt.
        prefix = Option.none()
        stored = Option.none()
        tokens = 15_000 + Math.floor(next() * 50_000)
        compacted = true
        continue
      }
      if (kind === "primary") {
        tokens += Math.floor(next() * 40_000)
        compacted = false
      }
      // The step ends as the provider answers: its cache mark is the request's.
      const reported = Match.value(kind).pipe(
        Match.when("generate", () => ({ keepWarm: true as const })),
        Match.orElse(() => ({ promptTokens: tokens })),
      )
      yield* send(RecordStep.make({ sessionID: "s", cost: 0, ...reported }))
      if (kind === "primary") stored = Option.some(tokens)
      now += 2_000
    }
    return { role, earned, asked }
  })

const SEEDS = Arr.range(1, 600)

describe("the cache lifetime a grown session earns", () => {
  it.effect("no request asks a lifetime other than its warm prefix's, whatever the session's size, waits and compactions", () =>
    Effect.gen(function* () {
      const runs = yield* Effect.forEach(SEEDS, (seed) => session(seed, true))
      const asked = runs.flatMap((run) => run.asked)
      expect(asked.filter((each) => Option.isSome(each.warm)).length).toBeGreaterThan(5_000)
      expect(asked.filter((each) => Option.exists(each.warm, (life) => life !== each.lifeMs))).toEqual([])
    }))

  it.effect("an Anthropic implementor at 80k tokens or more writes the hour at its next write that is paid anyway", () =>
    Effect.gen(function* () {
      const runs = (yield* Effect.forEach(SEEDS, (seed) => session(seed, true))).filter((run) => run.role.providerID === "anthropic" && run.role.agent === "implementor")
      const paid = runs.flatMap((run) => run.asked).filter((each) => Option.isNone(each.warm) && each.kind === "primary" && each.n > 0 && !each.compacted && each.tokens >= 80_000)
      expect(paid.length).toBeGreaterThan(200)
      expect(paid.filter((each) => each.lifeMs !== HOUR)).toEqual([])
    }))

  it.effect("a session that never reaches 80k tokens, another role and another provider ask what today's pool asks", () =>
    Effect.gen(function* () {
      const today = yield* Effect.forEach(SEEDS, (seed) => session(seed, false))
      const now = yield* Effect.forEach(SEEDS, (seed) => session(seed, true))
      const unchanged = (run: (typeof now)[number]) => Option.isNone(run.earned) || run.asked.every((each) => each.tokens < 80_000)
      const kept = SEEDS.flatMap((seed, index) => Option.toArray(Option.filter(Option.all([Arr.get(today, index), Arr.get(now, index)]), ([, run]) => unchanged(run))).map(([before, after]) => ({ seed, before: before.asked.map((each) => each.lifeMs), after: after.asked.map((each) => each.lifeMs) })))
      expect(kept.length).toBeGreaterThan(400)
      expect(kept.map((each) => ({ seed: each.seed, asked: each.after }))).toEqual(kept.map((each) => ({ seed: each.seed, asked: each.before })))
    }))
})

// A restart or a pruned mark leaves the pool no mark of the session: its first write in the pool's memory is sized by
// the store (the server's `promptTokens`), so a grown session asks the hour there, and only a grown one.
describe("a grown session's first write in the pool's memory", () => {
  it.effect("asks the hour at 80k tokens or more by its stored size, and its own lifetime under it", () =>
    Effect.gen(function* () {
      const decider = AccountPool({ cacheLifeMs: HOUR })
      const state = decider.evolve(empty, LoginsListed.make({ credentials: ["a"] }))
      const grown = Option.getOrThrow(grownLifetime("anthropic", "implementor"))
      const asked = (promptTokens: number) =>
        Effect.map(Effect.orDie(decider.decide(state, PlaceRequest.make({ sessionID: "s", kind: "primary", cacheLifeMs: 5 * MINUTE, grown, promptTokens }), T0)), (events) =>
          events.filter((event): event is RequestPlaced => event._tag === "RequestPlaced").map((event) => event.cacheLifeMs),
        )
      expect(yield* asked(90_100)).toEqual([HOUR])
      expect(yield* asked(60_000)).toEqual([5 * MINUTE])
    }))
})
