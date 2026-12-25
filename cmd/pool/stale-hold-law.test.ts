// The stale-hold law: a start held on an OLD agy usage reading makes the pool read usage again, within one
// retry time, at most once per reader's own minimum interval however many starts are held; the hold then lifts
// on the NEW reading or stays on it, and a reader that fails says so in the hold's words with its age and error
// class. Red at d169b8fe1d, green after the pool reads on every ask (a quote's included).
import { describe } from "bun:test"
import { Clock, Effect, Option, Ref } from "effect"
import { expect, it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { fromReport } from "../../mods/pool/antigravity/fleet.ts"
import { checkStartGate, GateDecision, WIDTH_RECHECK_MS } from "../../mods/pool/antigravity/gate.ts"
import { LoginRead, READ_EVERY_MS, readings, type Readings, widthsOf } from "../../mods/pool/antigravity/logins.ts"
import { loginsView } from "./antigravity/host.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** Wednesday 2 December 2026, noon in Knowlton: no Sabbath holds a start. */
const T0 = Date.parse("2026-12-02T17:00:00Z")
/** Older than the five-hour window's hold limit (43 min). */
const OLD_MS = 101 * MINUTE
const LOGIN = "law-login-7f3a"

/** Let the detached refresh fibers run; the clock stands still. */
const settle = Effect.forEach(Array.from({ length: 50 }, (_, index) => index), () => Effect.yieldNow, { discard: true })

/** One good read: weekly 30%, five hours `used5`. */
const read = (at: number, used5: number): LoginRead =>
  LoginRead.cases.Read.make({
    windows: [
      { group: "gemini", label: "Gemini Models", span: "7d", used: 0.3, resetAt: T0 + 3.5 * DAY },
      { group: "gemini", label: "Gemini Models", span: "5h", used: used5, resetAt: at + 4 * HOUR },
    ],
  })

const mergedAt = (at: number) => fromReport({ host: "mac", at, readableSignIn: true, limits: [] }, at)

/** The pool's quote (source.ts `quote`: widths with the `held` evidence, then the start gate) at `now`. */
const quoteAt = (kept: Readings, now: number) =>
  Effect.gen(function* () {
    const logins = yield* widthsOf(Option.some(loginsView(kept)), now, "held")
    return checkStartGate({ merged: mergedAt(now), ownBusy: [], peerBusy: [], logins, now, query: {} })
  })

const heldWords = (decision: GateDecision) => GateDecision.match(decision, { Admitted: () => "", Held: ({ reason }) => reason })

/** A login whose reader answers `answers` in order, then repeats the last; `reads` is when each read ran. */
const setup = (answers: ReadonlyArray<(at: number) => LoginRead>) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make<ReadonlyArray<number>>([])
    let next = 0
    const kept = yield* readings({
      labels: Effect.succeed([LOGIN]),
      read: () =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          yield* Ref.update(reads, (all) => [...all, at])
          const answer = answers[Math.min(next, answers.length - 1)] ?? ((now: number) => read(now, 0.1))
          next += 1
          return answer(at)
        }),
    })
    return { kept, reads }
  })

describe("stale hold causes a usage read", () => {
  it.effect("a start held on an old reading makes the pool read again within one retry time; the hold lifts on the new reading", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const { kept, reads } = yield* setup([(at) => read(at, 0.1)])
      yield* kept.refresh
      expect(yield* Ref.get(reads)).toEqual([T0])

      const staleAt = T0 + OLD_MS
      yield* TestClock.setTime(staleAt)
      const first = yield* quoteAt(kept, staleAt)
      expect(first._tag).toBe("Held")
      expect(heldWords(first)).toContain("its last usage reading is 101 min old")
      yield* settle

      // The read happened (the fake clock shows when), within one retry time of the held ask.
      const readAt = yield* Ref.get(reads)
      expect(readAt.length).toBe(2)
      expect(readAt[1]).toBeGreaterThanOrEqual(staleAt)
      expect(readAt[1]).toBeLessThanOrEqual(staleAt + WIDTH_RECHECK_MS)

      // One retry time later the hold lifts, decided on the new reading.
      const retryAt = staleAt + WIDTH_RECHECK_MS
      yield* TestClock.setTime(retryAt)
      const retry = yield* quoteAt(kept, retryAt)
      expect(retry._tag).toBe("Admitted")
      yield* settle
      expect(yield* Ref.get(reads)).toEqual([T0, staleAt])
    }))

  it.effect("a start held on an old reading stays held on the NEW reading, never the old one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const { kept } = yield* setup([(at) => read(at, 0.1), (at) => read(at, 0.95)])
      yield* kept.refresh
      const staleAt = T0 + OLD_MS
      yield* TestClock.setTime(staleAt)
      expect(heldWords(yield* quoteAt(kept, staleAt))).toContain("its last usage reading is 101 min old")
      yield* settle
      const retryAt = staleAt + WIDTH_RECHECK_MS
      yield* TestClock.setTime(retryAt)
      const retry = yield* quoteAt(kept, retryAt)
      const words = heldWords(retry)
      expect(retry._tag).toBe("Held")
      expect(words).toContain("5h:gemini 95%")
      expect(words).not.toContain("old (more than")
      expect(words).not.toContain("101 min old")
      yield* settle
    }))

  it.effect("a reader that fails says so in the hold's words with its age and error class", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const { kept } = yield* setup([
        (at) => read(at, 1.0),
        () => LoginRead.cases.NotRead.make({ why: "fetch failed" }),
      ])
      yield* kept.refresh
      const staleAt = T0 + OLD_MS
      yield* TestClock.setTime(staleAt)
      expect(heldWords(yield* quoteAt(kept, staleAt))).toContain("101 min old")
      yield* settle
      const retryAt = staleAt + WIDTH_RECHECK_MS
      yield* TestClock.setTime(retryAt)
      const words = heldWords(yield* quoteAt(kept, retryAt))
      expect(words).toContain("its last read failed: on its last reading")
      expect(words).toContain("its last usage reading is 103 min old")
      expect(words).toContain("fetch failed")
      yield* settle
    }))

  it.effect("a reader that needs a sign-in says so in the hold's words with its age", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const { kept } = yield* setup([(at) => read(at, 0.1), () => LoginRead.cases.SignedOut.make({})])
      yield* kept.refresh
      const staleAt = T0 + OLD_MS
      yield* TestClock.setTime(staleAt)
      expect(heldWords(yield* quoteAt(kept, staleAt))).toContain("101 min old")
      yield* settle
      const retryAt = staleAt + WIDTH_RECHECK_MS
      yield* TestClock.setTime(retryAt)
      const words = heldWords(yield* quoteAt(kept, retryAt))
      expect(words).toContain("needs a sign-in")
      expect(words).toContain("its last usage reading is 103 min old")
      expect(words).toContain(`bun cmd/pool/signin.ts agy:${LOGIN}`)
      yield* settle
    }))

  it.effect("no read storm: at most one read per reader's own minimum interval however many starts are held", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const { kept, reads } = yield* setup([(at) => read(at, 0.1)])
      yield* kept.refresh
      expect(yield* Ref.get(reads)).toEqual([T0])

      const askMany = (now: number) =>
        Effect.forEach(Array.from({ length: 20 }, (_, index) => index), () => quoteAt(kept, now), { concurrency: 8, discard: true })

      const staleAt = T0 + OLD_MS
      yield* TestClock.setTime(staleAt)
      yield* askMany(staleAt)
      yield* settle
      expect(yield* Ref.get(reads)).toEqual([T0, staleAt])

      // Same window: twenty more held starts, no new read.
      yield* askMany(staleAt + READ_EVERY_MS - 1)
      yield* settle
      expect(yield* Ref.get(reads)).toEqual([T0, staleAt])

      // The next window: one read, not one per held start.
      const nextAt = staleAt + READ_EVERY_MS
      yield* TestClock.setTime(nextAt)
      yield* askMany(nextAt)
      yield* settle
      expect(yield* Ref.get(reads)).toEqual([T0, staleAt, nextAt])

      const all = yield* Ref.get(reads)
      for (let index = 1; index < all.length; index++) expect(all[index]! - all[index - 1]!).toBeGreaterThanOrEqual(READ_EVERY_MS)
    }))
})
