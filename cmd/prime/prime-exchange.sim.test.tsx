// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A subagent's question and its answer, and a step's thoughts, in the Prime transcript on the simulated TUI
// (sim-tui/), at its first SEEDS seeds. The asker's `ask_orchestrator` call and the answerer's `answer_subagent` call
// are one row each, their words whole (mods/prime/exchange.ts): a click opens one, All opens each, into the options,
// the assumption and whether it waits. A step's three thoughts stand between the four calls they came between, a
// short block each (`∴`), cut at two lines below All and whole at All (mods/prime/group.ts `thoughtBlock`).
import { Effect, Schema } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, ranRead, ranShell, reasoning, text } from "../../sim-tui/server.ts"
import type { Question } from "../../mods/questions/question.ts"
import { askedLetterOf, letterOf, type Letter } from "../../mods/questions/reply.ts"

const FILE = "cmd/prime/prime-exchange.sim.test.tsx"
/** Seeds this file runs: a seed plays one turn of four steps and cycles the levels. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = {
  file: FILE,
  plugins: ["cmd/prime"],
  width: 72,
  height: 50,
  // Each call its own row, as the frame reads them; the default (low) folds a turn's calls into one.
  config: { session: { verbosity: "medium" } },
}

App.bootTest(BOOT)

const ASK = "Fix the exit-code fallback."
const QUESTION = {
  question: "May an exit code outside 1..125 fall back to 1, or must the run reject it before it starts?",
  options: [{ label: "map it to 1" }, { label: "reject the run" }],
  assume: "map it to 1",
}
const RECEIPT = `Asked in the background; nobody has answered yet:\n- q1: ${QUESTION.question} · assuming map it to 1`
const FIRST =
  "The exit code maps through exitOf; 126 and 127 are the shell's own, so they stay as they are and never reach the guard, which only sees what the run itself returns."
const SECOND = "So a code above 125 must not pass."
const THIRD = "The test for the guard path is missing: add it before the change, then run the suite once more."
const DONE = "Fixed."

const LETTER_QUESTION: Question = {
  id: "q1",
  sessionID: "ses_child",
  question: "May an exit code above 125 pass through as is?",
  options: [{ label: "map it to 1" }, { label: "pass it through" }],
  assume: "map it to 1",
  askedAt: 0,
}
const LETTER_ANSWER = "No: above 125 it is a bug, throw before the run starts."
/** The question letter the answerer gets, and the answer letter the asker gets, as the questions mod writes them. */
const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
/** A letter as the server holds it: its metadata as JSON. */
const held = (letter: Letter) => {
  return { text: letter.text, description: letter.description, metadata: asJson(letter.metadata) }
}
const questionLetter = askedLetterOf({ sessionID: "ses_child", name: "implementor exit-code" }, [LETTER_QUESTION], "Answer from the documents.")
const answerLetter = letterOf([{ question: LETTER_QUESTION, answer: LETTER_ANSWER }])
const ANSWERER = "Answer the worker."
const ASKER = "Start on the exit code."
const ANSWERED = "Answered it."
const GOING_ON = "Going on as assumed."

const notices: Model = ({ text: prompt, step }) => {
  if (prompt === ANSWERER)
    return [[called({ id: "call_reply", tool: "answer_subagent", input: { answers: [{ id: "ses_child:q1", text: LETTER_ANSWER }] }, output: "Answered ses_child:q1." })], [text(ANSWERED)]][step] ?? []
  if (prompt === ASKER)
    return [
      [called({ id: "call_put", tool: "ask_orchestrator", input: { questions: [{ question: LETTER_QUESTION.question, options: [{ label: "map it to 1" }, { label: "pass it through" }], assume: "map it to 1" }] }, output: `Asked in the background; nobody has answered yet:\n- q1: ${LETTER_QUESTION.question} · assuming map it to 1` })],
      [text(GOING_ON)],
    ][step] ?? []
  return []
}

const model: Model = ({ step }) =>
  [
    [called({ id: "call_ask", tool: "ask_orchestrator", input: { questions: [QUESTION] }, output: RECEIPT })],
    [called({ id: "call_answer", tool: "answer_subagent", input: { answers: [{ id: "ses_child:q1", text: "Yes, only above 125; a negative code is a bug: throw." }] }, output: "Answered ses_child:q1." })],
    [
      ranRead({ id: "call_a", path: "exit.ts", output: "export const exitOf = 1" }),
      reasoning(FIRST),
      ranRead({ id: "call_b", path: "run.ts", output: "run()" }),
      reasoning(SECOND),
      ranShell({ id: "call_c", command: "rg exitOf", output: "exit.ts" }),
      reasoning(THIRD),
      ranShell({ id: "call_d", command: "bun test exit", output: "1 pass" }),
    ],
    [text(DONE)],
  ][step] ?? []

/** The transcript's lines from the prompt to the model's last words, the blank ones dropped and the ends trimmed. */
const transcript = (frame: ReadonlyArray<string>): ReadonlyArray<string> => {
  const start = frame.findIndex((line) => line.includes(ASK))
  const end = frame.findIndex((line) => line.includes(DONE))
  return frame
    .slice(start, end + 1)
    .values()
    .map((line) => line.trimEnd())
    .toArray()
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const ctrlO = { name: "o", ctrl: true } as const

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-exchange", seed, model, title: () => "exchange" }, (tui) =>
    Effect.gen(function* () {
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("done", has(DONE))
      // Ctrl+O to All, wherever the level stands (the plugin keeps it across seeds): All opens each row.
      for (const _ of [1, 2, 3]) {
        if (has("▾")(tui.text())) break
        yield* tui.press(ctrlO)
        yield* tui.advance(500)
      }
      const all = transcript(tui.text())
      yield* tui.press(ctrlO)
      yield* tui.until("overview", (frame) => !has("▾")(frame) && has("Read 1 file")(frame))
      const overview = transcript(tui.text())
      yield* tui.press(ctrlO)
      yield* tui.until("details", has("Read exit.ts"))
      const details = transcript(tui.text())
      // A click on the question's row opens it in place at Details; a second closes it.
      const at = tui.text().findIndex((line) => line.includes("? asked the orchestrator"))
      yield* tui.mouse({ action: "down", x: 6, y: at })
      yield* tui.mouse({ action: "up", x: 6, y: at })
      yield* tui.until("opened", has("waiting · going on as assumed"))
      yield* tui.mouse({ action: "down", x: 6, y: at })
      yield* tui.mouse({ action: "up", x: 6, y: at })
      yield* tui.until("closed", (frame) => !has("waiting · going on as assumed")(frame))
      return { all, overview, details }
    }),
  )

const QUESTION_ROW = [
  "  ? asked the orchestrator  May an exit code outside 1..125 fall back",
  "  to 1, or must the run reject it before it starts?  ▸",
]
const ANSWER_ROW = ["  ↳ answered ses_child:q1  Yes, only above 125; a negative code is a", "  bug: throw.  ▸"]

seeded("the question and the answer are one row each, whole, opened at All or by a click; each thought stands between its calls", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* play(seed)
    expect(frames.details).toEqual([
      ` ┃ ${ASK}`,
      "",
      ...QUESTION_ROW,
      ...ANSWER_ROW,
      "",
      "  ● Read exit.ts",
      "",
      "  ∴ The exit code maps through exitOf; 126 and 127 are the shell's",
      "    own, so they stay as they are and never reach the guard, which…",
      "  ● Read run.ts",
      "",
      `  ∴ ${SECOND}`,
      "  ● Ran rg exitOf",
      "    │ exit.ts",
      "",
      "  ∴ The test for the guard path is missing: add it before the change,",
      "    then run the suite once more.",
      "  ● Ran bun test exit",
      "    │ 1 pass",
      "",
      `  ${DONE}`,
    ])
    expect(frames.all.slice(0, 10)).toEqual([
      ` ┃ ${ASK}`,
      "",
      "  ? asked the orchestrator  May an exit code outside 1..125 fall back",
      "  to 1, or must the run reject it before it starts?  ▾",
      "  │ options  map it to 1 · reject the run",
      "  │ assumes  map it to 1",
      "  │ waiting · going on as assumed",
      "  ↳ answered ses_child:q1  Yes, only above 125; a negative code is a",
      "  bug: throw.  ▾",
      "",
    ])
    // At All each thought is whole.
    expect(frames.all.filter((line) => /^ {2}[∴ ] {1,3}\S/.test(line) && !line.includes("─"))).toEqual([
      "  ∴ The exit code maps through exitOf; 126 and 127 are the shell's",
      "    own, so they stay as they are and never reach the guard, which",
      "    only sees what the run itself returns.",
      `  ∴ ${SECOND}`,
      "  ∴ The test for the guard path is missing: add it before the change,",
      "    then run the suite once more.",
    ])
    expect(frames.overview).toEqual([
      ` ┃ ${ASK}`,
      ...QUESTION_ROW,
      ...ANSWER_ROW,
      "  ● Read 1 file",
      "  ∴ The exit code maps through exitOf; 126 and 127 are the shell's",
      "    own, so they stay as they are and never reach the guard, which…",
      "  ● Read 1 file",
      `  ∴ ${SECOND}`,
      "  ● Ran 1 command",
      "  ∴ The test for the guard path is missing: add it before the change,",
      "    then run the suite once more.",
      "  ● Ran 1 command",
      `  ${DONE}`,
    ])
  }),
)

/** The lines of the frame from `from` to `to`, the ends trimmed. */
const between = (frame: ReadonlyArray<string>, from: string, to: string) => {
  const start = frame.findIndex((line) => line.includes(from))
  const end = frame.findIndex((line) => line.includes(to))
  return frame.slice(start, end + 1).map((line) => line.trimEnd())
}

seeded("the question and the answer a notice carries are one row each, opened at All or by a click, in both transcripts", ({ seed, expect }) =>
  App.seed(BOOT, { key: "prime-exchange-notices", seed, model: notices, title: () => "notices" }, (tui) =>
    Effect.gen(function* () {
      // The answerer: the question letter arrived, then it answers with a call.
      const root = tui.server.session({ title: "Root" })
      tui.server.notice(root, held(questionLetter))
      yield* tui.navigate(root)
      yield* tui.type(ANSWERER)
      yield* tui.press({ name: "enter" })
      yield* tui.until("answered", has(ANSWERED))
      yield* tui.advance(500)
      const answerer = between(tui.text(), "implementor exit-code asks", ANSWERED)
      const at = tui.text().findIndex((line) => line.includes("implementor exit-code asks"))
      yield* tui.mouse({ action: "down", x: 6, y: at })
      yield* tui.mouse({ action: "up", x: 6, y: at })
      yield* tui.until("question opened", has("│ answered  No: above 125"))
      const opened = between(tui.text(), "implementor exit-code asks", ANSWERED)
      // The asker: it asked with a call and went on, then the answer letter arrived; the TUI opens it after both.
      const child = tui.server.session({ title: "Child" })
      tui.server.enqueue(child, ASKER, "steer")
      yield* tui.advance(3_000)
      tui.server.notice(child, held(answerLetter))
      yield* tui.navigate(child)
      yield* tui.until("the answer letter", has("the orchestrator answered q1"))
      yield* tui.advance(500)
      const row = tui.text().findIndex((line) => line.includes("the orchestrator answered q1"))
      const asker = tui.text().slice(row, row + 2).map((line) => line.trimEnd())
      yield* tui.mouse({ action: "down", x: 6, y: row })
      yield* tui.mouse({ action: "up", x: 6, y: row })
      yield* tui.until("answer opened", has("│ ≠ differs from the assumption"))
      const answer = tui.text().slice(row, row + 6).map((line) => line.trimEnd())
      expect(answerer).toEqual([
        "  ? implementor exit-code asks  May an exit code above 125 pass through",
        "  as is?  ▸",
        "",
        ` ┃ ${ANSWERER}`,
        "",
        "  ↳ answered implementor exit-code's q1  No: above 125 it is a bug,",
        "  throw before the run starts.  ≠ assumed  ▸",
        "",
        `  ${ANSWERED}`,
      ])
      expect(opened.slice(0, 6)).toEqual([
        "  ? implementor exit-code asks  May an exit code above 125 pass through",
        "  as is?  ▾",
        "  │ options  map it to 1 · pass it through",
        "  │ assumes  map it to 1",
        "  │ answered  No: above 125 it is a bug, throw before the run starts.",
        "  ≠ differs from the assumption",
      ])
      expect(asker).toEqual(["  ↳ the orchestrator answered q1  No: above 125 it is a bug, throw", "  before the run starts.  ≠ assumed  ▸"])
      expect(answer).toEqual([
        "  ↳ the orchestrator answered q1  No: above 125 it is a bug, throw",
        "  before the run starts.  ≠ assumed  ▾",
        "  │ Q  May an exit code above 125 pass through as is?",
        "  │ options  map it to 1 · pass it through",
        "  │ assumes  map it to 1",
        "  │ ≠ differs from the assumption",
      ])
    }),
  ),
)

App.closeTest()
