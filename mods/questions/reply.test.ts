import { expect, test } from "bun:test"
import { ACCEPT, type Question } from "./question.ts"
import { askedLetterOf, excerpt, letterOf, listed } from "./reply.ts"

const port: Question = {
  id: "q1",
  sessionID: "ses_a",
  question: "Which port should the dev server use?",
  header: "Port",
  assume: "8080",
  askedAt: Date.parse("2026-11-05T15:00:00Z"),
}
const flag: Question = { id: "q2", sessionID: "ses_a", question: "Keep the --legacy flag?", assume: "yes", askedAt: Date.parse("2026-11-05T15:01:00Z") }
const runner: Question = { id: "q4", sessionID: "ses_a", question: "Which test runner?", assume: "bun test", askedAt: Date.parse("2026-11-05T15:02:00Z") }

test("one answer that differs tells the agent to revise, naming question, assumption and answer", () => {
  const letter = letterOf([{ question: port, answer: "3000" }])
  expect(letter.text).toBe(
    [
      "Answer to your background question q1 (asked Nov 5, 2026, 10:00:00 AM EST):",
      "Q: Which port should the dev server use?",
      "You assumed: 8080",
      "A: 3000",
      "This differs from your assumption: revise the work that rests on it, and say what you changed.",
    ].join("\n"),
  )
  expect(letter.description).toBe("answered q1 · 3000 · ≠ differs from the assumption")
  expect(letter.metadata).toEqual({
    source: "questions",
    answers: [{ id: "q1", question: "Which port should the dev server use?", header: "Port", assume: "8080", answer: "3000", matches: false }],
  })
})

test("one answer that is the assumption tells the agent to carry on", () => {
  const letter = letterOf([{ question: { ...port, header: undefined }, answer: " 8080" }])
  expect(letter.text.split("\n").at(-1)).toBe("This is what you assumed: carry on.")
  expect(letter.metadata.answers?.[0]?.matches).toBe(true)
  expect(letter.metadata.answers?.[0]).not.toHaveProperty("header")
})

test("an answer keeps the choices its question offered and whom it was put to, for a reader of the transcript", () => {
  const offered = { ...port, options: [{ label: "8080" }, { label: "3000", description: "the box's free port" }] }
  expect(letterOf([{ question: offered, answer: "3000" }]).metadata.answers?.[0]).toMatchObject({ options: offered.options })
  expect(letterOf([{ question: port, answer: "3000" }]).metadata.answers?.[0]).not.toHaveProperty("to")
  expect(letterOf([{ question: { ...port, to: "ses_root" }, answer: "3000" }]).metadata.answers?.[0]).toMatchObject({ to: "ses_root" })
})

test("an answer that is the choice the assumption names is the assumption: carry on", () => {
  const recommended = { ...port, options: [{ label: "8080 (Recommended)" }, { label: "3000" }], assume: "8080, the dev default" }
  const letter = letterOf([{ question: recommended, answer: "8080 (Recommended)" }])
  expect(letter.text.split("\n").at(-1)).toBe("This is what you assumed: carry on.")
  expect(letter.metadata.answers?.[0]?.matches).toBe(true)
  expect(letterOf([{ question: recommended, answer: "3000" }]).metadata.answers?.[0]?.matches).toBe(false)
})

test("three answers are one letter: each question, assumption and answer, and one line naming what to revise", () => {
  const letter = letterOf([
    { question: port, answer: "3000" },
    { question: flag, answer: "Yes" },
    { question: runner, answer: "vitest" },
  ])
  expect(letter.text).toBe(
    [
      "Answers to your background questions q1, q2 and q4:",
      "",
      "q1 (asked Nov 5, 2026, 10:00:00 AM EST): Which port should the dev server use?",
      "You assumed: 8080",
      "A: 3000",
      "This differs from your assumption.",
      "",
      "q2 (asked Nov 5, 2026, 10:01:00 AM EST): Keep the --legacy flag?",
      "You assumed: yes",
      "A: Yes",
      "This is what you assumed.",
      "",
      "q4 (asked Nov 5, 2026, 10:02:00 AM EST): Which test runner?",
      "You assumed: bun test",
      "A: vitest",
      "This differs from your assumption.",
      "",
      "Revise the work that rests on q1 and q4, and say what you changed; the rest are what you assumed.",
    ].join("\n"),
  )
  expect(letter.description).toBe("answered 3 · q1 3000 ≠ · q2 Yes = · q4 vitest ≠")
  expect(letter.metadata.answers?.map((answer) => [answer.id, answer.matches])).toEqual([
    ["q1", false],
    ["q2", true],
    ["q4", false],
  ])
})

test("several answers all as assumed say carry on; all differing say revise them all", () => {
  expect(letterOf([{ question: port, answer: "8080" }, { question: flag, answer: "yes" }]).text.split("\n").at(-1)).toBe("Each is what you assumed: carry on.")
  expect(letterOf([{ question: port, answer: "3000" }, { question: flag, answer: "no" }]).text.split("\n").at(-1)).toBe(
    "These differ from your assumptions: revise the work that rests on q1 and q2, and say what you changed.",
  )
})

test("a question dismissed beside an answer is named after it, in the same message", () => {
  const letter = letterOf([
    { question: port, answer: "3000" },
    { question: runner, answer: "bun test", dismissed: true },
  ])
  expect(letter.text).toBe(
    [
      "Answer to your background question q1 (asked Nov 5, 2026, 10:00:00 AM EST):",
      "Q: Which port should the dev server use?",
      "You assumed: 8080",
      "A: 3000",
      "This differs from your assumption: revise the work that rests on it, and say what you changed.",
      "",
      "q4 dismissed: your assumption stands (Which test runner? You assumed: bun test)",
    ].join("\n"),
  )
  expect(letter.description).toBe("answered q1 · 3000 · ≠ differs from the assumption · q4 dismissed")
  expect(letter.metadata.dismissed).toEqual(["q4"])
  expect(letter.metadata.answers?.map((answer) => answer.id)).toEqual(["q1"])
})

test("with several answers, the dismissed ones follow the line naming what to revise", () => {
  const letter = letterOf([
    { question: port, answer: "8080" },
    { question: flag, answer: "yes", dismissed: true },
    { question: runner, answer: "bun test" },
  ])
  expect(letter.text).toStartWith("Answers to your background questions q1 and q4:")
  expect(letter.text).toEndWith(
    ["Each is what you assumed: carry on.", "", "q2 dismissed: your assumption stands (Keep the --legacy flag? You assumed: yes)"].join("\n"),
  )
  expect(letter.description).toEndWith("· q2 dismissed")
})

test("the notice line keeps the answer on one line and whole, and marks it as the assumption when it is", () => {
  const long = `line one${" and more".repeat(30)}\nline two`
  const letter = letterOf([{ question: port, answer: long }])
  expect(letter.description).toBe(`answered q1 · ${long.replace("\n", " ")} · ≠ differs from the assumption`)
  expect(letterOf([{ question: port, answer: "8080" }]).description).toBe("answered q1 · 8080 · = as assumed")
})

test("excerpt cuts on code points and leaves short text alone; listed joins with and", () => {
  expect(excerpt("short", 10)).toBe("short")
  expect(excerpt("😀😀😀😀", 3)).toBe("😀😀…")
  expect([listed(["q1"]), listed(["q1", "q2"]), listed(["q1", "q2", "q3"])]).toEqual(["q1", "q1 and q2", "q1, q2 and q3"])
})

// A question letter to an orchestrator (askedLetterOf): no choices, the assumption the subagent proposes and waits
// on, and the two ways to answer: in the orchestrator's own words, or accepting the assumption.
const held = { ...port, sessionID: "ses_child", to: "ses_root", letter: { delivery: "msg_1", sent: false, nudge: "" } }
const asker = { sessionID: "ses_child", name: "worker probe" }

test("a question letter has no Options line, even for a row stored with choices, and names both ways to answer", () => {
  for (const letter of [askedLetterOf(asker, [held], "NUDGE"), askedLetterOf(asker, [{ ...held, options: [{ label: "8080" }, { label: "3000" }] }], "NUDGE")]) {
    expect(letter.text).not.toContain("Options:")
    expect(letter.text).toContain("It proposes: 8080")
    expect(letter.text).toMatch(/waits, blocked, for your answer/)
    expect(letter.text).not.toMatch(/continues on it/)
    expect(letter.text).toContain('answer_subagent({ answers: [{ id: "ses_child:q1", text: "…" }] })')
    expect(letter.text).toContain(`answer_subagent({ answers: [{ id: "ses_child:q1", text: "${ACCEPT}" }] })`)
    expect(letter.text).toMatch(/your own words/)
    expect(letter.text.endsWith("NUDGE")).toBe(true)
  }
})

test("a letter of several questions names both ways for each", () => {
  const letter = askedLetterOf(asker, [held, { ...held, id: "q2", question: "Keep the flag?", assume: "yes" }], "")
  expect(letter.text).not.toContain("Options:")
  expect(letter.text).toContain(`{ id: "ses_child:q1", text: "${ACCEPT}" }, { id: "ses_child:q2", text: "${ACCEPT}" }`)
  expect(letter.text).toMatch(/your own words/)
})
