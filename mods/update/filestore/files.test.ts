import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { appended, KEPT_LINES } from "./log.ts"
import { withFailure } from "./notice.ts"

describe("the update's files", () => {
  test("the log keeps its newest lines", () => {
    expect(appended(Option.none(), "one")).toBe("one\n")
    expect(appended(Option.some("one\n"), "two")).toBe("one\ntwo\n")
    const full = Array.from({ length: KEPT_LINES }, (_, index) => `line ${index}`).join("\n")
    const text = appended(Option.some(full), "newest")
    expect(text.split("\n").filter((line) => line !== "")).toHaveLength(KEPT_LINES)
    expect(text).toStartWith("line 1\n")
    expect(text).toEndWith("newest\n")
  })

  test("the corner's reading carries a failed update, and loses it when it clears", () => {
    const reading = { commits: 4, blocked: false, upstream: "u", build: "314c9607", at: "t" }
    const installed = Option.some("314c9607bf6ca4254f1a7b478a8d5deb15c3b910")
    expect(withFailure(Option.some(reading), Option.some("pool: not loaded"), "now", installed)).toEqual({ ...reading, failed: "pool: not loaded" })
    expect(withFailure(Option.some({ ...reading, failed: "old" }), Option.none(), "now", installed)).toEqual(reading)
    expect(withFailure(Option.none(), Option.some("queue: not loaded"), "now", installed)).toEqual({ commits: 0, blocked: false, upstream: "", build: "", at: "now", failed: "queue: not loaded" })
  })

  test("a reading for a build the host no longer runs is kept as a reading of none, its failure alone", () => {
    const reading = { commits: 384, blocked: true, upstream: "u", build: "41ff1994bf6ca4254f1a7b478a8d5deb15c3b910", at: "t" }
    const installed = Option.some("9f2c1ac9dd84a76069d8e4434fab91a72af68e48")
    expect(withFailure(Option.some(reading), Option.some("guard: not loaded"), "now", installed)).toEqual({
      commits: 0,
      blocked: false,
      upstream: "",
      build: "",
      at: "now",
      failed: "guard: not loaded",
    })
    // Clearing the failure of another build's reading writes none either: the install it belongs to is gone.
    expect(withFailure(Option.some({ ...reading, failed: "old" }), Option.none(), "now", installed)).toEqual({ commits: 0, blocked: false, upstream: "", build: "", at: "now" })
    // A record that is not read names no build: the reading cannot be vouched for, so it counts nothing either.
    expect(withFailure(Option.some(reading), Option.some("pool: not loaded"), "now", Option.none())).toMatchObject({ commits: 0, blocked: false, build: "" })
  })
})
