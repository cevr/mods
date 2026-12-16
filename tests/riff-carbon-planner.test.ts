// The riffs' planner order (scripts/riff-planner.ts): the Ultra route, then Antigravity's Carbon, then the root's own
// model; each refusal or hold moves to the next, and the report's first line says which ran and why. Fakes only: the
// starts are a test's answers, no subagent or provider is asked.
import { describe } from "bun:test"
import { Effect, Option, Ref } from "effect"
import { expect, it } from "effect-bun-test"
import { firstLine, nextPlanner, Outcome, outcomeOf, plan, type Planner, PLANNERS } from "../scripts/riff-planner.ts"

const SPENT = "Google AI Ultra: the monthly allowance for other apps is used up until 1 January"
const HELD = "agy: held until 18:00, the Gemini 5-hour window is full"

/** Plans with starts that answer by planner (Ran when not named): the models asked, in order, and the plan. */
const planWith = (answers: Readonly<Record<string, Outcome>>) =>
  Effect.gen(function* () {
    const asked = yield* Ref.make<ReadonlyArray<string>>([])
    const start = (planner: Planner) =>
      Effect.as(
        Ref.update(asked, (all) => [...all, ...Option.toArray(Option.map(planner.start, (one) => one.model))]),
        Option.getOrElse(Option.fromUndefinedOr(answers[planner.id]), () => Outcome.cases.Ran.make({})),
      )
    const done = yield* plan(start)
    return { asked: yield* Ref.get(asked), ...done }
  })

describe("the riffs' planner", () => {
  it.effect("the order is the Ultra route's Carbon, Antigravity's Carbon, the root's own model", () =>
    Effect.sync(() => {
      expect(PLANNERS.map((one) => [one.id, Option.getOrElse(Option.map(one.start, (start) => `${start.agent} ${start.model}`), () => "no start")])).toEqual([
        ["ultra", "general google-ai-plan/gemini-4-carbon"],
        ["antigravity", "agy antigravity/gemini-4-carbon"],
        ["root", "no start"],
      ])
      expect(Option.map(nextPlanner([]), (one) => one.id)).toEqual(Option.some("ultra"))
    }))

  it.effect("the Ultra route runs it when it takes the start, and nothing else is asked", () =>
    Effect.gen(function* () {
      const done = yield* planWith({})
      expect(done.asked).toEqual(["google-ai-plan/gemini-4-carbon"])
      expect(done.line).toBe("Planned by Gemini 4 Carbon on the Google AI Ultra plan.")
    }))

  it.effect("the Ultra route refusing moves to Antigravity's Carbon, and the line says why", () =>
    Effect.gen(function* () {
      const done = yield* planWith({ ultra: outcomeOf(SPENT) })
      expect(done.asked).toEqual(["google-ai-plan/gemini-4-carbon", "antigravity/gemini-4-carbon"])
      expect(done.line).toBe(`Planned by Gemini 4 Carbon through Antigravity, because Gemini 4 Carbon on the Google AI Ultra plan refused: ${SPENT}.`)
    }))

  it.effect("both refused or held: the root's own model plans, kept short, and the first line names both reasons", () =>
    Effect.gen(function* () {
      const done = yield* planWith({ ultra: outcomeOf(SPENT), antigravity: outcomeOf(HELD) })
      expect(done.asked).toEqual(["google-ai-plan/gemini-4-carbon", "antigravity/gemini-4-carbon"])
      expect(done.trail.map((step) => [step.planner.id, step.outcome._tag])).toEqual([["ultra", "Refused"], ["antigravity", "Held"], ["root", "Ran"]])
      expect(done.line).toBe(`Planned by the root's own model, kept short, because Gemini 4 Carbon on the Google AI Ultra plan refused: ${SPENT}; Gemini 4 Carbon through Antigravity was held: ${HELD}.`)
      expect(firstLine(done.trail)).toBe(done.line)
    }))
})
