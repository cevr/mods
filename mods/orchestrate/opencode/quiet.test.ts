// Quiet wakes on the Sabbath (acceptance law A): the orchestrate brief inject
// waits out the rest and is sent as one coalesced inject per session a minute
// after it.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { KNOWLTON, rest } from "../sabbath.ts"
import { Remind } from "../service.ts"
import * as OpenCodeSteer from "./steer.ts"

const MINUTE = 60_000
const SABBATH = Date.parse("2026-10-30T23:00:00Z")
const SPAN = rest(SABBATH, KNOWLTON)
const RELEASE = SPAN.end + MINUTE
const settle = () => Effect.promise(() => new Promise<void>((done) => setTimeout(done, 2)))

test("the brief inject over the rest sends nothing until rest end + 1 minute, then one inject per session", async () => {
  expect(SPAN.on).toBe(true)
  const asked: Array<OpenCodeSteer.Synthetic> = []
  await Effect.runPromise(
    TestClock.setTime(SABBATH).pipe(
      Effect.andThen(Effect.gen(function* () {
          yield* Remind.use((remind) =>
            Effect.gen(function* () {
              yield* remind.remind("ses_root", { text: "brief one", description: "row one" })
              yield* remind.remind("ses_root", { text: "brief two", description: "row two" })
              yield* remind.remind("ses_other", { text: "other brief", description: "other row" })
            }),
          )
          expect(asked).toEqual([])
          yield* TestClock.adjust(RELEASE - SABBATH - 1000)
          yield* settle()
          expect(asked).toEqual([])
          yield* TestClock.adjust(1000)
          yield* settle()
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
          yield* settle()
          expect(asked).toHaveLength(2)
        }).pipe(Effect.provide(OpenCodeSteer.remindLayer((input) => Effect.sync(() => void asked.push(input)))))),
      Effect.provide(TestClock.layer()),
    ),
  )
})
