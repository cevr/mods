// The keep-warm decision's law, as properties over generated windows and
// whole waits: no ping while a turn runs, none before the lifetime less its
// margin, none with nothing pending, none past one rewrite's cost, at most one
// a window, and a ping starts a new window. The generator is seeded, so a
// failure prints a window that replays it.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { Decision, dueAt, keepWarm, marginOf, pingCostUsd, pingsUntil, type Prices, rewriteCostUsd, WaitingOn, type Window } from "./keep-warm.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** mulberry32: a small seeded generator, so a property's counterexample replays. */
const generator = (seed: number) => {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1))
  const pick = <A>(items: Arr.NonEmptyReadonlyArray<A>): A => Option.getOrElse(Arr.get(items, int(0, items.length - 1)), () => Arr.headNonEmpty(items))
  return { next, int, pick }
}

/** Opus-like prices, USD per million tokens: write at the 5 minute or the hour rate. */
const prices = (hour: boolean): Prices => ({ input: 5, cacheRead: 0.5, cacheWrite: Option.match(Option.liftPredicate(hour, Boolean), { onNone: () => 6.25, onSome: () => 10 }), output: 25 })
const WORK = WaitingOn.cases.Work.make({ count: 1 })

const windows = (seed: number, count: number): ReadonlyArray<Window> => {
  const g = generator(seed)
  return Array.from({ length: count }, () => {
    const lifetimeMs = g.pick([20_000, 5 * MINUTE, 30 * MINUTE, HOUR, g.int(1_000, 2 * HOUR)])
    const lastRequestAt = g.int(0, 10 * HOUR)
    const waitingOn = g.pick<WaitingOn>([WaitingOn.cases.Turn.make({}), WaitingOn.cases.Nothing.make({}), WaitingOn.cases.Work.make({ count: g.int(0, 3) })])
    const expectedResumeAt = Option.liftPredicate(lastRequestAt + g.int(0, 30 * HOUR), () => g.next() >= 0.5)
    return {
      now: lastRequestAt + g.int(0, lifetimeMs * 2),
      lastRequestAt,
      lifetimeMs,
      cachedTokens: g.pick([0, 1_000, 48_000, 150_000, g.int(0, 900_000)]),
      prices: prices(g.next() < 0.5),
      waitingOn,
      pings: g.int(0, 40),
      expectedResumeAt,
    }
  })
}

const SEED = 20261210
const CASES = windows(SEED, 20_000)
const pings = CASES.flatMap((window) => {
  const decision = keepWarm(window)
  return Decision.match(decision, { None: () => [], LetLapse: () => [], PingAt: ({ at }) => [{ window, at }] })
})

describe("keepWarm", () => {
  test("the generator reaches every answer", () => {
    const tags = new Set(CASES.map((window) => keepWarm(window)._tag))
    expect([...tags].toSorted()).toEqual(["LetLapse", "None", "PingAt"])
    expect(pings.length).toBeGreaterThan(300)
  })

  test("never a ping while a turn runs", () => {
    expect(CASES.filter((window) => window.waitingOn._tag === "Turn" && keepWarm(window)._tag !== "None")).toEqual([])
  })

  test("never before the lifetime less its margin since the newest request", () => {
    expect(pings.filter(({ window, at }) => at < window.lastRequestAt + window.lifetimeMs - marginOf(window.lifetimeMs))).toEqual([])
    // And always before the cache lapses.
    expect(pings.filter(({ window, at }) => at >= window.lastRequestAt + window.lifetimeMs)).toEqual([])
  })

  test("the margin is derived from the lifetime: the owner's 4 of 5 minutes, about 55 of 60, growing with it", () => {
    expect(marginOf(5 * MINUTE)).toBe(MINUTE)
    expect(dueAt(0, HOUR) / MINUTE).toBeCloseTo(54.4, 1)
    const lifetimes = Array.from({ length: 200 }, (_, index) => (index + 1) * 30_000)
    for (const [index, lifetime] of lifetimes.entries()) {
      expect(marginOf(lifetime)).toBeLessThanOrEqual(lifetime / 2)
      for (const before of Option.toArray(Arr.get(lifetimes, index - 1))) expect(marginOf(lifetime)).toBeGreaterThanOrEqual(marginOf(before))
    }
  })

  test("never when nothing pending will resume the session: an idle root with no running work lapses", () => {
    const idle = CASES.filter((window) => window.waitingOn._tag === "Nothing" || (window.waitingOn._tag === "Work" && window.waitingOn.count === 0))
    expect(idle.length).toBeGreaterThan(1_000)
    expect(idle.filter((window) => keepWarm(window)._tag === "PingAt")).toEqual([])
  })

  test("never when the pings until the resume cost more than one rewrite", () => {
    const over = pings.filter(({ window }) => {
      const each = pingCostUsd(window.cachedTokens, window.prices)
      const spend = Option.match(window.expectedResumeAt, {
        onNone: () => (window.pings + 1) * each,
        onSome: (resumeAt) => pingsUntil(window.lastRequestAt, window.lifetimeMs, resumeAt) * each,
      })
      return spend > rewriteCostUsd(window.cachedTokens, window.prices)
    })
    expect(over).toEqual([])
  })

  test("a whole wait: at most one ping a window, each starting a new one, and their sum within one rewrite", () => {
    const g = generator(SEED + 1)
    for (let run = 0; run < 2_000; run++) {
      const lifetimeMs = g.pick([20_000, 5 * MINUTE, HOUR, g.int(10_000, 2 * HOUR)])
      const cachedTokens = g.int(1, 400_000)
      const price = prices(lifetimeMs >= HOUR)
      const resumeAt = g.int(0, 12 * HOUR)
      const expectedResumeAt = Option.liftPredicate(resumeAt, () => g.next() < 0.5)
      let last = 0
      let now = 0
      const sent: Array<number> = []
      while (now < resumeAt) {
        const decision = keepWarm({
          now, lastRequestAt: last, lifetimeMs, cachedTokens, prices: price, waitingOn: WORK, pings: sent.length, expectedResumeAt,
        })
        if (decision._tag !== "PingAt" || decision.at >= resumeAt) break
        now = Math.max(now, decision.at)
        // One ping in the window [last, last + lifetime): the next is due only from the new window.
        expect(now).toBeGreaterThanOrEqual(last + lifetimeMs - marginOf(lifetimeMs))
        expect(now).toBeLessThan(last + lifetimeMs)
        sent.push(now)
        last = now
      }
      expect(sent.length * pingCostUsd(cachedTokens, price)).toBeLessThanOrEqual(rewriteCostUsd(cachedTokens, price) + 1e-12)
      for (const [before, after] of Arr.zip(sent, Arr.drop(sent, 1))) expect(after - before).toBeGreaterThanOrEqual(lifetimeMs / 2)
    }
  })

  test("the numbers: a 100k prefix on Opus, waiting 3 hours", () => {
    const hour = prices(true)
    const short = prices(false)
    // An hour's cache: three pings (about 55, 109, 163 minutes) at $0.0509 each keep it; a rewrite would cost $0.95.
    expect(pingsUntil(0, HOUR, 3 * HOUR)).toBe(3)
    expect(pingCostUsd(100_000, hour)).toBeCloseTo(0.0508, 4)
    expect(rewriteCostUsd(100_000, hour)).toBeCloseTo(0.95, 4)
    // Five minutes: 44 pings at $0.0506 ($2.23) against a $0.575 rewrite: with the resume known, it lapses at once.
    expect(pingsUntil(0, 5 * MINUTE, 3 * HOUR)).toBe(44)
    expect(rewriteCostUsd(100_000, short)).toBeCloseTo(0.575, 4)
    const at = (expectedResumeAt: Option.Option<number>) =>
      keepWarm({ now: 0, lastRequestAt: 0, lifetimeMs: 5 * MINUTE, cachedTokens: 100_000, prices: short, waitingOn: WORK, pings: 0, expectedResumeAt })
    expect(at(Option.some(3 * HOUR))).toEqual(Decision.cases.LetLapse.make({ reason: "costlier" }))
    // Unknown resume: pings while they stay within one rewrite, 11 of them (about 44 minutes), then lapse.
    expect(Math.floor(rewriteCostUsd(100_000, short) / pingCostUsd(100_000, short))).toBe(11)
    expect(at(Option.none())).toEqual(Decision.cases.PingAt.make({ at: 4 * MINUTE }))
  })
})
