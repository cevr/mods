// Quiet wakes on the Sabbath (acceptance law A): the orchestrate brief inject
// waits out the rest and is sent as one coalesced inject per session a minute
// after it.
import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { KNOWLTON, rest } from "@dotfiles/decider/sabbath"
import { Remind } from "../service.ts"
import * as OpenCodeSteer from "./steer.ts"

const MINUTE = 60_000
const SABBATH = Date.parse("2026-10-30T23:00:00Z")
const SPAN = rest(SABBATH, KNOWLTON)
const RELEASE = SPAN.end + MINUTE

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
