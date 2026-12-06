// The agy start's decision asked and not taken (model.ts `quote`, the acp-agent RPC's `admission`, what pool_available
// says of agy): over generated agy states (the Sabbath or not; one to three logins, some labelled by an email or an
// account id; logins a turn found signed out; workers admitted before; the pool's widths, its fleet's verdict, or no
// pool tracking agy), a start the quote calls running is admitted at once, and one it calls held is held with the same
// reason and until; asking it twice says the same and changes nothing a start or the pool sees.
import { describe, expect } from "bun:test"
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { done, layer as doubles, makeSeen, type Seen } from "./memory/doubles.ts"
import { type PoolWidth, Quote } from "./admission.ts"
import * as Model from "./model.ts"

/** Wednesday 2 December 2026, noon in Knowlton; and the Saturday after it (the Sabbath). */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")
const SATURDAY_NOON = Date.parse("2026-12-05T17:00:00Z")
const LABELS = ["owner.one@example.com", "acct-7f3e9c", "work"]
const SEEDS = 60

/** A seeded generator of small integers. */
const draws = (seed: number) => {
  let state = (seed * 2654435761) >>> 0
  return (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state % n
  }
}

/** Let the workers' fibers run (the clock stands still: only fibers move). */
const settle = Effect.forEach(Arr.range(1, 200), () => Effect.yieldNow, { discard: true })

/** What a start or the pool could see change: the pool calls, reads, homes opened, notes, prompts and hold marks. */
const digest = (seen: Seen) =>
  Effect.all([Ref.get(seen.pool), Ref.get(seen.reads), Ref.get(seen.homes), Ref.get(seen.notes), Ref.get(seen.prompts), Ref.get(seen.holdEnds), Ref.get(seen.open)])

/** A start's answer as a quote would say it: none to run, else held with why and until. */
const expected = (quote: Quote) => Quote.match(quote, { Runs: () => Option.none(), Held: ({ reason, until }) => Option.some({ reason, until }) })

/** One generated agy state, built by the operations a host sees: logins, a turn on them, earlier starts, a pool answer. */
const generated = (seed: number, workers: typeof Model.Workers.Service, seen: Seen) =>
  Effect.gen(function* () {
    const draw = draws(seed)
    const labels = LABELS.slice(0, 1 + draw(3))
    yield* Ref.set(seen.logins, labels)
    const widths: Option.Option<PoolWidth> = Option.liftPredicate(
      { allowed: draw(4) > 0, text: "gemini: 3 running across hosts, the agy logins admit 3 now", logins: labels.map((label) => ({ label, width: draw(4), text: `${label} admits` })) },
      () => draw(5) > 0,
    )
    // A turn (while the pool tracks no agy login) finds some logins signed out: a start passes them over from then on.
    const out = labels.slice(0, draw(labels.length + 1))
    yield* Ref.set(seen.signedOut, out)
    const hold = (_reason: string, until: number) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(Math.max(until - now, 0))))
    yield* Effect.forEach(Arr.take(out, 1), () => Effect.forkChild(workers.turn({ model: Option.none(), sessionID: "ses_turn", prompt: "go", text: () => Effect.void, hold })), { discard: true })
    yield* settle
    yield* Ref.set(seen.widths, widths)
    // Earlier starts, each admitted or held as it came.
    yield* Effect.forEach(Arr.makeBy(draw(5), (n) => `ses_before${n}`), (sessionID) => workers.admit(sessionID), { discard: true })
    yield* settle
    return labels
  })

describe("an agy start's decision, asked and not taken", () => {
  effectTest(
    "over generated agy states, the quote says what a new start then gets (running admitted, held with the same until) and changes nothing",
    Effect.gen(function* () {
      const kinds = yield* Effect.forEach(Arr.range(1, SEEDS), (seed) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Option.getOrElse(Option.liftPredicate(SATURDAY_NOON, () => seed % 7 === 0), () => WEDNESDAY_NOON))
          const seen = yield* makeSeen
          const gate = yield* Deferred.make<boolean>()
          const services = yield* Layer.build(Layer.provide(Model.layer(), doubles(seen, [done("ok", 1, 1)], Effect.asVoid(Deferred.await(gate)))))
          const workers = Context.get(services, Model.Workers)
          const labels = yield* generated(seed, workers, seen)
          const before = yield* digest(seen)
          const first = yield* workers.quote
          const again = yield* workers.quote
          expect([seed, yield* digest(seen)]).toEqual([seed, before])
          expect([seed, again]).toEqual([seed, first])
          expect(first.labels).toEqual(labels)
          expect([seed, yield* workers.admit("ses_new")]).toEqual([seed, expected(first.quote)])
          // A quote now counts that start, as the next start's decision does.
          const next = yield* workers.quote
          expect([seed, yield* workers.admit("ses_next")]).toEqual([seed, expected(next.quote)])
          return Quote.match(first.quote, { Runs: () => "runs", Held: ({ hold }) => hold })
        }).pipe(Effect.scoped, Effect.provide(TestClock.layer())))
      // The generated states reach every hold a start meets here, and an open start.
      expect(["runs", "sabbath", "width", "sign-in"].filter((kind) => !kinds.includes(kind))).toEqual([])
    }),
    hangGuard("in-memory"),
  )
})
