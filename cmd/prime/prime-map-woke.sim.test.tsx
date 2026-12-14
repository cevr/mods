// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The transcript map (ctrl+x g) of a turn that armed work and ended, then notices that each woke a reply that wrote
// nothing, on the simulated TUI (sim-tui/) at verbosity low: the transcript folds those notices into one line (their
// stretch: no row is drawn between them), so the map does too, on the same rule (the host's grouping/stretch.ts):
// one notice line, `✗ 1 notice, 1 shell finished, 1 shell failed` (the failure last, in the error tone), not a line
// for each with an empty reply's line after it.
import { Array as Arr, Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { type Model, shellEnd } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-map-woke.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 100, height: 30 }

App.bootTest(BOOT)

const model: Model = () => []
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The map heads its first day with a dim label (`Wed Nov 04`); the transcript draws none. */
const isMap = (frame: ReadonlyArray<string>) => frame.some((line) => /^\s+\w{3} \w{3} \d{2}$/.test(line))
/** The map's rows from the prompt down, blank rows dropped, each without its time. */
const mapRows = (frame: ReadonlyArray<string>) => {
  const ask = frame.findIndex((line) => line.includes("Arm it."))
  return frame.slice(ask, ask + 6).flatMap((line) => Arr.filter([line.replace(/\s{2,}\d{1,2}:\d{2} [AP]M .*$/, "").trimEnd()], () => line.trim() !== ""))
}

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-map-woke", seed, model, title: () => "armed" }, (tui) =>
    Effect.gen(function* () {
      const root = tui.server.session({ title: "armed" })
      tui.server.history(root, [{ ask: "Arm it.", steps: ["Armed."] }])
      const handles = { text: "1 handle settled.", description: "1 handle settled", metadata: { source: "handles" } }
      for (const notice of [handles, shellEnd({ id: "sh_1", command: "sh a.sh", output: "A", status: "exited", exit: 0 }), shellEnd({ id: "sh_2", command: "sh b.sh", output: "B", status: "exited", exit: 3 })]) {
        tui.server.notice(root, notice)
        tui.server.woke(root)
      }
      yield* tui.navigate(root)
      yield* tui.until("the transcript", has("Armed."))
      yield* tui.press({ name: "x", ctrl: true })
      yield* tui.press({ name: "g" })
      yield* tui.until("the map", isMap)
      yield* tui.advance(300)
      const map = mapRows(tui.text())
      yield* tui.press({ name: "escape" })
      yield* tui.until("the transcript again", (frame) => !isMap(frame))
      return map
    }),
  )

seeded("notices that each woke an empty reply are one line of the map, as the transcript folds them", ({ seed, expect }) =>
  Effect.gen(function* () {
    // Was: "◈ 1 handle settled", an empty reply's line, "● Shell finished · sh a.sh", another, "✗ Shell failed · sh b.sh".
    expect(yield* play(seed)).toEqual([" ┃ Arm it.", "  Armed.", "  ✗ 1 notice, 1 shell finished, 1 shell failed"])
  }),
)

App.closeTest()
