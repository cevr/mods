// What agy offers on this host, as the models tool's provider is rebuilt from it: read from agy's own list, kept
// briefly, and read again when it is old, so a model agy adds or renames appears without a code change.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { layer as doubles, makeSeen, OFFERED, type Seen } from "./memory/doubles.ts"
import { AgyOffers } from "./offers.ts"
import * as Offers from "./offers.ts"
import { ModelsRead } from "./service.ts"

const run = (body: (offers: AgyOffers["Service"], seen: Seen) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000)
    const seen = yield* makeSeen
    const services = yield* Layer.build(Layer.provide(Offers.layer(), doubles(seen, [])))
    yield* body(Context.get(services, AgyOffers), seen)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))

describe("agy's offered models", () => {
  effectTest(
    "a list is agy's own, kept briefly: a changed list appears once the keep is over, with no code change",
    run((offers, seen) =>
      Effect.gen(function* () {
        expect((yield* offers.offers).models).toEqual(OFFERED)
        // agy renames one model: the kept list still stands while its keep runs...
        yield* Ref.set(seen.models, Option.some(ModelsRead.cases.Listed.make({ models: ["gemini-4-carbon-high", "gemini-fake"] })))
        expect((yield* offers.offers).models).toEqual(OFFERED)
        // ...and the next read after it is agy's new list, not a copy in code.
        yield* TestClock.adjust(`${Offers.OFFERS_KEPT_MS} millis`)
        expect((yield* offers.offers).models).toEqual(["gemini-4-carbon-high", "gemini-fake"])
        // "agy lists nothing" is kept only briefly: a sign-in made after it is read again in half a minute, not five.
        yield* Ref.set(seen.models, Option.some(ModelsRead.cases.Listed.make({ models: [] })))
        yield* TestClock.adjust(`${Offers.OFFERS_KEPT_MS} millis`)
        expect(yield* offers.offers).toEqual({ models: [], why: "agy lists no model on this host" })
        yield* Ref.set(seen.models, Option.some(ModelsRead.cases.Listed.make({ models: ["gemini-4-carbon-high"] })))
        yield* TestClock.adjust(`${Offers.NOTHING_KEPT_MS} millis`)
        expect((yield* offers.offers).models).toEqual(["gemini-4-carbon-high"])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "agy lists nothing: one line says why (not signed in, not installed, no login), never a bare empty list",
    run((offers, seen) =>
      Effect.gen(function* () {
        yield* Ref.set(seen.models, Option.some(ModelsRead.cases.SignedOut.make({})))
        expect(yield* offers.offers).toEqual({ models: [], why: "agy is not signed in on this host, so it offers no model here" })
        yield* TestClock.adjust(`${Offers.OFFERS_KEPT_MS} millis`)
        yield* Ref.set(seen.models, Option.some(ModelsRead.cases.Unavailable.make({ why: "agy did not run: no agy on PATH" })))
        expect(yield* offers.offers).toEqual({ models: [], why: "agy cannot list its models: agy did not run: no agy on PATH" })
        yield* TestClock.adjust(`${Offers.OFFERS_KEPT_MS} millis`)
        yield* Ref.set(seen.logins, [])
        expect((yield* offers.offers).why).toBe("agy has no login on this host, so it offers no model here")
      }),
    ),
    hangGuard("in-memory"),
  )
})