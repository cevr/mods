// A worker whose wait ends with no stop notice, in the Prime look with the
// orchestrate plugin: it moves a long `sleep 600` (the proof wait) and a short
// `sleep 6` to the background and ends its turn. While both run its row waits
// and the dock (↓ twice on an empty prompt: its caret on the worker's row)
// lists it as active, waiting. The short shell's notice wakes it; it kills the long one with
// shell({ action: "kill", id }), which sends no notice, and ends its turn. Its row then leaves
// the live rows and the dock counts it no more: the host's shell registry no
// longer runs the shell, notice or not. Replayed against OpenCode with a
// scripted model.
// Run: OPENCODE_DEV=<opencode checkout> OPENCODE_DRIVE_MEDIA_DIR=<dir> bunx opencode-drive run scenarios/prime-waiting.ts
//
// It writes, under SCENARIO_OUT:
// - `waiting-rows`: the worker has ended its turn and waits on both shells;
// - `waiting-panel`: the same, the dock's caret on its row;
// - `ended-rows`: it killed the proof wait and ended its turn, its row gone with nothing in flight;
// - `ended-panel`: the same, after Down and a `z` typed into the prompt (the dock has nothing to give the caret);
// - `prime-waiting-requests.json`: each model request.
// Each frame is a `.txt` of its text and a `.json` of its styled lines.
import { Effect, Schedule, Stream } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { litWords, type LitFrame } from "../cmd/prime/dock-lit.ts"
import { dockOf, litText } from "./dock-frame.ts"
import { Llm, OpenCodeDriver } from "./test-driver.ts"
import { inLedgerProject, ledgerOptions } from "../tests/ledger.ts"
import { envelopesInJson } from "../sim/envelopes.ts"

const root = process.cwd()
const out = process.env.SCENARIO_OUT ?? "out"
type Frame = LitFrame
const text = (frame: Frame) => frame.lines.map((l) => l.spans.map((s) => s.text).join("").trimEnd()).join("\n")

type ToolInput = Parameters<typeof Llm.toolCall>[0]["input"]
const call = (id: string, name: string, input: ToolInput) => Stream.make(Llm.toolCall({ index: 0, id, name, input }), Llm.finish("tool-calls"))
const say = (words: string) => Stream.make(Llm.text(words), Llm.finish())
/** The shell IDs the tool results named, in order. */
const shellIDs = (request: string) => [...new Set([...request.matchAll(/(sh_[A-Za-z0-9]+) · /g)].map((match) => match[1]!))]

const ASK = "Prove it in a background worker."
const BRIEF = "Worker brief P."
const STARTED = "Worker started."
const WAITING = "Waiting for the proof."
const STOPPED = "Stopped the proof wait."
const HEARD = "Root heard the worker stopped."

export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV! },
    config: {
      autoupdate: false,
      username: "Demo",
      // A Wednesday afternoon, so the Sabbath never stops the worker.
      plugins: [{ package: `${root}/cmd/orchestrate`, options: { now: "2026-11-04T15:00:00Z", ...ledgerOptions(out) } }],
    },
    tuiConfig: {
      animations: false,
      tabs: { mode: "off" },
      theme: { name: "prime", mode: "dark" },
      plugins: [`${root}/cmd/prime`],
      // Each call its own row, as these frames read them; the default (low) folds a turn's calls into one.
      session: { verbosity: "medium" },
    },
    tui: { viewport: { cols: 120, rows: 40 } },
    project: { git: true, files: { ".opencode/themes/prime.json": readFileSync(`${root}/themes/prime.json`, "utf8") } },
  },
  ({ ui, llm, directory }) =>
    Effect.gen(function* () {
      // The scenario's project: its directory given an origin, registered on the scratch ledger (no project, no rows).
      yield* inLedgerProject(out, directory)
      const requests: Array<string> = []
      yield* llm.serve((request) => {
        const s = JSON.stringify(request)
        if (s.includes("You name conversations")) return say("proof")
        requests.push(s)
        // A worker's request carries its brief but never the parent's prompt.
        if (s.includes(BRIEF) && !s.includes(ASK)) {
          if (!s.includes("call_long"))
            return call("call_long", "shell", { command: "sleep 600", background: true, description: "Wait for proof DONE" })
          if (!s.includes("call_short")) return call("call_short", "shell", { command: "sleep 6", background: true, description: "Short check" })
          // The short shell's stop notice wakes it: it stops the proof wait, which sends no notice.
          if (!envelopesInJson(s).some((each) => each.kind === "shell")) return say(WAITING)
          if (!s.includes("call_kill")) return call("call_kill", "shell", { action: "kill", id: shellIDs(s)[0] ?? "missing" })
          return say(STOPPED)
        }
        if (!s.includes("call_worker"))
          return call("call_worker", "subagent", { description: "Run the proof", prompt: BRIEF, background: true })
        if (s.includes(STOPPED)) return say(HEARD)
        return say(STARTED)
      })
      const dump = Effect.sync(() => writeFileSync(`${out}/prime-waiting-requests.json`, JSON.stringify(requests, null, 2)))
      // `ready` reads the frame's text and the dock's lit words (its caret's highlight, cmd/prime/dock-lit.ts).
      const until = (name: string, ready: (frame: string, lit: ReadonlyArray<string>) => boolean, times = 400) =>
        ui.capture().pipe(
          Effect.flatMap((frame) =>
            ready(text(frame), litWords(frame)) && !text(frame).includes("Finishing startup") ? Effect.void : Effect.fail("pending"),
          ),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times }),
          Effect.tapError(() => ui.capture().pipe(Effect.map((frame) => writeFileSync(`${out}/${name}.timeout.txt`, text(frame))))),
          Effect.tapError(() => dump),
        )
      const save = (name: string) =>
        Effect.gen(function* () {
          const { images: _, ...frame } = yield* ui.capture()
          writeFileSync(`${out}/${name}.txt`, text(frame))
          writeFileSync(`${out}/${name}.json`, JSON.stringify(frame))
          writeFileSync(`${out}/${name}.lit.txt`, litText(litWords(frame)))
          console.log("screenshot:", yield* ui.screenshot(name))
        })
      // The count line under the dock's rule, and the dock holding the keys (its hints show, scenarios/dock-frame.ts); the test asserts both on these frames.
      const lines = (frame: string) => frame.split("\n")
      const holds = (frame: string) => dockOf(lines(frame)).open
      const counted = (frame: string) => lines(frame).some((line) => /^ ◆ \d+ subagents?\b/.test(line))
      const countLine = (count: string) => (frame: string) => lines(frame).some((line) => line.trim() === count)
      const row = (frame: string) => frame.split("\n").some((line) => /Run the proof  ●──◆──○  implement  gpt-sim-model m… +[\dhms ]+  waits on its shell/.test(line))

      yield* ui.submit(ASK)
      // It has said it waits and ended its turn; both shells still run.
      // Its third request asks past both shells: from then a row waiting on its shell is its ended turn, not a call in it.
      const pastShells = () => requests.some((each) => each.includes("call_short"))
      yield* until("waiting-rows", (frame) => frame.includes(STARTED) && pastShells() && row(frame) && countLine("◆ 1 subagent")(frame))
      yield* save("waiting-rows")
      // Down twice: the dock's caret (a highlight) on its tab line, then on the worker's row.
      yield* ui.press("down")
      yield* ui.press("down")
      yield* until("waiting-panel", (frame, lit) => holds(frame) && lit.some((words) => words.startsWith("Run the proof  ")), 50)
      yield* save("waiting-panel")
      yield* ui.press("escape")
      yield* until("waiting-away", (frame) => !holds(frame), 50)
      // The short shell woke it, it killed the proof wait and stopped; the parent heard.
      // Nothing of it is in flight: its row leaves with the count line, at once (no linger).
      yield* until("ended-rows", (frame) => frame.includes(HEARD) && !counted(frame) && !frame.includes("Run the proof  ●"))
      yield* save("ended-rows")
      yield* ui.press("down")
      // Nothing counted, so the dock has no tab to give the caret: Down leaves the frame as it was, no panel popping up.
      // A key typed after it reaching the prompt shows Down was taken first.
      yield* ui.type("z")
      yield* until("ended-panel", (frame) => lines(frame).some((line) => /^ ┃ +z$/.test(line)), 50)
      yield* save("ended-panel")
      yield* dump
    }),
)
