// Background shells in the Prime look. The fork moves a foreground shell call
// to the background once it outlives its limit (here 2 s, through
// `experimental.shell_background_after`) and returns its handle; the agent
// then lists the session's shells, checks the handle, waits on it a moment,
// starts a second command in the background, and kills both through their
// handles (`shell({ action: "kill", id })`). The reader moves a
// blocking call (`timeout: 0`, no limit) to the background with ctrl+b, opens
// the dock's Jobs tab (its jobs and shells) with a click on its count and →,
// goes Down to the row and kills it there with ctrl+d.
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out bunx opencode-drive run scenarios/prime-shells.ts
//
// It writes, under SCENARIO_OUT, `prime-shells-<name>.txt` and `.json` for
// the frames
// - `moved`: the long call moved to the background, listed, checked and
//   waited on, and a second started in the background; `2 jobs` (the dock counts running shells as jobs);
// - `list`: the dock's Jobs tab, reached by a click on `0 subagents` and →;
// - `killed`: the agent killed both; no count line;
// - `blocking`: the blocking call runs, the host offering ctrl+b;
// - `user`: the reader's ctrl+b moved the blocking call; `1 job`;
// - `user-list`: the dock after ctrl+d on its row killed it: the shell gone, no count line, the prompt with the keys;
// - `user-killed`: the agent heard the kill; no count line;
// a screenshot of each, `prime-shells-timeout.txt` when a wait times out and
// `prime-shells-requests.json` (each root model request).
import { Effect, Schedule, Stream } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { litWords, type LitFrame } from "../cmd/prime/dock-lit.ts"
import { dockOf, litText } from "./dock-frame.ts"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

const root = process.cwd()
const out = process.env.SCENARIO_OUT ?? "out"
const label = "prime-shells"

type ToolInput = Parameters<typeof Llm.toolCall>[0]["input"]
const call = (id: string, name: string, input: ToolInput) => Stream.make(Llm.toolCall({ index: 0, id, name, input }), Llm.finish("tool-calls"))
const say = (text: string) => Stream.make(Llm.text(text), Llm.finish())

/** The shell IDs the tool results' handle headers named (`sh_… · running · …`), in order. */
const shellIDs = (request: string) => [...new Set([...request.matchAll(/(sh_[A-Za-z0-9]+) · /g)].map((match) => match[1]!))]

export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV! },
    config: { autoupdate: false, username: "Demo", experimental: { shell_background_after: 2000 } },
    tuiConfig: {
      animations: false,
      tabs: { mode: "off" },
      theme: { name: "prime", mode: "dark" },
      plugins: [`${root}/cmd/prime`],
      // Each shell call its own row, as these frames read them; the default (low) folds a turn's calls into one.
      session: { verbosity: "medium" },
    },
    tui: { viewport: { cols: 150, rows: 50 } },
    project: { git: true, files: { ".opencode/themes/prime.json": readFileSync(`${root}/themes/prime.json`, "utf8") } },
  },
  ({ ui, llm }) =>
    Effect.gen(function* () {
      const requests: Array<string> = []
      let phase: "agent" | "kill" | "block" | "heard" = "agent"
      yield* llm.serve((request) => {
        const s = JSON.stringify(request)
        if (s.includes("You name conversations")) return say("Shells fixture")
        requests.push(s)
        const [first, second, third] = shellIDs(s)
        if (phase === "agent") {
          if (!s.includes("call_long"))
            return call("call_long", "shell", { command: "printf 'tick 1\\n'; sleep 600", description: "Long sleeper" })
          if (!s.includes("call_list")) return call("call_list", "shell", { action: "list" })
          if (!s.includes("call_check")) return call("call_check", "shell", { action: "check", id: first ?? "missing", lines: 5 })
          if (!s.includes("call_wait")) return call("call_wait", "shell", { action: "wait", id: first ?? "missing", ms: 500 })
          if (!s.includes("call_bg"))
            return call("call_bg", "shell", { command: "printf 'bg\\n'; sleep 600", background: true, description: "Background sleeper" })
          return say("The sleepers are still running.")
        }
        if (phase === "kill") {
          if (!s.includes("call_kill_long")) return call("call_kill_long", "shell", { action: "kill", id: first ?? "missing" })
          if (!s.includes("call_kill_bg")) return call("call_kill_bg", "shell", { action: "kill", id: second ?? "missing" })
          return say("Killed the sleepers.")
        }
        if (phase === "block") {
          // The host tells the agent of the reader's move too (its session.background notice).
          if (s.includes("Backgrounded work:")) return say("Noted the move.")
          if (!s.includes("call_block"))
            return call("call_block", "shell", { command: "sleep 300", timeout: 0, description: "Blocking sleeper" })
          return say(`Moved: ${third ?? "?"}.`)
        }
        return say("Heard the blocking sleeper was killed.")
      })

      type Frame = LitFrame
      const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")
      const dump = Effect.sync(() => writeFileSync(`${out}/${label}-requests.json`, JSON.stringify(requests, null, 2)))
      // `ready` reads the frame's text and the dock's lit words (its caret's highlight, cmd/prime/dock-lit.ts).
      const until = (ready: (frame: string, lit: ReadonlyArray<string>) => boolean) =>
        ui.capture().pipe(
          Effect.flatMap((frame) => (ready(text(frame), litWords(frame)) ? Effect.void : Effect.fail("pending"))),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
          Effect.tapError(() =>
            ui.capture().pipe(
              Effect.map((frame) => writeFileSync(`${out}/${label}-timeout.txt`, text(frame))),
              Effect.andThen(dump),
            ),
          ),
        )
      const keep = (name: string) =>
        Effect.gen(function* () {
          const { images: _, ...frame } = yield* ui.capture()
          writeFileSync(`${out}/${label}-${name}.txt`, text(frame))
          writeFileSync(`${out}/${label}-${name}.json`, JSON.stringify(frame))
          writeFileSync(`${out}/${label}-${name}.lit.txt`, litText(litWords(frame)))
          console.log("screenshot:", yield* ui.screenshot(`${label}-${name}`))
        })
      // A left click on the first cell of `needle` in the current frame.
      const click = (needle: string) =>
        Effect.gen(function* () {
          const lines = text(yield* ui.capture()).split("\n")
          const y = lines.findIndex((line) => line.includes(needle))
          if (y < 0) return yield* Effect.fail(`no line contains ${needle}`)
          const x = lines[y]!.indexOf(needle)
          yield* ui.mouse({ action: "move", x, y })
          yield* ui.mouse({ action: "down", x, y, button: "left" })
          yield* ui.mouse({ action: "up", x, y, button: "left" })
        })
      const idle = (frame: string) => !frame.includes("Executing")
      // The dock holding the keys: its hints show (scenarios/dock-frame.ts).
      const holds = (frame: string) => dockOf(frame.split("\n")).open
      // A shell's row in the Jobs tab: `shell`, its title, its last line (`last`, any by default), then its state, time and
      // start; read from the dock's rows (scenarios/dock-frame.ts), the host's directory beside the last one left out. A row
      // shows "no output yet" until the shell's output is read, which under load comes after the row itself.
      const shellRow = (title: string, state: string, last = ".+") => ({
        test: (frame: string) => dockOf(frame.split("\n")).rows.some((row) => new RegExp(`shell +${title} +${last} +${state} +\\d+s +started \\d\\d:\\d\\d$`).test(row)),
      })
      // With no shell left (and no subagent or wake), the dock's count line is not drawn at all.
      const dock = (count: string) => (frame: string) =>
        count === "0 jobs" ? !/◆ \d+ subagents?/.test(frame) : frame.includes(`◆ 0 subagents  ·  ${count}`)

      // The limit moves the long call to the background; the agent lists, checks and waits on it, and starts another.
      yield* ui.submit("prime-shells-fixture")
      yield* until((frame) => frame.includes("The sleepers are still running.") && dock("2 jobs")(frame) && idle(frame))
      yield* Effect.sleep("500 millis")
      yield* keep("moved")

      // A click on the dock's count gives the dock the keys; → moves to its Jobs tab, the session's shells under the tab line.
      yield* click("0 subagents")
      yield* ui.press("right")
      // The frame kept is the one the test reads: the caret on the Jobs tab, and each row with its shell's last line.
      yield* until(
        (frame, lit) =>
          holds(frame) && lit.join("|") === "2 jobs" && shellRow("Long sleeper", "running", "tick 1").test(frame) && shellRow("Background sleeper", "running", "bg").test(frame),
      )
      yield* keep("list")
      yield* ui.press("escape")
      yield* until((frame) => !holds(frame))

      // The agent kills both through their handles: no stop notice comes back, and the dock counts none.
      phase = "kill"
      yield* ui.submit("Kill the sleepers.")
      yield* until((frame) => frame.includes("Killed the sleepers.") && dock("0 jobs")(frame) && idle(frame))
      yield* Effect.sleep("500 millis")
      yield* keep("killed")

      // A blocking call has no limit; the reader's ctrl+b moves it.
      phase = "block"
      yield* ui.submit("Run the blocking sleeper.")
      // The host offers the key once the call has run a moment.
      yield* until((frame) => frame.includes("Press ctrl+b to move running work to the background") && dock("1 job")(frame))
      yield* keep("blocking")
      yield* ui.press("b", { ctrl: true })
      // The call's handle and the host's notice of the move reach the agent in one request, which it answers once.
      yield* until(
        (frame) =>
          frame.includes("Ran sleep 300 · moved to the background") &&
          frame.includes("Noted the move.") &&
          dock("1 job")(frame) &&
          idle(frame),
      )
      yield* Effect.sleep("500 millis")
      yield* keep("user")

      // The reader kills it on its row in the Jobs tab; the agent hears of it.
      phase = "heard"
      yield* click("0 subagents")
      yield* ui.press("right")
      yield* until((frame) => holds(frame) && shellRow("Blocking sleeper", "running").test(frame))
      yield* ui.press("down")
      yield* until((frame, lit) => frame.includes("Ctrl+D kill") && lit.some((words) => words.includes("Blocking sleeper")))
      yield* ui.press("d", { ctrl: true })
      // The dock lists work in flight: the host's registry drops the killed shell, and with it the last tab, so the prompt
      // has the keys.
      yield* until((frame) => !holds(frame) && dock("0 jobs")(frame))
      yield* keep("user-list")
      yield* until((frame) => frame.includes("Heard the blocking sleeper was killed.") && dock("0 jobs")(frame) && idle(frame))
      yield* Effect.sleep("500 millis")
      yield* keep("user-killed")
      yield* dump
    }),
)
