// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// What the dock's rows wait on, and how they relate, on the simulated TUI (sim-tui/): the fork's real TUI with Prime
// loaded by path, in front of the server double, on a virtual clock. The root starts two implementors: `parse` starts
// a worker, `scan`, and ends its turn while it works; `pool` works. The dock reads `parse` as waiting on `scan`, not a
// bare stage word, with `scan` under it on a branch, and `pool` working at its stage.
import { Effect, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-waits.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 120, height: 40 }

App.bootTest(BOOT)

const GO = "Start the units."
const STARTED = "The units are on it."
const brief = (unit: string) => `Brief for ${unit}.`
const stepOn = (agent: string, unit: string) =>
  Option.match(Option.liftPredicate(agent, (each) => each === "implementor"), { onNone: () => ({}), onSome: () => ({ step: { run: "repository", unit, round: 1 } }) })
const start = (id: string, agent: string, description: string, unit: string) =>
  subagent({ id, input: { agent, ...stepOn(agent, unit), description, prompt: brief(unit), background: true }, title: unit, agent, model: MODEL_REF })

const model: Model = ({ text: prompt, step }) => {
  if (prompt === GO)
    return [[start("call_parse", "implementor", "parse (lane: /w/.work/mods/parse)", "parse"), start("call_pool", "implementor", "pool (lane: /w/.work/mods/pool)", "pool")], [text(STARTED)]][step] ?? []
  if (prompt.includes(brief("parse"))) return [[start("call_scan", "worker", "scan", "scan")], [text("Scan is on it.")]][step] ?? []
  if (step !== 0) return []
  return Option.match(Option.fromUndefinedOr(["scan", "pool"].find((unit) => prompt.includes(brief(unit)))), {
    onNone: () => [text("Done.")],
    onSome: (unit) => [text(`working on ${unit}`), stall],
  })
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const TAB_LINE = /◆ \d+ subagents?/
/** The dock's unit rows, top to bottom, trimmed, each without its age: the lines under its tab line that carry a track. */
const rowsOf = (frame: ReadonlyArray<string>) =>
  frame
    .slice(frame.findIndex((line) => TAB_LINE.test(line)) + 1)
    .flatMap((line) => [line.trim().replace(/ · [\dhms ]+$/, "")].filter(() => /[●◆○]──/.test(line)))

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-dock-waits", seed, model, title: () => "units" }, (tui) =>
    Effect.gen(function* () {
      yield* tui.type(GO)
      yield* tui.press({ name: "enter" })
      yield* tui.until("parse waits on scan, which works, beside pool", (frame) => has(STARTED)(frame) && has("waits on scan")(frame) && has("working on scan")(frame) && has("working on pool")(frame), 30_000)
      yield* tui.advance(2_000)
      return tui.frame().lines.map((line) => line.spans.map((span) => span.text).join(""))
    }),
  )

seeded("a unit waiting on its worker says so, the worker sits under it on a branch, and a working unit keeps its stage", ({ seed, expect }) =>
  Effect.gen(function* () {
    const rows = rowsOf(yield* play(seed))
    // Each row's time sits in its column before the status: `2s` on the virtual clock, right-aligned.
    const parse = rows.findIndex((row) => /^parse    ●──◆──○  implement  gpt-sim-model +\d+s  waits on scan$/.test(row))
    expect(parse, rows.join("\n")).toBeGreaterThanOrEqual(0)
    expect(rows[parse + 1]).toMatch(/^└─ scan  ●──◆──○  implement  gpt-sim-model +\d+s  working on scan$/)
    expect(rows.filter((row) => /^pool     ●──◆──○  implement  gpt-sim-model +\d+s  working on pool$/.test(row))).toHaveLength(1)
    expect(rows).toHaveLength(3)
  }),
)

App.closeTest()
