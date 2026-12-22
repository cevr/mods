// The dock under the composer holding the keys (Down on an empty prompt) in
// the Prime look, with the wake plugin, against OpenCode with a scripted
// model: the root starts five background subagents (each runs one command,
// then works on), two background shells, an alarm and a monitor, and ends its
// turn. Then, at 160 columns and again at 80, Down puts the dock's caret on
// its tab line (the Subagents tab) and → walks it: Jobs (Down onto its
// first row) and Automations, both an alarm and a monitor, the caret on its
// first row.
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out OPENCODE_DRIVE_MEDIA_DIR=<dir> bunx opencode-drive run scenarios/prime-panel.ts
//
// It writes, under SCENARIO_OUT, `panel-<cols>-<tab>.txt` and `.json` for each
// tab at each width (`subagents`, `jobs`, `automations`),
// `panel-<cols>-dock`: the session with the prompt holding the keys, its
// tray and dock, and `panel-160-tick`: the Subagents tab again
// once its rows' times moved on. It waits on what the frame shows, never on a
// clock: Jobs, Wakes and Monitors are kept only once their rows match `ROWS`
// (scenarios/prime-panel-rows.ts), what tests/prime-panel.test.ts asserts; a
// wait that runs out writes `panel-<name>.timeout.txt`.
import { Deferred, Effect, Option, Schedule, Stream } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { Llm, OpenCodeDriver } from "./test-driver.ts"
import { litWords, type LitFrame } from "../cmd/prime/dock-lit.ts"
import { dockOf, litText } from "./dock-frame.ts"
import { type Cols, FOOTERS, hintsFit, panelOf, shows as listed, subagentsShow } from "./prime-panel-rows.ts"

const root = process.cwd()
const out = process.env.SCENARIO_OUT || "out"
type Frame = LitFrame
const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

const ASK = "Start the five lanes, two servers, an alarm and a monitor."
const DONE = "All set."
/** The subagents, by call id, each role's with the step it runs, so the rows read the role apart from the unit. */
const LANES: ReadonlyArray<{ readonly id: string; readonly agent: string; readonly step?: { readonly run: string; readonly unit: string; readonly round: number }; readonly description: string; readonly prompt: string; readonly look: string; readonly unit: string }> = [
  { id: "call_lane_a", agent: "implementor", step: { run: "repository", unit: "corpus-hp", round: 1 }, description: "Corpus HP", prompt: "Lane brief A.", look: "call_look_a", unit: "corpus-hp" },
  { id: "call_lane_b", agent: "implementor", step: { run: "repository", unit: "ex3-later-clauses", round: 1 }, description: "EX3 later clauses", prompt: "Lane brief B.", look: "call_look_b", unit: "ex3-later-clauses" },
  { id: "call_lane_c", agent: "verifier", step: { run: "repository", unit: "corpus-md", round: 2 }, description: "Corpus MD", prompt: "Lane brief C.", look: "call_look_c", unit: "corpus-md" },
  { id: "call_lane_d", agent: "verifier", step: { run: "repository", unit: "port-phase-d", round: 1 }, description: "port phase d", prompt: "Lane brief D.", look: "call_look_d", unit: "port-phase-d" },
  { id: "call_lane_e", agent: "general", description: "Fold the MONO1 IR-G pass", prompt: "Lane brief E.", look: "call_look_e", unit: "Fold the MONO1" },
]
/** The role agents the lanes run as: orchestrate's, which this scenario does not load. */
const ROLES = { implementor: { description: "Builds a unit.", mode: "subagent" }, verifier: { description: "Checks a unit.", mode: "subagent" } } as const
const SHELLS = ["printf 'serving on :4000\\n'; sleep 600", "printf 'watching src\\n'; sleep 600"]
const ALARM = "Check the deploy"
const MONITOR = "echo still-waiting"

type ToolInput = Parameters<typeof Llm.toolCall>[0]["input"]
const call = (id: string, name: string, input: ToolInput) => Stream.make(Llm.toolCall({ index: 0, id, name, input }), Llm.finish("tool-calls"))
const say = (words: string) => Stream.make(Llm.text(words), Llm.finish())

/** The root's steps, in order, by the call id each is seen by in the next request. */
const STEPS: ReadonlyArray<{ readonly id: string; readonly name: string; readonly input: ToolInput }> = [
  ...LANES.map((lane) => ({ id: lane.id, name: "subagent", input: { agent: lane.agent, ...Option.match(Option.fromUndefinedOr(lane.step), { onNone: () => ({}), onSome: (step) => ({ step }) }), description: lane.description, prompt: lane.prompt, background: true } })),
  ...SHELLS.map((command, at) => ({ id: `call_server_${at}`, name: "shell", input: { command, background: true } })),
  { id: "call_wake", name: "wake", input: { afterSeconds: 600, note: `${ALARM}: the canary` } },
  { id: "call_monitor", name: "monitor", input: { command: MONITOR, intervalSeconds: 1, until: "^READY$", note: "the service is up" } },
]

/** The time the dock's Corpus HP row shows, in its column before the status: `12s`. */
const corpusTime = (frame: string) =>
  Option.fromNullishOr(panelOf(frame, []).rows.find((row) => row.includes("corpus-hp"))).pipe(
    Option.flatMap((row) => Option.fromNullishOr(/ (\d+s) {2}\S/.exec(row)?.[1])),
    Option.getOrElse(() => ""),
  )

export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV || "" },
    config: { autoupdate: false, username: "Demo", agents: ROLES, plugins: [{ package: `${root}/cmd/wake`, options: { backstop: "off" } }] },
    tuiConfig: {
      animations: false,
      tabs: { mode: "off" },
      theme: { name: "prime", mode: "dark" },
      plugins: [`${root}/cmd/prime`],
    },
    tui: { viewport: { cols: 160, rows: 40 } },
    project: { git: true, files: { ".opencode/themes/prime.json": readFileSync(`${root}/themes/prime.json`, "utf8") } },
  },
  ({ ui, llm }) =>
    Effect.gen(function* () {
      // The lanes work on until the scenario is done, so every row stays live.
      const release = yield* Deferred.make<boolean>()
      yield* llm.serve((request) => {
        const s = JSON.stringify(request)
        if (s.includes("You name conversations")) return say("panel fixture")
        const lane = Option.fromUndefinedOr(LANES.find((each) => s.includes(each.prompt) && !s.includes(ASK)))
        if (Option.isSome(lane) && !s.includes(lane.value.look))
          return Stream.make(
            Llm.text(`Reading the ${lane.value.unit} sources.`),
            Llm.toolCall({ index: 0, id: lane.value.look, name: "shell", input: { command: `printf '${lane.value.prompt}\\n'` } }),
            Llm.finish("tool-calls"),
          )
        if (Option.isSome(lane))
          return Stream.make(Llm.text(`Porting ${lane.value.unit}`)).pipe(
            Stream.concat(Stream.fromEffect(Deferred.await(release)).pipe(Stream.drain)),
            Stream.concat(Stream.make(Llm.text(" done."), Llm.finish())),
          )
        const next = STEPS.find((step) => !s.includes(step.id))
        if (next) return call(next.id, next.name, next.input)
        return say(DONE)
      })

      // `ready` reads the frame's text and the dock's lit words (its caret's highlight, cmd/prime/dock-lit.ts).
      const until = (name: string, ready: (frame: string, lit: ReadonlyArray<string>) => boolean) =>
        ui.capture().pipe(
          Effect.filterOrFail((frame) => ready(text(frame), litWords(frame)), () => "pending"),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
          Effect.tapError(() => ui.capture().pipe(Effect.map((frame) => writeFileSync(`${out}/panel-${name}.timeout.txt`, text(frame))))),
        )
      const keep = (name: string) =>
        Effect.gen(function* () {
          const { images: _, ...frame } = yield* ui.capture()
          writeFileSync(`${out}/panel-${name}.txt`, text(frame))
          writeFileSync(`${out}/panel-${name}.json`, JSON.stringify(frame))
          writeFileSync(`${out}/panel-${name}.lit.txt`, litText(litWords(frame)))
          console.log("screenshot:", yield* ui.screenshot(`panel-${name}`))
          return text(frame)
        })
      const lanesIn = (frame: string) => LANES.every((lane) => panelOf(frame, []).rows.some((row) => row.includes(lane.unit.slice(0, 6))))

      /** Gives the dock the keys at `cols` columns and keeps each tab. */
      const walk = (cols: Cols) =>
        Effect.gen(function* () {
          yield* ui.resize({ cols, rows: 40 })
          yield* until(`${cols}-resized`, (frame) => frame.split("\n").every((line) => Array.from(line).length <= cols) && !dockOf(frame.split("\n")).open)
          yield* until(`${cols}-dock`, (frame) => frame.includes("5 subagents") && frame.includes("2 automations"))
          yield* keep(`${cols}-dock`)
          // Down: the caret's highlight on the tab line, the Subagents tab's rows under it, kept once all five are in.
          yield* ui.press("down")
          yield* until(`${cols}-subagents`, (frame, lit) => lanesIn(frame) && subagentsShow(frame, lit, cols))
          const first = yield* keep(`${cols}-subagents`)
          // The rows' times move on with the clock, the rows redrawn in place.
          if (cols === 160) {
            const was = corpusTime(first)
            yield* until("160-tick", (frame) => corpusTime(frame) !== "" && corpusTime(frame) !== was)
            yield* keep("160-tick")
          }
          // → to Jobs, Down onto its first row; → on to Automations, the caret on its first row.
          yield* ui.press("right")
          yield* ui.press("down")
          yield* until(`${cols}-jobs`, (frame, lit) => listed("jobs", frame, lit) && hintsFit(panelOf(frame, lit).footer, FOOTERS.jobs, cols))
          yield* keep(`${cols}-jobs`)
          yield* ui.press("right")
          yield* until(`${cols}-automations`, (frame, lit) => listed("automations", frame, lit))
          yield* keep(`${cols}-automations`)
          yield* ui.press("escape")
          yield* until(`${cols}-closed`, (frame) => !dockOf(frame.split("\n")).open)
        })

      yield* ui.submit(ASK)
      yield* until("set", (frame) => frame.includes(DONE) && frame.includes("5 subagents") && frame.includes("2 jobs") && frame.includes("2 automations"))
      yield* walk(160)
      yield* walk(80)
      yield* Deferred.succeed(release, true)
    }),
)
