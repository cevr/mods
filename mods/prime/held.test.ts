// A held row's words on the dock: what holds it and how long is left, at the boundaries of each unit.
import { describe, expect, test } from "bun:test"
import { heldWords, left } from "./held.ts"

const NOW = 1_800_000_000_000
const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const rateLimit = (until: number) => heldWords({ on: "held", what: "rate limit", until }, NOW)

describe("a held row's words", () => {
  test("hours: two units, minutes padded, whole hours alone", () => {
    expect(rateLimit(NOW + 2 * HOUR + 5 * MINUTE)).toBe("held: rate limit · 2h 05m left")
    expect(rateLimit(NOW + HOUR)).toBe("held: rate limit · 1h left")
    expect(rateLimit(NOW + 23 * HOUR + 59 * MINUTE)).toBe("held: rate limit · 23h 59m left")
    expect(rateLimit(NOW + 27 * HOUR)).toBe("held: rate limit · 1d 3h left")
    expect(rateLimit(NOW + 48 * HOUR)).toBe("held: rate limit · 2d left")
  })

  test("minutes: rounded up, so a row with time left never reads 0m", () => {
    expect(rateLimit(NOW + 7 * MINUTE)).toBe("held: rate limit · 7m left")
    expect(rateLimit(NOW + 6 * MINUTE + 1)).toBe("held: rate limit · 7m left")
    expect(rateLimit(NOW + MINUTE)).toBe("held: rate limit · 1m left")
    expect(rateLimit(NOW + 59 * MINUTE + 30 * SECOND)).toBe("held: rate limit · 1h left")
  })

  test("under a minute: seconds, rounded up", () => {
    expect(rateLimit(NOW + MINUTE - 1)).toBe("held: rate limit · 1m left")
    expect(rateLimit(NOW + 59 * SECOND)).toBe("held: rate limit · 59s left")
    expect(rateLimit(NOW + 45 * SECOND)).toBe("held: rate limit · 45s left")
    expect(rateLimit(NOW + 1)).toBe("held: rate limit · 1s left")
  })

  test("exactly due and past due: due now, never a negative", () => {
    expect(rateLimit(NOW)).toBe("held: rate limit · due now")
    expect(rateLimit(NOW - 5 * MINUTE)).toBe("held: rate limit · due now")
    expect(left(NOW - HOUR, NOW)).toBe("due now")
  })

  test("a hold with no time: what holds it alone", () => {
    expect(heldWords({ on: "held", what: "sign-in" }, NOW)).toBe("held: sign-in")
    expect(heldWords({ on: "held", what: "4 agy workers already run" }, NOW)).toBe("held: 4 agy workers already run")
  })

  test("every hold kind with a time counts down the same way", () => {
    expect(heldWords({ on: "held", what: "Sabbath", until: NOW + 3 * HOUR }, NOW)).toBe("held: Sabbath · 3h left")
    expect(heldWords({ on: "held", what: "every signed-in agy login has used its quota", until: NOW + 20 * MINUTE }, NOW)).toBe(
      "held: every signed-in agy login has used its quota · 20m left",
    )
  })
})
