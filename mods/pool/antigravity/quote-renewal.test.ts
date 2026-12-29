// A verdict held on an old agy reading renews it, asked as a start or as a quote (pool_available): the one read that is
// due begins, at most one per login each READ_EVERY_MS, and the next ask is judged on it. The real start gate over the
// real readings, with a counted fake read on a simulated clock.
import { expect } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { it } from "effect-bun-test"
import { Clock, Duration, Effect, FileSystem, Layer, Ref } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { GateDecision, WIDTH_RECHECK_MS } from "./gate.ts"
import { liveSource } from "./live.ts"
import { LoginRead, type LoginsView, READ_EVERY_MS, readings } from "./logins.ts"

const MINUTE = 60_000
const T0 = Date.parse("2026-12-02T12:00:00Z")
const START = { model: "gemini-4-carbon" }
const RENEWS = "a usage read has begun"
const host = Layer.merge(BunServices.layer, FetchHttpClient.layer)
/** Lets a read the ask began, on its own fiber, end. */
const settle = Effect.forEach(Array.from({ length: 200 }), () => Effect.yieldNow, { discard: true })
const reasonOf = (decision: GateDecision) => {
  expect(decision._tag).toBe("Held")
  return GateDecision.match(decision, { Held: ({ reason }) => reason, Admitted: () => "" })
}

/** One login read at T0, asked again `minutes` later; `reads` are the minutes its usage was read at. */
const world = (minutes: number, first: { readonly week: number } = { week: 0.03 }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0)
    const reads = yield* Ref.make<ReadonlyArray<number>>([])
    const week = yield* Ref.make(first.week)
    const fails = yield* Ref.make(false)
    const kept = yield* readings({
      labels: Effect.succeed(["main"]),
      read: () =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          yield* Ref.update(reads, (all) => [...all, (at - T0) / MINUTE])
          if (yield* Ref.get(fails)) return LoginRead.cases.NotRead.make({ why: "test" })
          return LoginRead.cases.Read.make({ windows: [
            { group: "gemini", label: "Gemini Models", span: "7d", used: yield* Ref.get(week), resetAt: T0 + 5 * 24 * 60 * MINUTE },
            { group: "gemini", label: "Gemini Models", span: "5h", used: 0.05, resetAt: T0 + 290 * MINUTE },
          ] })
        }),
    })
    const view: LoginsView = {
      labels: kept.labels,
      seen: Effect.andThen(kept.kick, kept.seen),
      known: kept.seen,
      spends: () => Effect.succeed([]),
      start: Effect.succeed({}),
    }
    const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "agy-renewal-" })
    const source = yield* liveSource({
      profile: `${root}/profile`,
      stateFile: `${root}/state.json`,
      auth: "personal",
      logins: view,
      fleet: { host: "law-host", read: Effect.succeed({ host: "law-host", peers: {}, peerNames: [], ownBusy: [], peerBusy: [] }) },
    })
    yield* kept.refresh
    yield* TestClock.adjust(Duration.minutes(minutes))
    const quote = Effect.map(source.quote!, ({ decision }) => decision)
    return { quote, gate: source.gate(START), reads: Ref.get(reads), week, fails }
  })

it.scoped.layer(host)("a quote held on a 138-minute-old reading begins one read, says so and when to ask again; asked then, it is judged on the new reading", () =>
  Effect.gen(function* () {
    const { quote, reads } = yield* world(138)
    const said = reasonOf(yield* quote)
    expect(said).toContain("138 min old")
    expect(said).toContain(`${RENEWS}: ask again at ${formatNotificationTime(T0 + 138 * MINUTE + WIDTH_RECHECK_MS)}`)
    yield* settle
    expect(yield* reads).toEqual([0, 138])
    yield* TestClock.adjust(Duration.millis(WIDTH_RECHECK_MS))
    expect((yield* quote)._tag).toBe("Admitted")
    yield* settle
    expect(yield* reads).toEqual([0, 138])
  }))

it.scoped.layer(host)("the new reading decides: one past the week's line still holds, for that, and no read begins", () =>
  Effect.gen(function* () {
    const { quote, reads, week } = yield* world(138)
    yield* Ref.set(week, 0.99)
    yield* quote
    yield* settle
    yield* TestClock.adjust(Duration.millis(READ_EVERY_MS))
    const said = reasonOf(yield* quote)
    expect(said).toContain("99%")
    expect(said).not.toContain(RENEWS)
    yield* settle
    expect(yield* reads).toEqual([0, 138])
  }))

it.scoped.layer(host)("ten quotes and ten starts within five minutes of an old reading are one read", () =>
  Effect.gen(function* () {
    const { quote, gate, reads } = yield* world(138)
    // The first asks come at once, before the read they began has ended; the others over the next minutes.
    yield* Effect.all([quote, gate, quote, gate], { concurrency: "unbounded" })
    for (let n = 0; n < 8; n++) {
      yield* quote
      yield* gate
      yield* settle
      yield* TestClock.adjust(Duration.seconds(30))
    }
    expect(yield* reads).toEqual([0, 138])
  }))

it.scoped.layer(host)("a start held on an old reading begins one read and is admitted at its own retry time", () =>
  Effect.gen(function* () {
    const { gate, reads } = yield* world(138)
    const held = yield* gate
    reasonOf(held)
    if (held._tag === "Held") expect(held.retryAt).toBe(T0 + 138 * MINUTE + WIDTH_RECHECK_MS)
    yield* settle
    yield* TestClock.adjust(Duration.millis(WIDTH_RECHECK_MS))
    expect((yield* gate)._tag).toBe("Admitted")
    expect(yield* reads).toEqual([0, 138])
  }))

it.scoped.layer(host)("a renewal that fails leaves the login sending on its last reading (q339), asked as a quote or a start", () =>
  Effect.gen(function* () {
    const { quote, gate, reads, fails } = yield* world(138)
    yield* Ref.set(fails, true)
    reasonOf(yield* quote)
    yield* settle
    expect(yield* reads).toEqual([0, 138])
    yield* TestClock.adjust(Duration.millis(WIDTH_RECHECK_MS))
    expect((yield* quote)._tag).toBe("Admitted")
    expect((yield* gate)._tag).toBe("Admitted")
    expect(yield* reads).toEqual([0, 138])
  }))

it.scoped.layer(host)("a quote on a reading still fresh begins no read, though one is due: admitted, or held by the week's line", () =>
  Effect.gen(function* () {
    const open = yield* world(10)
    expect((yield* open.quote)._tag).toBe("Admitted")
    yield* settle
    expect(yield* open.reads).toEqual([0])
    const full = yield* world(10, { week: 0.99 })
    expect(reasonOf(yield* full.quote)).not.toContain(RENEWS)
    yield* settle
    expect(yield* full.reads).toEqual([0])
  }))
