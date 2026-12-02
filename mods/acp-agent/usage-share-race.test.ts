// The usage share's rule over interleavings: however the share's steps of several instances of the plugin interleave
// (each instance's look, claim, read and publish of one login), agy's /usage of that login is read at most once per
// READ_EVERY_MS. A scheduler holds every share step of every instance and lets one go at a time, in an order a seed
// picks; the share is a faithful model of the files' (a claim made only if none is held, removed by the publish).
import { describe, expect } from "bun:test"
import { Context, Deferred, Duration, Effect, Exit, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { layer as doubles, makeSeen } from "./memory/doubles.ts"
import * as Model from "./model.ts"
import { type SharedReading, UsageRead, UsageShare } from "./service.ts"

const LABEL = "main"
const INSTANCES = 3
const SEEDS = 120

/** A seeded choice of one of `n`, the same for the same seed and step. */
const pickOf = (seed: number) => {
  let state = seed * 2654435761 + 1
  return (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state % n
  }
}

/** Lets the fibers that can move move: in-memory steps only, so a bounded number of yields settles them. */
const settle = Effect.repeat(Effect.yieldNow, { times: 200 })

/** One run: `INSTANCES` instances on one share, `minutes` rounds of each asking for its lines, steps ordered by `seed`. */
const run = (seed: number, minutes: number) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-02T17:00:00Z"))
    const readings = yield* Ref.make<ReadonlyMap<string, SharedReading>>(new Map())
    const claims = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
    // The share steps waiting for their turn, each with its go.
    const held = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([])
    const step = <A>(effect: Effect.Effect<A>) =>
      Effect.gen(function* () {
        const go = yield* Deferred.make<void>()
        yield* Ref.update(held, (all) => [...all, Deferred.done(go, Exit.void).pipe(Effect.asVoid)])
        yield* Deferred.await(go)
        return yield* effect
      })
    const shareOf = (who: string) => {
      const share = {
        last: (label: string) => step(Effect.map(Ref.get(readings), (all) => Option.fromUndefinedOr(all.get(label)))),
        claim: (label: string) => step(Ref.modify(claims, (all): readonly [boolean, ReadonlyMap<string, string>] => Option.match(Option.fromUndefinedOr(all.get(label)), { onSome: () => [false, all] as const, onNone: () => [true, new Map(all).set(label, who)] as const }))),
        publish: (label: string, reading: SharedReading) =>
          step(Effect.andThen(Ref.update(readings, (all) => new Map(all).set(label, reading)), Ref.update(claims, (all) => new Map([...all].filter(([key]) => key !== label))))),
        release: (label: string) => step(Ref.update(claims, (all) => new Map([...all].filter(([key, by]) => key !== label || by !== who)))),
      }
      return UsageShare.of(share)
    }
    const seens = yield* Effect.forEach(Array.from({ length: INSTANCES }, (_, index) => index), (index) =>
      Effect.gen(function* () {
        const seen = yield* makeSeen
        yield* Ref.set(seen.logins, [LABEL])
        yield* Ref.set(seen.usage, new Map<string, UsageRead>([[LABEL, UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "5h", used: 0.1 }] })]]))
        const services = yield* Layer.build(Layer.provide(Model.layer(), Layer.merge(doubles(seen, []), Layer.succeed(UsageShare, shareOf(`i${index}`)))))
        return { workers: Context.get(services, Model.Workers), seen }
      }),
    )
    const pick = pickOf(seed)
    for (let minute = 0; minute < minutes; minute += 1) {
      yield* Effect.forEach(seens, (one) => one.workers.lines, { discard: true })
      // Let one held step go at a time, as the seed picks, until none is held after the fibers settle.
      for (;;) {
        yield* settle
        const waiting = yield* Ref.get(held)
        if (waiting.length === 0) break
        const chosen = pick(waiting.length)
        yield* Ref.set(held, waiting.filter((_, index) => index !== chosen))
        yield* Option.getOrElse(Option.fromUndefinedOr(waiting[chosen]), () => Effect.void)
      }
      yield* TestClock.adjust(Duration.minutes(1))
    }
    return (yield* Effect.forEach(seens, (one) => Ref.get(one.seen.reads))).flat().filter((label) => label === LABEL).length
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))

describe("the usage share over interleavings of instances of one login", () => {
  effectTest(
    `however ${INSTANCES} instances' share steps interleave (${SEEDS} seeded orders), a round of all of them reads the login once`,
    Effect.gen(function* () {
      const counts = yield* Effect.forEach(Array.from({ length: SEEDS }, (_, seed) => seed), (seed) => Effect.map(run(seed, 1), (reads) => [seed, reads] as const))
      expect(counts.filter(([, reads]) => reads !== 1)).toEqual([])
    }),
    hangGuard("in-memory"),
  )

  effectTest(
    "over 12 minutes, every round of all of them, the login is read at most once per five minutes: 3 reads",
    Effect.gen(function* () {
      const counts = yield* Effect.forEach(Array.from({ length: 40 }, (_, seed) => seed), (seed) => Effect.map(run(seed, 12), (reads) => [seed, reads] as const))
      expect(counts.filter(([, reads]) => reads !== 3)).toEqual([])
    }),
    hangGuard("in-memory"),
  )
})
