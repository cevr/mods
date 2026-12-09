// The dock's one Automations tab, in the Prime look with the wakes plugin:
// the root sets a 10-minute alarm and a monitor and ends its turn; ↓ on the
// empty prompt puts the dock's caret on its tab line (Subagents first), →
// moves to Automations, which lists the alarm and the monitor, soonest first;
// ↓ onto the alarm's row, Enter shows it whole, ctrl+d cancels it and the
// count falls to one; the tab still lists the monitor with its last output;
// Escape gives the prompt the keys, and the dock counts the monitor alone.
// Then ctrl+d on the monitor's row cancels it, and with nothing active the
// dock's count line is gone; a second turn sets one alarm alone, and the line
// is back counting it.
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out bunx opencode-drive run scenarios/prime-composer.ts
//
// It writes, under SCENARIO_OUT, `composer-<name>.txt` and `.json` for each
// kept frame (`set`, `panel`, `automations`, `detail`, `cancelled`, `monitor`, `closed`, `none`, `alarm`), and
// `composer-timeout.txt` when a wait times out. Each frame is kept only once
// it shows what tests/prime-composer.test.ts asserts on it
// (scenarios/prime-composer-frames.ts).
import { Effect, Schedule, Stream } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { Llm, OpenCodeDriver } from "./test-driver.ts"
import { litWords, type LitFrame } from "../cmd/prime/dock-lit.ts"
import { dockOf, litText } from "./dock-frame.ts"
import { alarmShows, alignedRows, CLOSED, closedDock, detailShows, noneShows, panel, panelShows, type PanelFrame } from "./prime-composer-frames.ts"

const root = process.cwd()
const out = process.env.SCENARIO_OUT ?? "out"

type ToolInput = Parameters<typeof Llm.toolCall>[0]["input"]
const call = (id: string, name: string, input: ToolInput) => Stream.make(Llm.toolCall({ index: 0, id, name, input }), Llm.finish("tool-calls"))
const say = (text: string) => Stream.make(Llm.text(text), Llm.finish())

const reply = (s: string) => {
  // The second turn sets one alarm alone, so the dock counts one automation and nothing else.
  if (s.includes("Set one alarm.")) {
    if (!s.includes("call_wake_beta")) return call("call_wake_beta", "wake", { afterSeconds: 900, note: "BETA: look again" })
    return say("Alarm set.")
  }
  if (!s.includes("call_wake_alpha")) return call("call_wake_alpha", "wake", { afterSeconds: 600, note: "ALPHA: check the deploy" })
  if (!s.includes("call_monitor_gamma"))
    return call("call_monitor_gamma", "monitor", { command: "echo still-waiting", intervalSeconds: 1, until: "^READY$", note: "GAMMA: the service is up" })
  return say("Both set.")
}

export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV! },
    config: { autoupdate: false, username: "Demo", plugins: [{ package: `${root}/cmd/wake`, options: { backstop: "off" } }] },
    tuiConfig: {
      animations: false,
      tabs: { mode: "off" },
      theme: { name: "prime", mode: "dark" },
      plugins: [`${root}/cmd/prime`],
    },
    tui: { viewport: { cols: 120, rows: 40 } },
    project: { git: true, files: { ".opencode/themes/prime.json": readFileSync(`${root}/themes/prime.json`, "utf8") } },
  },
  ({ ui, llm }) =>
    Effect.gen(function* () {
      yield* llm.serve((request) => {
        const s = JSON.stringify(request)
        return s.includes("You name conversations") ? say("Composer fixture") : reply(s)
      })

      type Frame = LitFrame
      const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")
      // `ready` reads the frame's text and the dock's lit words (its caret's highlight, cmd/prime/dock-lit.ts).
      const until = (ready: (frame: string, lit: ReadonlyArray<string>) => boolean, times = 300) =>
        ui.capture().pipe(
          Effect.flatMap((frame) => (ready(text(frame), litWords(frame)) && !text(frame).includes("Finishing startup") ? Effect.void : Effect.fail("pending"))),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times }),
          Effect.tapError(() => ui.capture().pipe(Effect.map((frame) => writeFileSync(`${out}/composer-timeout.txt`, text(frame))))),
        )
      const lines = (frame: string) => frame.split("\n")
      /** Ready to keep `name`: the open panel shows all the test asserts of it. */
      const shows = (name: PanelFrame) => (frame: string, lit: ReadonlyArray<string>) => panelShows(name, lines(frame), lit)
      const keep = (name: string, screenshot = false) =>
        Effect.gen(function* () {
          const { images: _, ...frame } = yield* ui.capture()
          writeFileSync(`${out}/composer-${name}.txt`, text(frame))
          writeFileSync(`${out}/composer-${name}.json`, JSON.stringify(frame))
          writeFileSync(`${out}/composer-${name}.lit.txt`, litText(litWords(frame)))
          if (screenshot) console.log("screenshot:", yield* ui.screenshot(`composer-${name}`))
        })

      yield* ui.submit("Set an alarm and a monitor.")
      yield* until((frame) => frame.includes("Both set.") && frame.includes("2 automations"))
      yield* keep("set")
      /** Presses → until the dock's rows hold `row` (the active tab is drawn only by its colour). */
      const tabTo = (row: string) =>
        Effect.gen(function* () {
          for (let step = 0; step < 6; step++) {
            if (panel(lines(text(yield* ui.capture())), []).rows.some((each) => each.includes(row))) return
            yield* ui.press("right")
            yield* Effect.sleep("150 millis")
          }
        })
      // ↓ on the empty prompt puts the dock's caret on its tab line, on the first tab.
      yield* ui.press("down")
      yield* until(shows("panel"), 50)
      yield* keep("panel", true)
      // → reaches Automations; ↓ puts the caret on the alarm's row.
      const alarmRow = "ALPHA: check the deploy  wake · once"
      yield* tabTo(alarmRow)
      yield* ui.press("down")
      yield* until((frame, lit) => shows("automations")(frame, lit) && alignedRows(panel(lines(frame), lit).rows), 50)
      yield* keep("automations", true)
      // Enter shows the alarm whole; Escape closes that and leaves the caret on the row.
      yield* ui.press("return")
      yield* until((frame) => detailShows(lines(frame)), 50)
      yield* keep("detail", true)
      yield* ui.press("escape")
      yield* until((frame, lit) => !frame.includes("Repeat: once") && panel(lines(frame), lit).caret === "row 0", 50)
      yield* ui.press("d", { ctrl: true })
      yield* until(shows("cancelled"), 80)
      yield* keep("cancelled", true)
      const monitorRow = "echo still-waiting  still-waiting"
      yield* tabTo(monitorRow)
      yield* until(shows("monitor"), 80)
      yield* keep("monitor", true)
      // Escape gives the prompt the keys: the dock counts the monitor and no wake.
      yield* ui.press("escape")
      yield* until((frame) => closedDock(lines(frame)) === CLOSED && !dockOf(lines(frame)).open, 50)
      yield* keep("closed")
      // Cancel the monitor too: with no subagent, shell or automation, the dock's count line is gone, and the prompt has the keys.
      yield* ui.press("down")
      yield* until((frame, lit) => panel(lines(frame), lit).caret === "tabs", 50)
      yield* tabTo(monitorRow)
      yield* ui.press("down")
      yield* until((frame, lit) => panel(lines(frame), lit).caret === "row 0" && frame.includes(monitorRow), 50)
      yield* ui.press("d", { ctrl: true })
      yield* until((frame) => !frame.includes(monitorRow) && !dockOf(lines(frame)).open && noneShows(lines(frame)), 80)
      yield* keep("none")
      // A turn that sets one alarm alone: the line is back, counting the automation.
      yield* ui.submit("Set one alarm.")
      yield* until((frame) => frame.includes("Alarm set.") && alarmShows(lines(frame)))
      yield* keep("alarm")
    }),
)
