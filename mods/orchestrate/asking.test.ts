// The words of a blocking ask (asking.ts): a question to the orchestrator takes no options, and a call that passes
// them is refused with a sentence that says so; the tool's description says the ask blocks; and what the asker
// reads when its wait ends: the answer, its assumption accepted, or the release on its assumption. The world-level
// laws (the asker's turn waits, the release, an interrupt) are in cmd/orchestrate/asking.sim.test.ts.
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { ACCEPT, ANSWER_SUBAGENT_DESCRIPTION, ASK_ORCHESTRATOR_DESCRIPTION, AskOrchestratorInput, optionsRefusal, rawAskOf, settledText } from "./asking.ts"

/** A value as JSON text. */
const jsonOf = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

describe("a question to the orchestrator takes no options", () => {
  test("a call that passes options is refused with a sentence naming them; one without is not", () => {
    const withOptions = { questions: [{ question: "Which port?", options: [{ label: "8080" }, { label: "3000" }], assume: "8080" }] }
    const refusal = optionsRefusal(rawAskOf(withOptions))
    expect(Option.isSome(refusal)).toBe(true)
    expect(Option.getOrElse(refusal, () => "")).toMatch(/options/)
    expect(Option.getOrElse(refusal, () => "")).toMatch(/own words|assum/)
    expect(optionsRefusal(rawAskOf({ questions: [{ question: "Which port?", assume: "8080" }] }))).toEqual(Option.none())
    expect(optionsRefusal(rawAskOf({ withdraw: ["q1"] }))).toEqual(Option.none())
    expect(optionsRefusal(rawAskOf({ questions: [{ question: "Which port?", options: [], assume: "8080" }] }))).toEqual(Option.some(Option.getOrElse(refusal, () => "")))
  })

  test("the tool's input schema has no options field", () => {
    expect(jsonOf(Schema.toJsonSchemaDocument(AskOrchestratorInput))).not.toContain('"options"')
  })
})

describe("the ask blocks", () => {
  test("the description says the call waits for the answer, and never that the asker continues meanwhile", () => {
    expect(ASK_ORCHESTRATOR_DESCRIPTION).toMatch(/blocks/)
    expect(ASK_ORCHESTRATOR_DESCRIPTION).not.toMatch(/in the background|continue at once|Returns immediately/)
    expect(ASK_ORCHESTRATOR_DESCRIPTION).toMatch(/assumption/)
  })

  test("the orchestrator's description names the two ways to answer: its own words, or accepting the assumption", () => {
    expect(ANSWER_SUBAGENT_DESCRIPTION).toContain(`text: "${ACCEPT}"`)
    expect(ANSWER_SUBAGENT_DESCRIPTION).toMatch(/own words/)
  })

  const asked = { id: "q1", question: "Which port?", assume: "8080" }

  test("an answer in the orchestrator's words is the result, marked as differing from the assumption", () => {
    const text = settledText([{ ...asked, state: "answered", answer: "3000", matches: false }])
    expect(text).toContain("A: 3000")
    expect(text).toContain("You proposed: 8080")
    expect(text).toMatch(/differs from your assumption/)
  })

  test("an accepted assumption is the result, said as accepted", () => {
    const text = settledText([{ ...asked, state: "answered", answer: "8080", matches: true }])
    expect(text).toMatch(/accepted your assumption/)
    expect(text).toContain("8080")
  })

  test("a release says plainly that no answer can come and the asker goes on its proposed assumption", () => {
    const text = settledText([{ ...asked, state: "released", reason: "gone" }])
    expect(text).toMatch(/no answer can come/)
    expect(text).toMatch(/go on with your assumption: 8080/)
  })
})
