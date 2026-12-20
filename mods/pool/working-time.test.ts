// The weekly pace over working time (pace-sabbath): the rest (@dotfiles/decider/sabbath `rest`) carries only a 2%
// reserve of a week's plan, and the working hours carry the rest evenly.
import { expect, test } from "bun:test"
import { rest } from "@dotfiles/decider/sabbath"
import { dispatchPace } from "./pace.ts"
import type { AccountStatus } from "./status.ts"
import { lineOf, WEEK } from "./weekly-pace.ts"
import { plannedShare, SABBATH_RESERVE } from "./working-time.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
// The rest after Wednesday 2 December 2026: 15 minutes before Friday's sunset at Knowlton to 15 minutes after Saturday's.
const sabbath = rest(Date.parse("2026-12-02T12:00:00Z"))
const LENGTH = sabbath.end - sabbath.start
// A week that resets the Monday after it: the whole rest lies inside.
const resetAt = sabbath.end + 2 * DAY
const from = resetAt - WEEK

test("the rest after 2 December 2026 runs from 15 minutes before Friday's sunset to 15 minutes after Saturday's", () => {
  expect(Math.floor(sabbath.start)).toBe(Date.parse("2026-12-04T20:53:41.861Z"))
  expect(LENGTH / HOUR).toBeCloseTo(24.5, 1)
})

test("a week holding one whole Sabbath plans 98% over its working time and 2% over the Sabbath, 100% by its end", () => {
  expect(SABBATH_RESERVE).toBe(0.02)
  expect(plannedShare(from, resetAt, from)).toBe(0)
  expect(plannedShare(from, resetAt, sabbath.start)).toBeCloseTo((0.98 * (sabbath.start - from)) / (WEEK - LENGTH), 12)
  expect(plannedShare(from, resetAt, sabbath.end) - plannedShare(from, resetAt, sabbath.start)).toBeCloseTo(0.02, 12)
  expect(plannedShare(from, resetAt, resetAt)).toBeCloseTo(1, 12)
})

test("any window, starting or ending in a Sabbath or holding none: 100% by its end, monotonic, at most the reserve's part in a Sabbath", () => {
  const begin = Date.parse("2026-11-26T00:00:00Z")
  for (let start = begin; start < begin + 3 * WEEK; start += 7 * HOUR) {
    for (const length of [5 * HOUR, 2 * DAY, WEEK]) {
      const to = start + length
      let before = plannedShare(start, to, start)
      expect(before).toBe(0)
      for (let at = start + HOUR; at <= to; at += HOUR) {
        const share = plannedShare(start, to, at)
        expect(share).toBeGreaterThanOrEqual(before - 1e-12)
        // An hour inside a rest carries no more than the reserve's hourly part (a window all rest carries it all).
        if (rest(at - 1).on && rest(at - HOUR).on && to - start > LENGTH) expect(share - before).toBeLessThanOrEqual((SABBATH_RESERVE * HOUR) / (LENGTH - HOUR) + 1e-9)
        before = share
      }
      expect(plannedShare(start, to, to)).toBeCloseTo(1, 12)
    }
  }
})

const reading = (used: number, at: number): AccountStatus => ({
  credentialID: "a", live: 0, load: 0, noRoom: false,
  reading: { at, windows: [{ name: "7d", utilization: used, resetAt }, { name: "5h", utilization: 0, resetAt: at + HOUR }] },
})
/** The old line: 99% spread evenly over the whole week, Sabbath included, with 5 points of leeway. */
const oldLine = (at: number) => (0.99 * (at - from)) / WEEK + 0.05

test("just before the Sabbath, a login ahead of the old 7-day line is within its pace", () => {
  const at = sabbath.start - HOUR
  expect(oldLine(at)).toBeCloseTo(0.6069, 3)
  expect(lineOf(resetAt, at)).toBeCloseTo(0.6889, 3)
  expect(dispatchPace([reading(0.65, at)], at, {}, 0.005)).toMatchObject({ ok: true, admission: "ordinary" })
})

test("just after the Sabbath, a login that rested is not behind: the line rose only by the reserve", () => {
  expect(lineOf(resetAt, sabbath.end) - lineOf(resetAt, sabbath.start)).toBeCloseTo(0.99 * 0.02, 9)
  expect(oldLine(sabbath.end) - oldLine(sabbath.start)).toBeCloseTo(0.1443, 3)
})

test("the 5-hour window is unchanged: at 90% it holds until its own reset, in the Sabbath or out of it", () => {
  for (const at of [sabbath.start + HOUR, sabbath.end + DAY]) {
    const five: AccountStatus = { ...reading(0.1, at), reading: { at, windows: [{ name: "7d", utilization: 0.1, resetAt }, { name: "5h", utilization: 0.9, resetAt: at + HOUR }] } }
    expect(dispatchPace([five], at, {}, 0.005)).toMatchObject({ ok: false, retryAt: at + HOUR })
  }
})
