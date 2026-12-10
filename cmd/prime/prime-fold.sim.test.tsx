// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A run of work at each of Ctrl+O's three levels in the Prime transcript on the simulated TUI (sim-tui/), at the
// default verbosity (low), at its first SEEDS seeds: one activity row first (the default), then each thought in place
// between rows that count the calls between two thoughts and no thought, then every row; a fourth press wraps to the
// first (mods/prime/detail.ts `Level`, the host layout's `transcript.fold`).
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, ranShell, reasoning, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-fold.sim.test.tsx"
/** Seeds this file runs: a seed plays one run and steps the levels once round. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 72, height: 40 }

App.bootTest(BOOT)

const ASK = "Tidy the plan and run the suite."
const FIRST = "Look at the plan first."
const SECOND = "Now run the suite."
const DONE = "All green."

const model: Model = ({ step }) =>
  [
    [
      reasoning(FIRST),
      called({ id: "call_plan", tool: "todowrite", input: { todos: [] }, output: "[]" }),
      reasoning(SECOND),
      ranShell({ id: "call_suite", command: "bun test", output: "ok\n" }),
      called({ id: "call_note", tool: "todowrite", input: { todos: [] }, output: "[]" }),
    ],
    [text(DONE)],
  ][step] ?? []

const ctrlO = { name: "o", ctrl: true } as const
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The transcript from the prompt to the answer, each line trimmed, blank lines dropped. */
const run = (frame: ReadonlyArray<string>) => {
  const start = frame.findIndex((line) => line.includes(ASK))
  const end = frame.findIndex((line) => line.includes(DONE))
  return frame.slice(start + 1, end).flatMap((line) => [line.trim()].filter((each) => each !== ""))
}
const COLLAPSED = "+ 1 command, 2 thoughts, 2 tools"
const OPEN = "− 1 command, 2 thoughts, 2 tools"
const collapsed = (frame: ReadonlyArray<string>) => has(COLLAPSED)(frame) && !has(FIRST)(frame)

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-fold", seed, model, title: () => "fold" }, (tui) =>
    Effect.gen(function* () {
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("done", has(DONE))
      // The plugin keeps its level across seeds: Ctrl+O until the run is one row, as it starts.
      for (const _ of [1, 2, 3]) {
        if (collapsed(tui.text())) break
        yield* tui.press(ctrlO)
        yield* tui.advance(500)
      }
      const levels: Array<ReadonlyArray<string>> = [run(tui.text())]
      yield* tui.press(ctrlO)
      yield* tui.until("thoughts", (frame) => has(FIRST)(frame) && !has(OPEN)(frame))
      levels.push(run(tui.text()))
      yield* tui.press(ctrlO)
      yield* tui.until("open", has(OPEN))
      levels.push(run(tui.text()))
      yield* tui.press(ctrlO)
      yield* tui.until("collapsed again", collapsed)
      levels.push(run(tui.text()))
      return levels
    }),
  )

seeded("Ctrl+O steps a run: one row, then its thoughts in place between rows of calls, then every row, then one row", ({ seed, expect }) =>
  Effect.gen(function* () {
    const [one, thoughts, open, again] = yield* play(seed)
    expect(one).toEqual([COLLAPSED])
    expect(thoughts).toEqual([`∴ ${FIRST}`, "+ 1 tool", `∴ ${SECOND}`, "+ 1 command, 1 tool"])
    expect(thoughts?.join("\n")).not.toMatch(/\+ .*thought/)
    expect(open?.[0]).toBe(OPEN)
    expect(open).toContain(`∴ ${FIRST}`)
    expect(open?.join("\n")).toContain("bun test")
    expect(again).toEqual(one)
  }),
)

App.closeTest()
