// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A step's thoughts in the Prime transcript on the simulated TUI (sim-tui/), at its first SEEDS seeds: three
// thoughts stand between the four calls they came between, a short block each (`∴`), cut at two lines below All
// and whole at All (mods/prime/group.ts `thoughtBlock`).
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { type Model, ranRead, ranShell, reasoning, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-thoughts.sim.test.tsx"
/** Seeds this file runs: a seed plays one turn of four steps and cycles the levels. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = {
  file: FILE,
  plugins: ["cmd/prime"],
  width: 72,
  height: 50,
  // Each call its own row, as the frame reads them; the default (low) folds a turn's calls into one.
  config: { session: { verbosity: "medium" } },
}

App.bootTest(BOOT)

const ASK = "Fix the exit-code fallback."
const FIRST =
  "The exit code maps through exitOf; 126 and 127 are the shell's own, so they stay as they are and never reach the guard, which only sees what the run itself returns."
const SECOND = "So a code above 125 must not pass."
const THIRD = "The test for the guard path is missing: add it before the change, then run the suite once more."
const DONE = "Fixed."

const model: Model = ({ step }) =>
  [
    [
      ranRead({ id: "call_a", path: "exit.ts", output: "export const exitOf = 1" }),
      reasoning(FIRST),
      ranRead({ id: "call_b", path: "run.ts", output: "run()" }),
      reasoning(SECOND),
      ranShell({ id: "call_c", command: "rg exitOf", output: "exit.ts" }),
      reasoning(THIRD),
      ranShell({ id: "call_d", command: "bun test exit", output: "1 pass" }),
    ],
    [text(DONE)],
  ][step] ?? []

/** The transcript's lines from the prompt to the model's last words, the blank ones dropped and the ends trimmed. */
const transcript = (frame: ReadonlyArray<string>): ReadonlyArray<string> => {
  const start = frame.findIndex((line) => line.includes(ASK))
  const end = frame.findIndex((line) => line.includes(DONE))
  return frame
    .slice(start, end + 1)
    .values()
    .map((line) => line.trimEnd())
    .toArray()
}

/** What only a whole first thought shows: All's mark. */
const WHOLE = "only sees what the run itself returns."
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const ctrlO = { name: "o", ctrl: true } as const

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-thoughts", seed, model, title: () => "thoughts" }, (tui) =>
    Effect.gen(function* () {
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("done", has(DONE))
      // Ctrl+O to All, wherever the level stands (the plugin keeps it across seeds): All shows a thought whole.
      for (const _ of [1, 2, 3]) {
        if (has(WHOLE)(tui.text())) break
        yield* tui.press(ctrlO)
        yield* tui.advance(500)
      }
      const all = transcript(tui.text())
      yield* tui.press(ctrlO)
      yield* tui.until("details", (frame) => !has(WHOLE)(frame) && has("Read exit.ts")(frame))
      const details = transcript(tui.text())
      return { all, details }
    }),
  )

seeded("each thought stands between its calls, cut at two lines below All and whole at All", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* play(seed)
    expect(frames.details).toEqual([
      ` ┃ ${ASK}`,
      "",
      "  ● Read exit.ts",
      "",
      "  ∴ The exit code maps through exitOf; 126 and 127 are the shell's",
      "    own, so they stay as they are and never reach the guard, which…",
      "  ● Read run.ts",
      "",
      `  ∴ ${SECOND}`,
      "  ● Ran rg exitOf",
      "    │ exit.ts",
      "",
      "  ∴ The test for the guard path is missing: add it before the change,",
      "    then run the suite once more.",
      "  ● Ran bun test exit",
      "    │ 1 pass",
      "",
      `  ${DONE}`,
    ])
    // At All each thought is whole.
    expect(frames.all.slice(frames.all.findIndex((line) => line.includes("exit.ts"))).filter((line) => /^ {2}[∴ ] {1,3}\S/.test(line) && !line.includes("─"))).toEqual([
      "  ∴ The exit code maps through exitOf; 126 and 127 are the shell's",
      "    own, so they stay as they are and never reach the guard, which",
      "    only sees what the run itself returns.",
      `  ∴ ${SECOND}`,
      "  ∴ The test for the guard path is missing: add it before the change,",
      "    then run the suite once more.",
    ])
  }),
)


App.closeTest()
