// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A subagent's question and its answer in the Prime transcript on the simulated TUI (sim-tui/), at its first SEEDS
// seeds, in both transcripts: the answerer's (the question letter, then its `answer_subagent` call) and the asker's
// (its `ask_orchestrator` call, then the answer letter). The calls read as any call's row, and each letter as the
// host's own notice row, its glyph and words: Prime draws neither as a row of its own.
import { Effect, Schema } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, text } from "../../sim-tui/server.ts"
import type { Question } from "../../mods/questions/question.ts"
import { askedLetterOf, letterOf, type Letter } from "../../mods/questions/reply.ts"

const FILE = "cmd/prime/prime-question-rows.sim.test.tsx"
/** Seeds this file runs: a seed plays both transcripts. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = {
  file: FILE,
  plugins: ["cmd/prime"],
  width: 72,
  height: 40,
  // Each call its own row, as the frame reads them; the default (low) folds a turn's calls into one.
  config: { session: { verbosity: "medium" } },
}

App.bootTest(BOOT)

const QUESTION: Question = {
  id: "q1",
  sessionID: "ses_child",
  question: "May an exit code above 125 pass through as is?",
  options: [{ label: "map it to 1" }, { label: "pass it through" }],
  assume: "map it to 1",
  askedAt: 0,
}
const ANSWER = "No: above 125 it is a bug, throw before the run starts."
const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
/** A letter as the server holds it: its metadata as JSON. */
const held = (letter: Letter) => ({ text: letter.text, description: letter.description, metadata: asJson(letter.metadata) })
/** The question letter the answerer gets, and the answer letter the asker gets, as the questions mod writes them. */
const questionLetter = askedLetterOf({ sessionID: "ses_child", name: "implementor exit-code" }, [QUESTION], "Answer from the documents.")
const answerLetter = letterOf([{ question: QUESTION, answer: ANSWER }])
const ANSWERER = "Answer the worker."
const ASKER = "Start on the exit code."
const ANSWERED = "Answered it."
const GOING_ON = "Going on as assumed."

const model: Model = ({ text: prompt, step }) => {
  if (prompt === ANSWERER)
    return [[called({ id: "call_reply", tool: "answer_subagent", input: { answers: [{ id: "ses_child:q1", text: ANSWER }] }, output: "Answered ses_child:q1." })], [text(ANSWERED)]][step] ?? []
  return [
    [called({ id: "call_put", tool: "ask_orchestrator", input: { questions: [{ question: QUESTION.question, options: [{ label: "map it to 1" }, { label: "pass it through" }], assume: QUESTION.assume }] }, output: `Asked in the background; nobody has answered yet:\n- q1: ${QUESTION.question} · assuming map it to 1` })],
    [text(GOING_ON)],
  ][step] ?? []
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The transcript's lines: after the session's header to the composer, the ends trimmed and the blank tail dropped. */
const transcript = (frame: ReadonlyArray<string>) => {
  const lines = frame.map((line) => line.trimEnd())
  const start = lines.findIndex((line) => line.startsWith("  cwd ")) + 1
  const composer = lines.findLastIndex((line) => line === " ┃")
  const shown = lines.slice(start, composer)
  return shown.slice(shown.findIndex((line) => line !== ""), shown.findLastIndex((line) => line !== "") + 1)
}

seeded("the question and answer calls read as call rows and their letters as the host's notice rows, in both transcripts", ({ seed, expect }) =>
  App.seed(BOOT, { key: "prime-question-rows", seed, model, title: () => "questions" }, (tui) =>
    Effect.gen(function* () {
      // The answerer: the question letter arrived, then it answers with a call.
      const root = tui.server.session({ title: "Root" })
      tui.server.notice(root, held(questionLetter))
      yield* tui.navigate(root)
      yield* tui.type(ANSWERER)
      yield* tui.press({ name: "enter" })
      yield* tui.until("answered", has(ANSWERED))
      yield* tui.advance(500)
      const answerer = transcript(tui.text())
      // The asker: it asked with a call and went on, then the answer letter arrived.
      const child = tui.server.session({ title: "Child" })
      tui.server.enqueue(child, ASKER, "steer")
      yield* tui.advance(3_000)
      tui.server.notice(child, held(answerLetter))
      yield* tui.navigate(child)
      yield* tui.until("the answer letter", has(GOING_ON))
      yield* tui.advance(500)
      const asker = transcript(tui.text())
      expect(answerer).toEqual([
        "  ◈ implementor exit-code asks · May an exit code above 125 pass",
        "    through as is?",
        "",
        " ┃ Answer the worker.",
        "",
        "  ● Answered a subagent ses_child:q...bug, throw before the run starts.",
        "",
        "  Answered it.",
        "                                                10:00 AM ET · 15:00 UTC",
      ])
      expect(asker).toEqual([
        " ┃ Start on the exit code.",
        "",
        "  ● Asked the orchestrator May an e...ode above 125 pass through as is?",
        "",
        "  Going on as assumed.",
        "                                                10:00 AM ET · 15:00 UTC",
        "",
        "  ◈ answered q1 · No: above 125 it is a bug, throw before the run",
        "    starts. · ≠ differs from the assumption",
      ])
    }),
  ),
)

App.closeTest()
