// The step a `subagent` call names in its `step` field, read for the agent it runs as.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { type Given, roleOf, StepRefused, stepOf } from "./step.ts"

const step = { run: "pc", unit: "auth", round: 2 }
const none = Option.none()
const whyOf = (agent: string, given: Given) =>
  Option.match(Option.liftPredicate(stepOf(agent, given), (read) => read instanceof StepRefused), { onNone: () => "", onSome: (refused) => refused.why })

describe("the step a start names", () => {
  test("a role runs it as itself; an agy worker as the role it names", () => {
    expect(stepOf("implementor", Option.some(step))).toEqual(Option.some({ role: "implementor", ...step }))
    expect(stepOf("verifier", Option.some({ ...step, role: "verifier" }))).toEqual(Option.some({ role: "verifier", ...step }))
    expect(stepOf("agy", Option.some({ ...step, role: "verifier" }))).toEqual(Option.some({ role: "verifier", ...step }))
  })

  test("an agent that runs no step starts without one", () => {
    for (const agent of ["worker", "general", "planner", "explore", "agy"]) expect(stepOf(agent, none)).toEqual(Option.none())
  })

  test("a role without one is refused by its name, with the form to send", () => {
    for (const agent of ["implementor", "verifier"]) {
      expect(whyOf(agent, none)).toContain(`the ${agent} needs \`step\``)
      expect(whyOf(agent, none)).toContain('step: { run: "<run>", unit: "<unit>", round: <n> }')
    }
  })

  test("one that does not read is refused, never guessed", () => {
    const wrong = ["implementor auth r2", {}, { ...step, unit: "Auth layer" }, { ...step, run: "" }, { ...step, round: 0 }, { ...step, round: 1.5 }, { ...step, round: "2" }, { ...step, role: "planner" }]
    for (const each of wrong) expect(whyOf("implementor", Option.some(each))).toContain("does not read")
  })

  test("one of another role, of an agy worker that names none, or of an agent that runs none, is refused", () => {
    expect(whyOf("implementor", Option.some({ ...step, role: "verifier" }))).toContain("start the verifier")
    expect(whyOf("agy", Option.some(step))).toContain("names its `role`")
    expect(whyOf("explore", Option.some(step))).toContain("the explore runs no step")
  })

  test("the role it names, for a start of no particular agent", () => {
    expect(roleOf(Option.some({ ...step, role: "verifier" }))).toEqual(Option.some("verifier"))
    for (const each of [none, Option.some(step), Option.some("verifier auth r1")]) expect(roleOf(each)).toEqual(Option.none())
  })
})
