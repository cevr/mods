// The cache lifetime a waiting implementor writes (waiting-lifetime.ts): a subagent implementor whose turn ends with
// background work pending (a shell, a job or a child of its own, as keep-warm counts them) holds the hour for its
// next request at any prompt size; one with none pending keeps today's size rule (>= 80k on Anthropic) untouched; and
// once the hour is chosen it never drops back to five minutes inside the hour it was written for.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { afterUse, atReconcile, atTurnEnd, HOUR_MS, LifetimeChoice } from "./waiting-lifetime.ts"

const T0 = Date.UTC(2026, 11, 9, 15)
const MINUTE = 60_000
const FIVE = 5 * MINUTE
const HOUR = 60 * MINUTE

const set = (until: number) => LifetimeChoice.cases.Set.make({ until })
const keep = (until: number) => LifetimeChoice.cases.Keep.make({ until })
const clear = LifetimeChoice.cases.Clear.make({})
const unchanged = LifetimeChoice.cases.Unchanged.make({})

describe("the waiting implementor's lifetime", () => {
  test("a turn ending with pending work chooses the hour at any time; without pending work the rule is unchanged", () => {
    expect(HOUR_MS).toBe(HOUR)
    expect(atTurnEnd({ now: T0, eligible: true, pending: true, until: Option.none() })).toEqual(set(T0 + HOUR))
    expect(atTurnEnd({ now: T0, eligible: true, pending: false, until: Option.none() })).toEqual(unchanged)
    expect(atTurnEnd({ now: T0, eligible: false, pending: true, until: Option.none() })).toEqual(unchanged)
    expect(atTurnEnd({ now: T0, eligible: false, pending: false, until: Option.none() })).toEqual(unchanged)
  })

  test("a second pending turn end extends the hold to a full hour from then", () => {
    expect(atTurnEnd({ now: T0 + 10 * MINUTE, eligible: true, pending: true, until: Option.some(T0 + HOUR) })).toEqual(set(T0 + 10 * MINUTE + HOUR))
  })

  test("once chosen, the hour is kept until its cache expires and cleared only then (clock)", () => {
    const until = Option.some(T0 + HOUR)
    expect(atReconcile({ now: T0, until })).toEqual(keep(T0 + HOUR))
    expect(atReconcile({ now: T0 + HOUR - 1, until })).toEqual(keep(T0 + HOUR))
    expect(atReconcile({ now: T0 + HOUR, until })).toEqual(clear)
    expect(atTurnEnd({ now: T0 + HOUR - 1, eligible: true, pending: false, until })).toEqual(keep(T0 + HOUR))
    expect(atTurnEnd({ now: T0 + HOUR, eligible: true, pending: false, until })).toEqual(clear)
  })

  test("a request or ping that uses the cache extends the hold to at least that cache's expiry", () => {
    const until = Option.some(T0 + HOUR)
    expect(afterUse({ until: Option.none(), at: T0 + 30 * MINUTE, ttlMs: HOUR })).toEqual(Option.none())
    expect(afterUse({ until, at: T0 + 30 * MINUTE, ttlMs: HOUR })).toEqual(Option.some(T0 + 90 * MINUTE))
    expect(afterUse({ until, at: T0 + 10 * MINUTE, ttlMs: FIVE })).toEqual(until)
    expect(afterUse({ until, at: T0 + 55 * MINUTE, ttlMs: HOUR })).toEqual(Option.some(T0 + 115 * MINUTE))
  })

  test("over random clock steps the hour is never cleared while its cache is live", () => {
    const random = (seed: number) => {
      let state = seed
      return (n: number) => {
        state = (state * 1103515245 + 12345) % 2147483648
        return state % n
      }
    }
    const step = (kind: number, now: number, until: Option.Option<number>, next: (n: number) => number): Option.Option<number> => {
      if (kind === 0) {
        const decision = atTurnEnd({ now, eligible: true, pending: true, until })
        if (decision._tag === "Set") return Option.some(decision.until)
        return until
      }
      if (kind === 1) {
        const decision = atTurnEnd({ now, eligible: true, pending: false, until })
        if (decision._tag === "Clear") {
          expect(Option.exists(until, (value) => now >= value)).toBe(true)
          return Option.none()
        }
        return until
      }
      if (kind === 2) {
        const decision = atReconcile({ now, until })
        if (decision._tag === "Clear") {
          expect(Option.exists(until, (value) => now >= value)).toBe(true)
          return Option.none()
        }
        return until
      }
      let ttlMs = FIVE
      if (next(2) === 0) ttlMs = HOUR
      return afterUse({ until, at: now, ttlMs })
    }
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed)
      let now = T0
      let until = Option.none<number>()
      for (let index = 0; index < 40; index++) {
        now += next(30) * MINUTE
        until = step(next(4), now, until, next)
        if (Option.isSome(until) && now < until.value) expect(until.value).toBeGreaterThan(now)
      }
    }
  })
})

describe("the cost of the hour against five minutes (55.9k prompt, gaps 5-60 min)", () => {
  const P = 55_900
  // Anthropic's write rates: five minutes at 1.25x input, the hour at 2x. A gap past the cache's lifetime writes again.
  const oneHourWrites = 2 * P
  const fiveMinuteWrites = (gapMin: number): number => {
    if (gapMin > 5) return 2 * 1.25 * P
    return 1.25 * P
  }
  const table = [5, 10, 20, 30, 45, 60].map((gapMin) => ({
    gapMin,
    fiveMinuteWrites: fiveMinuteWrites(gapMin),
    oneHourWrites,
    hourCheaper: oneHourWrites < fiveMinuteWrites(gapMin),
  }))

  test("a single next step after the gap: the hour writes once at 2x, five minutes writes at 1.25x per expiry", () => {
    expect(table).toEqual([
      { gapMin: 5, fiveMinuteWrites: 69_875, oneHourWrites: 111_800, hourCheaper: false },
      { gapMin: 10, fiveMinuteWrites: 139_750, oneHourWrites: 111_800, hourCheaper: true },
      { gapMin: 20, fiveMinuteWrites: 139_750, oneHourWrites: 111_800, hourCheaper: true },
      { gapMin: 30, fiveMinuteWrites: 139_750, oneHourWrites: 111_800, hourCheaper: true },
      { gapMin: 45, fiveMinuteWrites: 139_750, oneHourWrites: 111_800, hourCheaper: true },
      { gapMin: 60, fiveMinuteWrites: 139_750, oneHourWrites: 111_800, hourCheaper: true },
    ])
  })

  test("the evidence shape: 16 steps each after an expired five-minute cache rewrite 1.118M tokens; the hour writes 111.8k", () => {
    expect({ steps: 16, fiveMinuteWrites: 16 * 1.25 * P, oneHourWrites }).toEqual({
      steps: 16,
      fiveMinuteWrites: 1_118_000,
      oneHourWrites: 111_800,
    })
  })
})
