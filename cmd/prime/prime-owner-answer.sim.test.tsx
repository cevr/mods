// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The owner's answers to background questions in the Prime transcript on the simulated TUI (sim-tui/), at its first
// SEEDS seeds, from a stored session as a reload reads it: the answer letter the questions mod delivered (two answers
// given together) draws each answer as the owner's prompt draws, under a one-line reply header quoting the question
// it answers (`differs` when the answer is not the assumption), wide and at 37 columns; a click on a header opens
// the question whole, its choices and the assumption. Scrolled so the letter governs the top of the view, it is the
// pin, its header over its answer; scrolled into a later prompt's reply, that prompt takes the pin over.
import { Effect, Schema } from "effect"
import * as App from "../../sim-tui/app.ts"
import type { Model } from "../../sim-tui/server.ts"
import type { Question } from "../../mods/questions/question.ts"
import { letterOf, type Letter } from "../../mods/questions/reply.ts"

const FILE = "cmd/prime/prime-owner-answer.sim.test.tsx"
/** Seeds this file runs: stored sessions only, no model turn. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 72, height: 30 }

App.bootTest(BOOT)

const PORT: Question = {
  id: "q1",
  sessionID: "ses_owner",
  question: "Which port should the dev server use for the preview build on the box?",
  header: "Port",
  options: [{ label: "8080" }, { label: "3000" }],
  assume: "8080",
  askedAt: 0,
}
const FLAG: Question = { id: "q2", sessionID: "ses_owner", question: "Keep the --legacy flag?", assume: "yes", askedAt: 0 }
const PORT_ANSWER = "3000, since the box already serves something on 8080 and the preview must not fight it for the port."
const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
/** A letter as the server holds it: its metadata as JSON. */
const held = (letter: Letter) => ({ text: letter.text, description: letter.description, metadata: asJson(letter.metadata) })
const answers = letterOf([
  { question: PORT, answer: PORT_ANSWER },
  { question: FLAG, answer: "yes" },
])
const ASK = "Start the preview build."
const GOING_ON = "Asked you two questions; going on as assumed."
const LATER = "Now list the steps."
const STEPS = Array.from({ length: 40 }, (_, index) => `- step ${String(index + 1).padStart(2, "0")}`).join("\n")
const model: Model = () => []

/** The transcript's first row, under the one-row top bar: where the pin draws. */
const FIRST = 1
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The transcript's lines: after the session's header to the composer, the ends trimmed and the blank tail dropped. */
const transcript = (frame: ReadonlyArray<string>) => {
  const lines = frame.map((line) => line.trimEnd())
  const start = lines.findIndex((line) => line.startsWith("  cwd ")) + 1
  const composer = lines.findLastIndex((line) => line === " ┃")
  const shown = lines.slice(start, composer)
  return shown.slice(shown.findIndex((line) => line !== ""), shown.findLastIndex((line) => line !== "") + 1)
}
/** The rows from the first reply header on. */
const fromReply = (lines: ReadonlyArray<string>) => lines.slice(lines.findIndex((line) => line.includes("╭─")))

seeded("the owner's answers draw as his prompts do, each under a one-line reply header, wide, at 37 columns and opened", ({ seed, expect }) =>
  App.seed(BOOT, { key: "prime-owner-answer-rows", seed, model, title: () => "answers" }, (tui) =>
    Effect.gen(function* () {
      const session = tui.server.session({ title: "Answers" })
      tui.server.history(session, [{ ask: ASK, steps: [GOING_ON] }])
      tui.server.notice(session, { text: "mail", description: "mail from x", metadata: { source: "mail" } })
      tui.server.notice(session, held(answers))
      tui.server.history(session, [{ ask: LATER, steps: ["Noted."] }])
      yield* tui.navigate(session)
      yield* tui.until("the answers", has("╭─ q2"))
      yield* tui.advance(500)
      const wide = transcript(tui.text())
      // The answer's band and the typed prompt's: the same rail and bold text in the same colours.
      const rowOf = (start: string) => tui.text().findIndex((line) => line.startsWith(start))
      const look = (y: number) =>
        (tui.frame().lines[y]?.spans ?? []).filter((span) => span.text.trim() !== "").map((span) => ({ fg: span.fg, bold: (span.attributes & 1) === 1 }))
      const answerLook = look(rowOf(" ┃ yes"))
      const promptLook = look(rowOf(` ┃ ${ASK}`))
      yield* tui.resize(37, 30)
      yield* tui.advance(500)
      const narrow = transcript(tui.text())
      const header = tui.text().findIndex((line) => line.includes("╭─ q1"))
      yield* tui.mouse({ action: "move", x: 6, y: header })
      yield* tui.mouse({ action: "down", x: 6, y: header })
      yield* tui.mouse({ action: "up", x: 6, y: header })
      yield* tui.until("the header opened", has("options:"))
      yield* tui.advance(300)
      const opened = transcript(tui.text())
      yield* tui.resize(BOOT.width, BOOT.height)
      expect(fromReply(wide)).toEqual([
        " ╭─ q1 · differs · Which port should the dev server use for the previe…",
        " ┃ 3000, since the box already serves something on 8080 and the",
        " ┃ preview must not fight it for the port.",
        "",
        " ╭─ q2 · Keep the --legacy flag?",
        " ┃ yes",
        "",
        ` ┃ ${LATER}`,
        "",
        "  Noted.",
        "                                                10:00 AM ET · 15:00 UTC",
      ])
      // A notice above stands a blank row apart, as a prompt does.
      expect(wide.slice(wide.indexOf("  ✉ 1 message"), wide.indexOf("  ✉ 1 message") + 3)).toEqual(["  ✉ 1 message", "", " ╭─ q1 · differs · Which port should the dev server use for the previe…"])
      expect(answerLook).toHaveLength(2)
      expect(answerLook).toEqual(promptLook)
      expect(answerLook[1]?.bold).toBe(true)
      // 37 columns: only the header's question is cut; the answer wraps whole.
      expect(fromReply(narrow).slice(0, 7)).toEqual([
        " ╭─ q1 · differs · Which port shoul…",
        " ┃ 3000, since the box already",
        " ┃ serves something on 8080 and",
        " ┃ the preview must not fight it",
        " ┃ for the port.",
        "",
        " ╭─ q2 · Keep the --legacy flag?",
      ])
      expect(narrow.every((line) => Array.from(line).length <= 37)).toBe(true)
      expect(narrow.filter((line) => line.includes("…"))).toEqual([" ╭─ q1 · differs · Which port shoul…"])
      // Opened: the question whole, its choices and the assumption, the answer under them as before.
      expect(fromReply(opened).slice(0, 10)).toEqual([
        " ╭─ q1 · differs",
        "    Which port should the dev server",
        "    use for the preview build on the",
        "    box?",
        "    options: 8080 · 3000",
        "    assumed: 8080",
        " ┃ 3000, since the box already",
        " ┃ serves something on 8080 and",
        " ┃ the preview must not fight it",
        " ┃ for the port.",
      ])
    }),
  ),
)

seeded("scrolled into the answers they are the pin, header over answer; a later prompt takes the pin over", ({ seed, expect }) =>
  App.seed(BOOT, { key: "prime-owner-answer-pin", seed, model, title: () => "answers" }, (tui) =>
    Effect.gen(function* () {
      const session = tui.server.session({ title: "Answers" })
      tui.server.history(session, [{ ask: ASK, steps: [GOING_ON] }])
      tui.server.notice(session, held(answers))
      tui.server.history(session, [{ ask: LATER, steps: [STEPS] }])
      yield* tui.navigate(session)
      yield* tui.until("the steps", has("step 40"))
      yield* tui.advance(500)
      const scrollUntil = (name: string, ready: (shown: ReadonlyArray<string>) => boolean) =>
        Effect.gen(function* () {
          for (let step = 0; step < 80; step++) {
            yield* tui.advance(150)
            if (ready(tui.text())) return
            yield* tui.mouse({ action: "scroll", x: 30, y: 12, direction: "up" })
          }
          yield* tui.until(name, ready)
        })
      // Into the later prompt's reply: that prompt is the pin.
      yield* scrollUntil("into the steps", (shown) => /step 0[5-9]/.test(shown[FIRST + 1] ?? ""))
      const intoSteps = tui.text().slice(FIRST, FIRST + 3)
      // Further, into the letter's own rows, its first answer's header scrolled out: the pin is that answer, header over it.
      yield* scrollUntil("into the answers", (shown) => (shown[FIRST] ?? "").startsWith(" ╭─ q1") && (shown[FIRST + 1] ?? "").includes("…") && shown.some((line) => line.startsWith(" ╭─ q2")))
      const intoAnswers = tui.text().slice(FIRST, FIRST + 6)
      // The pinned prompt, and when it was written at its right.
      expect(intoSteps[0]).toMatch(new RegExp(`^ ┃ ${LATER.replace(".", "\\.")} {2,}10:00 AM ET · 15:00 UTC$`))
      expect(intoSteps[1]).toMatch(/^ {2}- step 0\d$/)
      expect(intoAnswers.slice(0, 4)).toEqual([
        " ╭─ q1 · differs · Which port should the dev server use for the previe…",
        " ┃ 3000, since the box already serves somethi…  10:00 AM ET · 15:00 UTC",
        " ╭─ q2 · Keep the --legacy flag?",
        " ┃ yes",
      ])
    }),
  ),
)

App.closeTest()
