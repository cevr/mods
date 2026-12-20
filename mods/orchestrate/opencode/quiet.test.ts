// Quiet wakes on the Sabbath (acceptance law A): the orchestrate brief inject
// waits out the rest and is sent as one coalesced inject per session a minute
// after it.
import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { configurePlace, KNOWLTON, type Place, resetPlace, rest } from "@dotfiles/decider/sabbath"
import { Remind } from "../service.ts"
import * as OpenCodeSteer from "./steer.ts"

const MINUTE = 60_000
const SABBATH = Date.parse("2026-10-30T23:00:00Z")
const SPAN = rest(SABBATH, KNOWLTON)
const RELEASE = SPAN.end + MINUTE
const VANCOUVER: Place = { name: "Vancouver, BC", lat: 49.2827, lon: -123.1207, timeZone: "America/Vancouver" }
const AT_VANCOUVER = Date.parse("2026-12-26T22:00:00Z")
const AT_KNOWLTON = Date.parse("2026-12-26T00:00:00Z")

const withVancouver = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.sync(() => configurePlace(VANCOUVER)).pipe(Effect.andThen(body), Effect.ensuring(Effect.sync(resetPlace)))

/** Lets the fibers a clock move woke run to their next wait. */
const settle = Effect.forEach(Array.from({ length: 8 }), () => Effect.yieldNow, { discard: true })

it.effect("the brief inject over the rest sends nothing until rest end + 1 minute, then one inject per session", () => {
  expect(SPAN.on).toBe(true)
  const asked: Array<OpenCodeSteer.Synthetic> = []
  const layer = OpenCodeSteer.remindLayer((input) => Effect.sync(() => void asked.push(input)))
  return Effect.gen(function* () {
    yield* TestClock.setTime(SABBATH)
    yield* Remind.use((remind) =>
      Effect.gen(function* () {
        yield* remind.remind("ses_root", { text: "brief one", description: "row one" })
        yield* remind.remind("ses_root", { text: "brief two", description: "row two" })
        yield* remind.remind("ses_other", { text: "other brief", description: "other row" })
      }),
    )
    expect(asked).toEqual([])
    yield* TestClock.adjust(RELEASE - SABBATH - 1000)
    yield* settle
    expect(asked).toEqual([])
    yield* TestClock.adjust(1000)
    yield* settle
    expect(asked).toHaveLength(2)
    const root = asked.filter((each) => each.sessionID === "ses_root")
    const other = asked.filter((each) => each.sessionID === "ses_other")
    expect(root).toHaveLength(1)
    expect(other).toHaveLength(1)
    expect(root[0]).toMatchObject({ metadata: { [OpenCodeSteer.BRIEF_MARK]: true }, delivery: "steer", resume: false })
    expect(root[0]?.text).toContain("brief one")
    expect(root[0]?.text).toContain("brief two")
    expect(other[0]?.text).toBe("other brief")
    expect(other[0]?.description).toBe("other row")
    yield* TestClock.adjust(10 * MINUTE)
    yield* settle
    expect(asked).toHaveLength(2)
  }).pipe(Effect.provide(layer))
})

it.effect("with Vancouver configured, the brief inject inside Vancouver's rest and after Knowlton's is deferred", () => {
  expect(rest(AT_VANCOUVER, VANCOUVER).on).toBe(true)
  expect(rest(AT_VANCOUVER, KNOWLTON).on).toBe(false)
  const asked: Array<OpenCodeSteer.Synthetic> = []
  const layer = OpenCodeSteer.remindLayer((input) => Effect.sync(() => void asked.push(input)))
  return withVancouver(
    Effect.gen(function* () {
      yield* TestClock.setTime(AT_VANCOUVER)
      yield* Remind.use((remind) => remind.remind("ses_root", { text: "brief in Vancouver's rest", description: "row" }))
      expect(asked).toEqual([])
    }).pipe(Effect.provide(layer)),
  )
})

it.effect("with Vancouver configured, the brief inject inside Knowlton's rest and before Vancouver's is sent at once", () => {
  expect(rest(AT_KNOWLTON, KNOWLTON).on).toBe(true)
  expect(rest(AT_KNOWLTON, VANCOUVER).on).toBe(false)
  const asked: Array<OpenCodeSteer.Synthetic> = []
  const layer = OpenCodeSteer.remindLayer((input) => Effect.sync(() => void asked.push(input)))
  return withVancouver(
    Effect.gen(function* () {
      yield* TestClock.setTime(AT_KNOWLTON)
      yield* Remind.use((remind) => remind.remind("ses_root", { text: "brief before Vancouver's rest", description: "row" }))
      expect(asked).toHaveLength(1)
      expect(asked[0]?.text).toBe("brief before Vancouver's rest")
      expect(asked[0]?.description).toBe("row")
    }).pipe(Effect.provide(layer)),
  )
})
