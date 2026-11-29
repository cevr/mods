// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock on a phone-sized terminal (rows.ts, `compact`: under 60 columns),
// on the simulated TUI (sim-tui/): the fork's real TUI in this process with
// Prime and the escape plugin loaded by path, in front of the server double,
// on a virtual clock. There the dock is collapsed to its tab line, no rows
// under it. The root starts eight background workers and the wake server's
// stand-in answers one running job: `◆ 8 subagents · 0 shells · 1 job`. With a
// draft in the prompt, Down puts the caret on the tab line, still collapsed;
// Down again opens the rows (the six-row limit, `1 of 8`, the hint line), the
// caret on the first; → → walks the tabs with the rows still open (Shells'
// empty line, then the job's row); Escape gives the prompt its keys back, the
// draft whole, and the dock is its tab line again.
import { Effect, Option, Schema } from "effect"
import type { JobShown } from "@dotfiles/opencode-wake/job"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import * as App from "../../sim-tui/app.ts"
import { litWords } from "./dock-lit.ts"
import { MODEL_REF, type Model, type Rpc, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-narrow.sim.test.tsx"
/** Seeds this file runs: a seed starts eight workers and walks the dock, so 2 keep most of the file's 5 s free. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
/** A phone's width: under rows.ts's COMPACT_WIDTH (60), tall enough that the height alone would not collapse it. */
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 52, height: 44 }

App.bootTest(BOOT)

const ASK = "Fix the eight parsers in eight workers."
const STARTED = "All eight workers are on it."
const DRAFT = "half a thought"
const WORKERS = Array.from({ length: 8 }, (_, at) => ({ id: `call_w${at}`, title: `Parser ${at + 1} fix`, brief: `Worker brief ${at + 1}.`, working: `Reading parser ${at + 1}` }))
const JOB = { id: "jnar01", note: "Build the parsers.", command: "bun run build" }

const Session = Schema.Struct({ sessionID: Schema.String })
/** The wake server's stand-in: no wakes, and one job running from the epoch. */
const wakes: Rpc = (call) => {
  if (call.rpcID !== WAKES.id) return Option.none()
  if (call.method === "pending") return Option.some({ now: App.EPOCH, entries: [], notices: [] })
  if (call.method !== "jobs") return Option.none()
  return Schema.decodeUnknownOption(Session)(call.input).pipe(
    Option.map(({ sessionID }) => ({
      now: App.EPOCH,
      jobs: [
        { ...JOB, sessionID, cwd: "/nonexistent/loop-probe-x", setAt: App.EPOCH, startedAt: App.EPOCH, logTail: "", state: "running" } satisfies JobShown,
      ],
    })),
  )
}

const model: Model = ({ text: prompt, step }) => {
  if (prompt === ASK)
    return (
      [
        WORKERS.map((worker) =>
          subagent({ id: worker.id, input: { agent: "general", description: worker.title, prompt: worker.brief, background: true }, title: worker.title, agent: "general", model: MODEL_REF }),
        ),
        [text(STARTED)],
      ][step] ?? []
    )
  const worker = WORKERS.find((each) => prompt.includes(each.brief))
  if (worker && step === 0) return [text(worker.working), stall]
  return []
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The dock's tab line. */
const tabLine = (frame: ReadonlyArray<string>) => frame.find((line) => /◆ \d+ subagents?\s+·\s+\d+ shells?/.test(line)) ?? ""
/** Everything from the tab line down: the dock's rows and its hint line. */
const dock = (frame: ReadonlyArray<string>) => frame.slice(Math.max(0, frame.indexOf(tabLine(frame))))
/** The composer's rows: the rail's run above the dock. */
const composer = (frame: ReadonlyArray<string>) => frame.filter((line) => line.startsWith(" ┃")).join("\n")
/** The dock's lit words (its caret's tab or row) at a seed's named frame. */
const lits = new Map<string, ReadonlyArray<string>>()
const lit = (seed: number, name: string) => Option.getOrElse(Option.fromUndefinedOr(lits.get(`${seed}:${name}`)), () => [])
/** The dock holding the keys: its hints show. */
const holds = (frame: ReadonlyArray<string>) => dock(frame).some((line) => /Down rows|Enter open|Esc back/.test(line))
/** The workers whose rows the dock draws. */
const rows = (frame: ReadonlyArray<string>) => WORKERS.filter((worker) => has(worker.title)(dock(frame)))
/** The line with the dock's hints: their first keys, which a phone's width still shows. */
const hints = (frame: ReadonlyArray<string>) => dock(frame).find((line) => /Down rows|Enter open/.test(line)) ?? ""
const jobRow = (frame: ReadonlyArray<string>) => dock(frame).some((line) => line.includes(JOB.id))

const NAMES = ["tabs", "rows", "shells", "jobs", "back"] as const
type Name = (typeof NAMES)[number]

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-dock-narrow", seed, model, title: () => "parsers", rpc: wakes }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Name, ReadonlyArray<string>>()
      const save = (name: Name) =>
        Effect.sync(() => {
          shots.set(name, tui.text())
          lits.set(`${seed}:${name}`, litWords(tui.frame()))
        })
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("started", (frame) => has(STARTED)(frame) && has("8 subagents")(frame) && has("1 job")(frame))
      yield* tui.type(DRAFT)
      yield* tui.until("drafted", (frame) => composer(frame).includes(DRAFT))
      // Down: the caret on the tab line; the dock still collapsed.
      yield* tui.press({ name: "down" })
      yield* tui.until("the tab line", (frame) => holds(frame) && /^\s*◆ 8 subagents/.test(tabLine(frame)))
      yield* save("tabs")
      // Down again: the rows open, the caret on the first.
      yield* tui.press({ name: "down" })
      yield* tui.until("the first row", (frame) => dock(frame).some((line) => line.includes("Enter open")))
      yield* save("rows")
      // →: Shells, open with its empty line; → again: Jobs, its row.
      yield* tui.press({ name: "right" })
      yield* tui.until("the Shells tab", has("No shell commands"))
      yield* save("shells")
      yield* tui.press({ name: "right" })
      yield* tui.until("the Jobs tab", jobRow)
      yield* save("jobs")
      // Escape: the prompt has the keys again, the draft whole; a typed character lands there.
      yield* tui.press({ name: "escape" })
      yield* tui.type("!")
      yield* tui.until("back", (frame) => composer(frame).includes(`${DRAFT}!`) && hints(frame) === "")
      yield* save("back")
      return (name: Name): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => [])
    }),
  )

/** The scenario at `seed`, played once a seed (the tests read the same run). */
const played = new Map<number, (name: Name) => ReadonlyArray<string>>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })


seeded("on a phone, Down puts the caret on the collapsed dock's tab line: no rows under it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(lit(seed, "tabs")).toEqual(["◆ 8 subagents"])
    expect(rows(shots("tabs"))).toEqual([])
    expect(hints(shots("tabs"))).toContain("Down rows")
  }),
)

seeded("Down from the tab line opens the rows, the caret on the first: six of them, where it is, and the row's keys", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(rows(shots("rows")).map((worker) => worker.title)).toEqual(WORKERS.slice(0, 6).map((worker) => worker.title))
    expect(lit(seed, "rows")).toEqual([expect.stringContaining(WORKERS[0]!.title)])
    expect(dock(shots("rows")).join("\n")).toContain("1 of 8")
    expect(hints(shots("rows"))).toContain("Enter open")
  }),
)

seeded("→ walks the tabs with the rows still open", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(dock(shots("shells")).join("\n")).toContain("No shell commands")
    expect(jobRow(shots("jobs"))).toBe(true)
    expect(rows(shots("jobs"))).toEqual([])
  }),
)

seeded("Escape gives the prompt its keys back, the draft whole, and collapses the dock to its tab line", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(composer(shots("back"))).toContain(`${DRAFT}!`)
    expect(lit(seed, "back")).toEqual([])
    expect(tabLine(shots("back"))).toMatch(/◆ 8 subagents/)
    expect(rows(shots("back"))).toEqual([])
    expect(jobRow(shots("back"))).toBe(false)
  }),
)

seeded("in every frame the keys are in one place, and the caret is only on a line the dock draws", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    for (const name of NAMES) expect(lit(seed, name).length, name).toBeLessThanOrEqual(1)
    // While collapsed no row is drawn, so the caret is on the tab line; open, it is on a row drawn.
    expect(lit(seed, "tabs")).toEqual(["◆ 8 subagents"])
    expect(rows(shots("rows")).some((worker) => lit(seed, "rows").some((line) => line.includes(worker.title)))).toBe(true)
  }),
)

App.closeTest()
