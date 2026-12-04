// The forecast laws over decisions held in memory: the comparison a live pace
// owes before the limit tally's learner goes (row W9).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { type ForecastCase, forecastLaws, movedOf } from "../laws.ts"

const CASES: ReadonlyArray<ForecastCase> = [
  { name: "a cheap start under the line", today: true, worth: true },
  { name: "a start at the line", today: true, worth: false },
  { name: "a start over the line", today: false, worth: false },
]

forecastLaws("decisions in memory", () => ({ cases: Effect.succeed(CASES), judged: ["a start at the line"] }))

describe("the fixtures that move", () => {
  test("are those whose two decisions differ, in the order given; none when both agree everywhere", () => {
    expect(movedOf(CASES)).toEqual(["a start at the line"])
    expect(movedOf(CASES.filter((each) => each.today === each.worth))).toEqual([])
    expect(movedOf([{ name: "held today, sent by Worth", today: false, worth: true }])).toEqual(["held today, sent by Worth"])
  })
})
