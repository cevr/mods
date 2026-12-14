// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// Background shells that end while the model writes a thought, at verbosity low on the simulated TUI (sim-tui/), at
// 120 and 40 columns: the owner's third recording. Their stop notices come while the step runs, so they wait in the
// session's inbox until the next step reads them (sim-tui/server.ts `steerNotice`); they count in the stretch's one
// activity line at once (`+ 1 command, 2 thoughts, 2 shells finished`), with no notice row of their own under it.
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { type Model, ranShell, reasoning, shellEnd, stall } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-notice-mid-thought.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 120, height: 40 }

App.bootTest(BOOT)

const ASK = "Start the pair and think it over."
/** A step that starts the pair, then a step that thinks and holds there, its thought still being written. */
const STEPS = [[reasoning("Start the pair."), ranShell({ id: "call_a", command: "sh pair.sh", output: "started" })], [reasoning("Thinking it over."), stall]]
const model: Model = ({ step }) => STEPS[step] ?? []
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The transcript's rows from the ask down, blank rows dropped. */
const rows = (frame: ReadonlyArray<string>) => {
  const ask = frame.findIndex((line) => line.includes(ASK))
  const composer = frame.findIndex((line, at) => at > ask && line.trim() === "┃")
  return frame.slice(ask, composer).filter((line) => line.trim() !== "")
}

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-notice-mid-thought", seed, model, title: () => "pair" }, (tui) =>
    Effect.gen(function* () {
      const root = tui.server.session({ title: "pair" })
      yield* tui.navigate(root)
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("the held thought", (frame) => has("1 command, 2 thoughts")(frame) && has("Thinking")(frame))
      for (const each of ["sh_1", "sh_2"]) tui.server.steerNotice(root, shellEnd({ id: each, command: `sh ${each}.sh`, output: "PAIR", status: "exited", exit: 0 }))
      yield* tui.until("the notices", has("2 shells finished"))
      const wide = rows(tui.text())
      yield* tui.resize(40, 40)
      yield* tui.advance(300)
      return { wide, narrow: rows(tui.text()) }
    }),
  )

seeded("notices that come while the model writes a thought count in the stretch's line at once, with no row of their own", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { wide, narrow } = yield* play(seed)
    // Was: "+ 1 command, 2 thoughts", then "● 2 shells finished" under it until the next step read them.
    expect(wide).toEqual([` ┃ ${ASK}`, "  + 1 command, 2 thoughts, 2 shells finished", "  ⋯ Thinking · 0s"])
    // Narrow, the notices count as one before a call count gives way.
    expect(narrow).toEqual([` ┃ ${ASK}`, "  + 1 command, 2 thoughts, 2 notices", "  ⋯ Thinking · 0s"])
  }),
)

App.closeTest()
