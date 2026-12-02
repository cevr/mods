// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A custom answer belongs to its question, on the simulated TUI (sim-tui/): the fork's real TUI with Prime and the
// questions plugin, in front of the server double. The owner's report (2026-11-25): one ask_user_async call put
// three questions, each with two choices; he picked a choice on the first, typed his own answer on the second, and
// the third showed that text as its own answer. Here, as he did, with the session idle and with a turn running.
import { Effect, Option, Schema } from "effect"
import { type Open, QUESTIONS, type Question } from "@dotfiles/opencode-questions/question"
import { GLYPH } from "@dotfiles/opencode-questions/tray"
import * as App from "../../sim-tui/app.ts"
import { type Model, type Rpc, stall, text } from "../../sim-tui/server.ts"

const FILE = "cmd/questions/questions-draft.sim.test.tsx"
/** Seeds this file runs: each boots a session and answers three questions, so 1 keeps the file within its 5 s. */
const SEEDS = 1
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/questions"], width: 100, height: 40 }

App.bootTest(BOOT)

const TYPED = "port four thousand"
const Asked = Schema.Struct({ sessionIDs: Schema.NonEmptyArray(Schema.String) })
/** One ask_user_async call's three questions, each with two choices (the assumed one first). */
const asked = (sessionID: string): ReadonlyArray<Question> => [
  { id: "q1", sessionID, header: "Port", question: "Which port should the dev server use?", options: [{ label: "8080" }, { label: "3000" }], assume: "8080", askedAt: 0 },
  { id: "q2", sessionID, header: "Theme", question: "Which colour theme should the page use?", options: [{ label: "light" }, { label: "dark" }], assume: "light", askedAt: 0 },
  { id: "q3", sessionID, header: "Cache", question: "Should the build keep its cache?", options: [{ label: "keep" }, { label: "drop" }], assume: "keep", askedAt: 0 },
]
const rpc: Rpc = (call) =>
  Schema.decodeUnknownOption(Asked)(call.input).pipe(
    Option.filter(() => call.rpcID === QUESTIONS.id && call.method === "open"),
    Option.map((input) => ({ questions: asked(input.sessionIDs[0]), held: [] }) satisfies Open),
  )

const trayRow = (shown: ReadonlyArray<string>) => shown.findIndex((line) => line.trimStart().startsWith(`${GLYPH} 3 open questions`))
const on = (question: string) => (shown: ReadonlyArray<string>) => shown.some((line) => line.includes(question))

/**
 * Expected red, until the fork's form is fixed: packages/tui/src/routes/session/form.tsx:1347 (fork pin c5e78268), the
 * custom answer's textarea, writes its content through `onContentChange` to `answerField()` read when the event
 * arrives, not the field the textarea was mounted for. His last key and the Enter in one input read move the form on
 * first, so that key's content event writes his text onto the third question. While this is true each case asserts the
 * fault and passes; once the fork keeps the text on its own question the case goes red: set it to false.
 */
const FORK_FAULT = true

/** How he reached his own answer's row on the second question. */
const REACH = { arrows: [{ name: "down" }, { name: "down" }], digit: [{ name: "3" }] } as const

/** The session idle, or with a turn running (the owner's case): its model, and the case's name. */
const SESSION = {
  idle: { busy: false, model: (() => [text("Done.")]) satisfies Model },
  "turn running": { busy: true, model: (() => [text("Working."), stall]) satisfies Model },
} as const

for (const [state, reach] of [
  ["idle", "arrows"],
  ["turn running", "digit"],
] as const)
    seeded(`a choice on the first, his own answer on the second: the third shows none of it (${state}, ${reach})`, ({ seed, expect }) => {
      const { busy, model } = SESSION[state]
      return App.seed(BOOT, { key: `questions-draft-${busy}-${reach}`, seed, model, rpc }, (tui) =>
        Effect.gen(function* () {
          if (busy) {
            yield* tui.type("start")
            yield* tui.press({ name: "enter" })
            yield* tui.until("the turn", on("Working."))
          }
          yield* tui.until("the tray", (shown) => trayRow(shown) >= 0)
          yield* tui.press({ name: "left", shift: true })
          yield* tui.until("the first question", on("Which port"))
          // A choice: Enter on the highlighted one answers it, and the form moves on by itself.
          yield* tui.press({ name: "enter" })
          yield* tui.until("the second question", on("Which colour"))
          for (const key of REACH[reach]) yield* tui.press(key)
          yield* tui.type(TYPED.slice(0, -1))
          yield* tui.advance(300)
          // His last key and the Enter that sends it, in one input read (as a quick Enter, a paste or dictation
          // sends them): the editor's content event for that key comes after the form has moved on.
          yield* tui.type(`${TYPED.slice(-1)}\r`)
          yield* tui.until("the third question", on("keep its cache"))
          yield* tui.advance(2500)
          expect(tui.text().some((line) => line.includes(TYPED))).toBe(FORK_FAULT)
          expect(tui.text().some((line) => line.includes("Type your own answer"))).toBe(!FORK_FAULT)
          // Back on the second, his answer is there as he typed it.
          yield* tui.press({ name: "TAB", shift: true })
          yield* tui.until("the second question again", on("Which colour"))
          expect(tui.text().some((line) => line.includes(TYPED))).toBe(true)
        }),
      ).pipe(Effect.asVoid)
    })

App.closeTest()
