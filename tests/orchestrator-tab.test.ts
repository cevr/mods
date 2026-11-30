// accept: deep (10.8 s alone on a quiet host: 1-minute load 6.6–9.6 on 12 cores; it boots real OpenCode and drives its TUI on a pty; the gate runs its server half simulated, cmd/orchestrate/orchestrator.sim.test.ts)
// The orchestrator is the only primary agent a user can reach in OpenCode's own TUI, on a real pty, with the
// orchestrate plugin loaded from config: the composer opens on it, Tab and Shift+Tab (the agent cycle) leave it
// there, and the agent picker (/agents) lists neither build nor plan (both stay defined, hidden: the orchestrator is
// build's copy). The driver runs in this process (opencode-drive's `use`); the model is scripted and never asked.
// It needs OPENCODE_DEV (the fork); without it the case says it was skipped.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Config, Effect, Option, Path, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { Llm, OpenCodeDriver } from "../scenarios/test-driver.ts"
import { hangGuard } from "./hang-guard.ts"

type Frame = { readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string }> }> }
const textOf = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

/** The composer's agent line's agent: `Orchestrator` of `┃  Orchestrator · Simulated Model Simulation`. */
const agentOf = (frame: string) =>
  Arr.findFirst(frame.split("\n"), (line) => / · /.test(line) && /^\s*┃/.test(line)).pipe(
    Option.map((line) => line.replace(/^\s*┃\s*/, "").split(" · ")[0]),
  )
/** A picker row: the agent's id, then its description; the selected one is marked `┃ ▪`. */
const pickerRow = (agent: string) => new RegExp(`^\\s*(┃\\s*▪\\s*)?${agent} `, "m")

/** The frames the run reads: on opening, after Tab, after Shift+Tab twice, and with the agent picker open. */
const drive = (fork: string, plugin: string) =>
  OpenCodeDriver.use(
    {
      opencode: { dev: fork },
      config: {
        autoupdate: false,
        username: "Demo",
        // A Wednesday afternoon, so no Sabbath rule touches the run.
        plugins: [{ package: plugin, options: { now: "2026-11-04T15:00:00Z" } }],
      },
      tuiConfig: { animations: false, tabs: { mode: "off" } },
      tui: { viewport: { cols: 106, rows: 40 } },
      project: { git: true },
    },
    ({ ui, llm }) =>
      Effect.gen(function* () {
        yield* llm.serve(() => Stream.make(Llm.text("unused"), Llm.finish()))
        const frame = ui.capture().pipe(Effect.map(textOf))
        /** Whether the composer's agent becomes another than the orchestrator within a second of a key: it must not. */
        const moved = ui.waitFor(() => frame.pipe(Effect.map((shown) => Option.exists(agentOf(shown), (agent) => agent !== "Orchestrator"))), { timeout: 1000 }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
        yield* ui.waitFor("Orchestrator", { timeout: 30_000 })
        const opened = yield* frame
        yield* ui.press("tab")
        const tabbed = yield* moved
        const tab = yield* frame
        yield* ui.press("tab", { shift: true })
        const cycledOnce = yield* moved
        yield* ui.press("tab", { shift: true })
        const cycledTwice = yield* moved
        const cycled = yield* frame
        yield* ui.submit("/agents")
        yield* ui.waitFor("Search agents", { timeout: 10_000 })
        const picker = yield* frame
        return { opened, tab, cycled, picker, moved: [tabbed, cycledOnce, cycledTwice] }
      }),
  )

describe("the orchestrator is the only primary agent in the TUI", () => {
  it.live.layer(BunServices.layer)(
    "the composer opens on the orchestrator, Tab and Shift+Tab leave it there, and the picker lists neither build nor plan",
    () =>
      Effect.gen(function* () {
        const fork = yield* Config.option(Config.String("OPENCODE_DEV"))
        if (Option.isNone(fork)) return yield* Effect.logWarning("tests/orchestrator-tab.test.ts: skipped. Set OPENCODE_DEV to the fork.")
        const path = yield* Path.Path
        const seen = yield* drive(path.resolve(fork.value), path.resolve("cmd/orchestrate"))
        expect(seen.moved).toEqual([false, false, false])
        for (const shown of [seen.opened, seen.tab, seen.cycled]) expect(agentOf(shown)).toEqual(Option.some("Orchestrator"))
        expect(seen.picker).toMatch(pickerRow("orchestrator"))
        expect(seen.picker).not.toMatch(pickerRow("build"))
        expect(seen.picker).not.toMatch(pickerRow("plan"))
      }),
    hangGuard("fork-turn"),
  )
})
