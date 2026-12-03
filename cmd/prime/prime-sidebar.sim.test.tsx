// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// tests/prime-sidebar.test.ts's names on the simulated TUI (sim-tui/), each at
// its first SEEDS seeds: the fork's real TUI in this process with Prime loaded by path, in
// front of the server double, on a virtual clock. The live subagent rows
// beneath the composer stay while the session's sidebar shows: wide, the
// sidebar holds the session and the worker's row is under the dock's count;
// narrow, with no sidebar, it is there too. scenarios/prime-sidebar.ts step for
// step: the model starts one background worker (the orchestrate plugin's worker
// role, on opencode-drive's gpt-sim-model), which thinks and holds.
import { Effect, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import * as Golden from "../../sim-tui/golden.ts"
import { MODEL_REF, type Model, reasoning, stall, subagent, text } from "../../sim-tui/server.ts"
import { fixtureChildRows } from "../../tests/held-child-rows.ts"

const FILE = "cmd/prime/prime-sidebar.sim.test.tsx"
/**
 * Seeds this file runs. CPU under contention runs up to 1.42x what the same seeds take in another run at the
 * same load (the land gate of 2026-11-13, load 154–185), so a file keeps half its 5 s: 16 took 3.7 s there
 * (about 230 ms a seed); 10 take about 2.3 s.
 */
const SEEDS = 10
const { seeded } = App.runner(FILE, SEEDS)
// The scenario's widths are 160 and 106.
const WIDE = 160
const NARROW = 106
const ROWS = 40
const SIDEBAR = 42
const BOOT: App.BootOptions = {
  file: FILE,
  // As `bun run daily` loads them.
  plugins: ["cmd/prime", "cmd/escape"],
  width: WIDE,
  height: ROWS,
  // Each call its own row, as these frames read them; the default (low) folds a turn's calls into one.
  config: { session: { verbosity: "medium" } },
}

App.bootTest(BOOT)

const ASK = "Fix the money parser with one worker."
const STARTED = "A worker is on it."
const TITLE = "money worker"
const WORKER = { id: "call_fix", description: "Fix money parsing", prompt: "Worker brief.", thought: "Check the money parser first." }
// The model column (the sim's model, which keeps no name word, as its id) sits between the stage and the status.
const ROW = /^ Fix money parsing  ●──◆──○  implement  gpt-sim-model +\d+s  /

const model: Model = ({ text: prompt, step }) => {
  // The worker thinks, then holds, so it runs throughout.
  if (prompt.includes(WORKER.prompt)) return [reasoning(WORKER.thought), stall]
  if (step === 0)
    return [
      subagent({
        id: WORKER.id,
        input: { description: WORKER.description, prompt: WORKER.prompt, background: true },
        title: WORKER.description,
        agent: "worker",
        model: MODEL_REF,
      }),
    ]
  return [text(STARTED), stall]
}

/**
 * The scenario at `seed`: its three frames by name, played once a seed (the three tests read the
 * same run, as the real tests read one replay).
 */
const played = new Map<number, Record<string, ReadonlyArray<string>>>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((frames) => Effect.sync(() => played.set(seed, frames)))),
  })
const play = (seed: number) => {
  const owner = fixtureChildRows()
  return App.seed(BOOT, { key: "prime-sidebar", seed, model, title: () => TITLE, rpc: owner.rpc }, (tui) =>
    Effect.gen(function* () {
      owner.attach(tui.server)
      const frames: Record<string, ReadonlyArray<string>> = {}
      const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
      const running = has("◆ 1 subagent")
      // The row once it shows the worker's thought.
      const row = (frame: ReadonlyArray<string>) => frame.some((line) => new RegExp(`${WORKER.description}  ●──◆──○  implement  gpt-sim-model +\\d+s  `).test(line) && line.includes(WORKER.thought))
      // The sidebar titles the session in its own column, right of the transcript.
      const sidebar = (frame: ReadonlyArray<string>) => frame.some((line) => line.indexOf(TITLE) >= WIDE - SIDEBAR)
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("sidebar-wide", (frame) => has(STARTED)(frame) && running(frame) && row(frame) && sidebar(frame), 30_000)
      frames.wide = tui.text()
      yield* tui.resize(NARROW, ROWS)
      yield* tui.until("sidebar-narrow", (frame) => running(frame) && row(frame) && !sidebar(frame), 30_000)
      frames.narrow = tui.text()
      yield* tui.resize(WIDE, ROWS)
      yield* tui.until("sidebar-wide-again", (frame) => running(frame) && row(frame) && sidebar(frame), 30_000)
      frames["wide-again"] = tui.text()
      return frames
    }),
  )
}

/** The composer area: from the dock's count line to the end, left of the sidebar column. */
const composer = (lines: ReadonlyArray<string> = []) => {
  const dock = lines.findIndex((line) => / ◆ \d+ subagents?\b/.test(line))
  if (dock < 0) return []
  return lines.slice(dock).map((line) => line.slice(0, WIDE - SIDEBAR))
}
const sidebarOf = (frame: ReadonlyArray<string> = []) => frame.map((line) => line.slice(WIDE - SIDEBAR)).join("\n")
const golden = (frames: Record<string, ReadonlyArray<string>>, names: ReadonlyArray<string>) =>
  Effect.forEach(names, (name) => Effect.map(Golden.check("prime-sidebar", `sidebar-${name}`, frames[name]), (lines) => lines.map((line) => `${name} ${line}`))).pipe(
    Effect.map((each) => each.flat()),
  )

seeded("wide, the sidebar holds the session and the dock counts the worker", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* scenario(seed)
    expect(yield* golden(frames, ["wide", "wide-again"])).toEqual([])
    for (const frame of [frames.wide, frames["wide-again"]]) {
      expect(sidebarOf(frame)).toContain("money worker")
      expect(composer(frame)[0]).toStartWith(" ◆ 1 subagent")
    }
  }),
)

seeded("wide, with the sidebar open, the worker's row stays beneath the composer", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* scenario(seed)
    for (const frame of [frames.wide, frames["wide-again"]])
      expect(composer(frame)[1]?.trimEnd()).toMatch(new RegExp(`${ROW.source}Check the money parser first\\.$`))
  }),
)

seeded("narrow, there is no sidebar and the worker's row is back under the count", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* scenario(seed)
    expect(yield* golden(frames, ["narrow"])).toEqual([])
    const shown = composer(frames.narrow)
    expect(shown[0]).toStartWith(" ◆ 1 subagent")
    expect(shown[1]).toMatch(new RegExp(`${ROW.source}Check the money parser first\\.$`))
  }),
)

App.closeTest()
