// The nudge over a stand-in for `session.synthetic`: the laws, and what the
// host is asked: a steered, marked message that wakes the session, its
// description the same line.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { MARK } from "../idle.ts"
import { steerLaws } from "../laws.ts"
import { Remind, Steer } from "../service.ts"
import * as OpenCodeSteer from "./steer.ts"

steerLaws("OpenCode's Steer", (world) => {
  const sent: Array<{ readonly sessionID: string; readonly line: string }> = []
  return {
    layer: OpenCodeSteer.layer((input) =>
      world.refuse === undefined ? Effect.sync(() => void sent.push({ sessionID: input.sessionID, line: input.text })) : Effect.fail(new Error(world.refuse)),
    ),
    sent: () => sent,
  }
})

test("the brief is a steered message carrying its own mark, which starts no turn", async () => {
  const asked: Array<OpenCodeSteer.Synthetic> = []
  // Wednesday, outside the Sabbath's rest, on a fixed clock.
  await Effect.runPromise(
    TestClock.setTime(Date.parse("2026-11-04T15:00:00Z")).pipe(
      Effect.andThen(
        Remind.use((remind) => remind.remind("ses_root", { text: "the brief", description: "the row" })).pipe(
          Effect.provide(OpenCodeSteer.remindLayer((input) => Effect.sync(() => void asked.push(input)))),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(asked).toEqual([
    { sessionID: "ses_root", text: "the brief", description: "the row", metadata: { [OpenCodeSteer.BRIEF_MARK]: true }, delivery: "steer", resume: false },
  ])
})

test("the host is asked for a steered message carrying the mark, which wakes the session", async () => {
  const asked: Array<OpenCodeSteer.Synthetic> = []
  await Effect.runPromise(Steer.use((steer) => steer.nudge("ses_root", "the line")).pipe(Effect.provide(OpenCodeSteer.layer((input) => Effect.sync(() => void asked.push(input))))))
  expect(asked).toEqual([{ sessionID: "ses_root", text: "the line", description: "the line", metadata: { [MARK]: true }, delivery: "steer", resume: true }])
})
