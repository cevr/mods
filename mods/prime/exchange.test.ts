// A subagent's question and its answer, in the asker's transcript and the answerer's: one row each, uncut, that opens
// (a click, or All) into what was asked, the options, the assumption and whether the answer differs from it.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { exchangeLines, exchangeRows as rowsOf, type ExchangeRow, type Same } from "./exchange.ts"
import { groupEntries } from "./group.ts"
import type { Fields, Message, ToolPart } from "./session.ts"

const QUESTION = "May an exit code outside 1..125 fall back to 1, or must the run reject it before it starts?"
const OPTIONS = [{ label: "map it to 1" }, { label: "pass it through" }, { label: "reject the run", description: "fail before it starts" }]
const ASSUME = "map it to 1, with a warning on stderr"
const DIFFERS = "Yes, but only above 125; a negative code is a bug: throw before the run starts."
const ASKER = "implementor exit-code"
const REF = "ses_child:q1"

/** The questions mod's rule as far as these questions need it: the assumption, or the option it starts with. */
const same: Same = (answer, ask) => answer === ask.assume || ask.options.some((option) => option.label === answer && ask.assume.startsWith(option.label))
const exchangeRows = (messages: ReadonlyArray<Message>) => rowsOf(messages, same)

const tool = (id: string, name: string, input: Fields, output: string): ToolPart => ({
  type: "tool",
  id,
  name,
  time: { created: 0, completed: 1 },
  state: { status: "completed", input, content: [{ type: "text", text: output }] },
})
const step = (id: string, part: ToolPart): Message => ({ type: "assistant", id, time: { created: 0, completed: 1 }, content: [part] })
const synthetic = (id: string, metadata: Fields): Message => ({ type: "synthetic", id, time: { created: 2 }, text: "", metadata })

/** The asker's transcript: its ask, and the answer letter to each answer given. */
const asker = (...answers: ReadonlyArray<{ readonly text: string; readonly matches: boolean }>): Message[] => [
  step(
    "m1",
    tool("call_ask", "ask_orchestrator", { questions: [{ question: QUESTION, options: OPTIONS, assume: ASSUME }] }, `Asked in the background; nobody has answered yet:\n- q1: ${QUESTION} · assuming ${ASSUME}`),
  ),
  ...answers.map((answer) => synthetic("m2", { source: "questions", answers: [{ id: "q1", question: QUESTION, assume: ASSUME, answer: answer.text, matches: answer.matches }] })),
]

/** The answerer's transcript: the question letter, and its answer call for each answer given. */
const answerer = (...answers: ReadonlyArray<string>): Message[] => [
  synthetic("m1", { source: "questions", asked: { sessionID: "ses_child", asker: ASKER, questions: [{ ref: REF, id: "q1", question: QUESTION, options: OPTIONS, assume: ASSUME }] } }),
  ...answers.map((answer) => step("m2", tool("call_answer", "answer_subagent", { answers: [{ id: REF, text: answer }] }, `Answered ${REF}.`))),
]

const text = (lines: ReadonlyArray<ReadonlyArray<{ readonly text: string }>>) => lines.map((line) => line.map((run) => run.text).join(""))
const only = (rows: ReadonlyArray<ExchangeRow>, kind: ExchangeRow["kind"]) => {
  const found = rows.filter((row) => row.kind === kind)
  expect(found).toHaveLength(1)
  return found[0]!
}

describe("a subagent's question and its answer", () => {
  for (const [side, messages, who, answeredBy] of [
    ["the asker's", asker({ text: DIFFERS, matches: false }), "asked the orchestrator", "the orchestrator answered q1"],
    ["the answerer's", answerer(DIFFERS), `${ASKER} asks`, `answered ${ASKER}'s q1`],
  ] as const)
    test(`read in ${side} transcript as one row each, uncut, that opens to the options, the assumption and the mark`, () => {
      const rows = exchangeRows(messages)
      const question = only(rows, "question")
      const answer = only(rows, "answer")
      // The overview: one line each, the whole question and the whole answer on it.
      const [questionLine, ...questionRest] = text(exchangeLines(question, "overview"))
      expect(questionRest).toEqual([])
      expect(questionLine).toStartWith(`? ${who}  ${QUESTION}`)
      expect(questionLine).toEndWith("▸")
      const [answerLine, ...answerRest] = text(exchangeLines(answer, "details"))
      expect(answerRest).toEqual([])
      expect(answerLine).toStartWith(`↳ ${answeredBy}  ${DIFFERS}`)
      expect(answerLine).toContain("≠ assumed")
      // Opened (All, or a click): B's body.
      const opened = text(exchangeLines(answer, "all"))
      expect(opened[0]).toEndWith("▾")
      expect(opened).toContain(`│ Q  ${QUESTION}`)
      expect(opened).toContain("│ options  map it to 1 · pass it through · reject the run (fail before it starts)")
      expect(opened).toContain(`│ assumes  ${ASSUME}`)
      expect(opened).toContain("│ ≠ differs from the assumption")
      expect(text(exchangeLines(answer, "details", true))).toEqual(opened)
      const asked = text(exchangeLines(question, "all"))
      expect(asked).toContain(`│ assumes  ${ASSUME}`)
      expect(asked).toContain("│ options  map it to 1 · pass it through · reject the run (fail before it starts)")
    })

  test("an answer that is the assumption reads as assumed, in both transcripts", () => {
    for (const messages of [asker({ text: "map it to 1", matches: true }), answerer("map it to 1")]) {
      const answer = only(exchangeRows(messages), "answer")
      expect(text(exchangeLines(answer, "overview"))[0]).toContain("= as assumed")
      expect(text(exchangeLines(answer, "all"))).toContain("│ = as assumed")
    }
  })

  test("an unanswered question says it waits and goes on as assumed, in both transcripts", () => {
    for (const messages of [asker(), answerer()]) {
      const rows = exchangeRows(messages)
      expect(rows.map((row) => row.kind)).toEqual(["question"])
      expect(text(exchangeLines(rows[0]!, "all"))).toContain("│ waiting · going on as assumed")
    }
  })

  test("a kernel cell's question is a row the cell draws, and leaves the cell's group", () => {
    const cell: ToolPart = {
      type: "tool",
      id: "call_cell",
      name: "kernel",
      time: { created: 0, completed: 1 },
      state: {
        status: "completed",
        input: { code: "await tools.ask_orchestrator(…)" },
        content: [],
        metadata: {
          operations: [
            { tool: "read", status: "completed", input: { path: "a.ts" }, output: "a" },
            { tool: "ask_orchestrator", status: "completed", input: { questions: [{ question: QUESTION, options: OPTIONS, assume: ASSUME }] }, output: `- q1: ${QUESTION} · assuming ${ASSUME}` },
          ],
        },
      },
    }
    const messages = [step("m1", cell), synthetic("m2", { source: "questions", answers: [{ id: "q1", question: QUESTION, assume: ASSUME, answer: DIFFERS, matches: false }] })]
    expect(exchangeRows(messages).map((row) => [row.kind, row.messageID, row.partID])).toEqual([
      ["question", "m1", Option.some("call_cell")],
      ["answer", "m2", Option.none()],
    ])
    expect(groupEntries(messages, "m1", "call_cell").map((entry) => entry.call.tool)).toEqual(["read"])
  })

  test("each row names the message and the call that draws it", () => {
    expect(exchangeRows(asker({ text: DIFFERS, matches: false })).map((row) => [row.kind, row.messageID, row.partID])).toEqual([
      ["question", "m1", Option.some("call_ask")],
      ["answer", "m2", Option.none()],
    ])
    expect(exchangeRows(answerer(DIFFERS)).map((row) => [row.kind, row.messageID, row.partID])).toEqual([
      ["question", "m1", Option.none()],
      ["answer", "m2", Option.some("call_answer")],
    ])
  })
})
