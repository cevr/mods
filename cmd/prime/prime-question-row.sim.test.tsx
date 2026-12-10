// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A subagent's question row in the Prime transcript on the simulated TUI (sim-tui/), at a narrow width, at its first
// SEEDS seeds: who asks on a line of its own, short (no lane, no path), muted as a row's title; the question under it
// in the text colour; every wrapped line of both hung under the text after the row's glyph (mods/prime/exchange.ts).
import { Effect, Schema } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, text } from "../../sim-tui/server.ts"
import type { Question } from "../../mods/questions/question.ts"
import { askedLetterOf, type Letter } from "../../mods/questions/reply.ts"

const FILE = "cmd/prime/prime-question-row.sim.test.tsx"
/** Seeds this file runs: a seed reads one question letter. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 60, height: 30 }

App.bootTest(BOOT)

const QUESTION: Question = {
  id: "q1",
  sessionID: "ses_child",
  question: "May an exit code above 125 pass through as is, or must the run reject it before it starts?",
  options: [{ label: "map it to 1" }, { label: "reject the run" }],
  assume: "map it to 1",
  askedAt: 0,
}
const ASKER = "implementor exit-code — map exit codes above 125 to one (lane: /some/where/exit-code)"
const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
const held = (letter: Letter) => ({ text: letter.text, description: letter.description, metadata: asJson(letter.metadata) })
const letter = askedLetterOf({ sessionID: "ses_child", name: ASKER }, [QUESTION], "Answer from the documents.")
const PROMPT = "Answer the worker."
const ANSWERED = "Answered it."

const model: Model = ({ step }) =>
  [[called({ id: "call_reply", tool: "answer_subagent", input: { answers: [{ id: "ses_child:q1", text: "map it to 1" }] }, output: "Answered ses_child:q1." })], [text(ANSWERED)]][step] ?? []

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)

seeded("the question row: a short muted asker line, the question in the text colour under it, every line hung alike", ({ seed, expect }) =>
  App.seed(BOOT, { key: "prime-question-row", seed, model, title: () => "question" }, (tui) =>
    Effect.gen(function* () {
      const root = tui.server.session({ title: "Root" })
      tui.server.notice(root, held(letter))
      yield* tui.navigate(root)
      yield* tui.type(PROMPT)
      yield* tui.press({ name: "enter" })
      yield* tui.until("answered", has(ANSWERED))
      yield* tui.advance(500)
      const frame = tui.text()
      const top = frame.findIndex((line) => line.includes("asks"))
      const end = frame.findIndex((line, index) => index > top && (line.trim() === "" || line.includes(PROMPT)))
      const row = frame.slice(top, end)
      // Who asks, short: no lane, no path, no clause after the dash; the question on the lines under it.
      expect(row[0]?.trim()).toBe("? implementor exit-code asks  ▸")
      expect(row.join("\n")).not.toContain("(lane:")
      expect(row.join("\n")).not.toContain("/some/where")
      expect(row.slice(1).join(" ").replace(/\s+/g, " ").trim()).toBe(QUESTION.question)
      expect(row.length).toBeGreaterThan(2)
      // Every line's text starts at the column the asker's text starts at, after the glyph.
      const column = (row[0] ?? "").indexOf("implementor")
      expect(row.slice(1).map((line) => line.search(/\S/))).toEqual(row.slice(1).map(() => column))
      // The asker line and the question differ in colour.
      const fg = (y: number, text: string) =>
        tui.frame().lines[y]?.spans.find((span) => span.text.includes(text))?.fg
      expect(fg(top, "implementor")).toBeDefined()
      expect(fg(top + 1, "May")).toBeDefined()
      expect(fg(top, "implementor")).not.toEqual(fg(top + 1, "May"))
    }),
  ),
)

App.closeTest()
