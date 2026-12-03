// A month no reset can move (OpenCode Go's monthly limit, the `1mo` window) is paced on its own even line, the
// week's rule over the month before its reset: a start past the line holds until the line passes the month's use,
// never past its reset. Generated months of greedy demand never run ahead of the line and end near the target.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { dispatchPace } from "./pace.ts"
import type { AccountStatus } from "./status.ts"
import { monthBefore, monthCatchUpAt, monthLineOf, TARGET } from "./weekly-pace.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MONTH_END = Date.parse("2026-12-01T00:00:00Z")

const goAccount = (now: number, month: number, week = 0.1, rolling = 0.1): AccountStatus => ({
  credentialID: "cred_go", live: 1, load: 0, noRoom: false,
  reading: { at: now, usage: { at: now, samples: 1 }, windows: [
    { name: "5h", utilization: rolling, resetAt: now + 2 * HOUR },
    { name: "7d", utilization: week, resetAt: now + 3 * DAY },
    { name: "1mo", utilization: month, resetAt: MONTH_END },
  ] },
})

/** A seeded generator: the same seed, the same sequence. */
const generator = (seed: number) => {
  let state = Math.max((seed * 2654435761) >>> 0, 1)
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
}

describe("a month's spend-evenly line", () => {
  test("a calendar month before its reset, the day clamped to the shorter month", () => {
    expect(monthBefore(MONTH_END)).toBe(Date.parse("2026-11-01T00:00:00.000Z"))
    expect(monthBefore(Date.parse("2026-03-31T12:00:00Z"))).toBe(Date.parse("2026-02-28T12:00:00.000Z"))
    expect(monthBefore(Date.parse("2024-03-31T00:00:00Z"))).toBe(Date.parse("2024-02-29T00:00:00.000Z"))
  })

  test("a start past the month's line holds until the line passes its use; under it the start goes", () => {
    const now = Date.parse("2026-11-10T12:00:00Z")
    const line = monthLineOf(MONTH_END, now)
    expect(line).toBeGreaterThan(0.25)
    expect(line).toBeLessThan(0.45)
    const over = dispatchPace([goAccount(now, line + 0.01)], now, {}, 0, "deepseek-v4.1-flash")
    expect(over).toMatchObject({ ok: false, reasonCode: "quota-limit" })
    const held = Option.getOrThrow(Option.liftPredicate(over, (pace): pace is Extract<typeof over, { readonly ok: false }> => !pace.ok))
    expect(held.reason).toContain("its month past its spend-evenly line")
    const retryAt: number = held.retryAt
    expect(retryAt).toBe(monthCatchUpAt(line + 0.01, MONTH_END, now))
    expect(retryAt).toBeGreaterThan(now)
    expect(retryAt).toBeLessThan(MONTH_END)
    expect(monthLineOf(MONTH_END, retryAt)).toBeGreaterThan(line + 0.01)
    expect(dispatchPace([goAccount(now, line - 0.05)], now, {}, 0, "deepseek-v4.1-flash").ok).toBe(true)
    // A month used beyond what its line ever reaches waits for its reset.
    expect(monthCatchUpAt(TARGET + 0.06, MONTH_END, now)).toBe(MONTH_END)
  })

  test("generated months of greedy demand never run ahead of the line and end within 3 points of the target", () => {
    for (let seed = 1; seed <= 6; seed += 1) {
      const random = generator(seed)
      const start = monthBefore(MONTH_END)
      let used = random() * 0.1
      const cost = 0.002 + random() * 0.003
      for (let now = start; now < MONTH_END; now += HOUR) {
        while (dispatchPace([goAccount(now, used)], now, {}, 0, "deepseek-v4.1-flash").ok) {
          expect(used).toBeLessThanOrEqual(monthLineOf(MONTH_END, now) + 1e-9)
          used += cost
        }
      }
      expect(used).toBeGreaterThan(TARGET - 0.03)
    }
  })
})
