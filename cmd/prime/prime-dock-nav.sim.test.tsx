// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock's tabs inline under the composer, on the simulated TUI (sim-tui/):
// the fork's real TUI in this process with Prime and the escape plugin loaded
// by path, in front of the server double, on a virtual clock. The root starts
// eight background workers (two more than the dock's row limit) and the wake
// server's stand-in (`rpc`) answers one running job, so the dock's tab line
// reads `◆ 8 subagents · 0 shells · 1 job`. With a draft in the prompt, Down
// puts the caret on the tab line (no panel pops up); → → makes Jobs the active
// tab, its row under the line; ← ← back, ↓ walks the subagent rows past the
// limit, the window following the caret and saying `8 of 8`; the hint line
// names the caret's row's keys. Escape gives the prompt back its keys, the
// draft whole; a typed character in the dock goes to the prompt too; Enter on
// a worker's row opens it.
import { Effect, Option, Schema } from "effect"
import type { JobShown } from "@dotfiles/opencode-wake/job"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import * as App from "../../sim-tui/app.ts"
import { litWords } from "./dock-lit.ts"
import { MODEL_REF, type Model, type Rpc, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-nav.sim.test.tsx"
/** Seeds this file runs: a seed starts eight workers and walks the dock, so 2 keep most of the file's 5 s free. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 140, height: 44 }

App.bootTest(BOOT)

const ASK = "Fix the eight parsers in eight workers."
const STARTED = "All eight workers are on it."
const DRAFT = "half a thought"
const WORKERS = Array.from({ length: 8 }, (_, at) => ({ id: `call_w${at}`, title: `Parser ${at + 1} fix`, brief: `Worker brief ${at + 1}.`, working: `Reading parser ${at + 1}` }))
const JOB = { id: "jnav01", note: "Build the parsers.", command: "bun run build" }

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
/** The host's background-work panel: its tab row in the composer's frame. */
const popup = (frame: ReadonlyArray<string>) => frame.some((line) => /┃\s+Subagents(\s|$)/.test(line))
/** The composer's rows: the rail's run above the dock. */
const composer = (frame: ReadonlyArray<string>) => frame.filter((line) => line.startsWith(" ┃")).join("\n")
/** The dock's lit words (its caret's tab or row) at a seed's named frame. */
const lits = new Map<string, ReadonlyArray<string>>()
const lit = (seed: number, name: string) => Option.getOrElse(Option.fromUndefinedOr(lits.get(`${seed}:${name}`)), () => [])
/** The dock holding the keys: its hints show. */
const holds = (frame: ReadonlyArray<string>) => dock(frame).some((line) => /Down rows|Enter open|Esc back/.test(line))
/** A subagent's view: its title behind its parent's on the top bar. */
const inside = (frame: ReadonlyArray<string>) => (frame[0] ?? "").includes(" › ")
/** The hint line: the dock's last row with `Esc back`. */
const hints = (frame: ReadonlyArray<string>) => dock(frame).find((line) => line.includes("Esc back")) ?? ""

const NAMES = ["tabs", "jobs", "rows", "scrolled", "back", "typed", "opened"] as const
type Name = (typeof NAMES)[number]

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-dock-nav", seed, model, title: () => "parsers", rpc: wakes }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Name, ReadonlyArray<string>>()
      const save = (name: Name) =>
        Effect.sync(() => {
          shots.set(name, tui.text())
          lits.set(`${seed}:${name}`, litWords(tui.frame()))
        })
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("started", (frame) => has(STARTED)(frame) && has("8 subagents")(frame) && has("1 job")(frame) && WORKERS.slice(0, 6).every((worker) => has(worker.working)(frame)))
      yield* tui.type(DRAFT)
      yield* tui.until("drafted", (frame) => composer(frame).includes(DRAFT))
      // Down: the caret on the tab line, on Subagents; no panel.
      yield* tui.press({ name: "down" })
      yield* tui.until("the tab line", (frame) => holds(frame) && /^\s*◆ 8 subagents/.test(tabLine(frame)))
      yield* save("tabs")
      // → →: Jobs, its row under the line.
      yield* tui.press({ name: "right" })
      yield* tui.press({ name: "right" })
      yield* tui.until("the Jobs tab", (frame) => dock(frame).some((line) => line.includes(JOB.id) && line.includes(JOB.note)))
      yield* save("jobs")
      // ← ←, then ↓ onto the first row, then past the limit.
      yield* tui.press({ name: "left" })
      yield* tui.press({ name: "left" })
      yield* tui.press({ name: "down" })
      yield* tui.until("the first row", (frame) => dock(frame).some((line) => line.includes("Enter open")))
      yield* save("rows")
      for (let step = 0; step < 9; step++) yield* tui.press({ name: "down" })
      yield* tui.until("scrolled", has("8 of 8"))
      yield* save("scrolled")
      // Escape: the prompt has the keys again, the draft whole; a typed character lands there.
      yield* tui.press({ name: "escape" })
      yield* tui.type("!")
      yield* tui.until("back", (frame) => composer(frame).includes(`${DRAFT}!`))
      yield* save("back")
      // In the dock again, a typed character goes to the prompt, and the prompt has the keys.
      yield* tui.press({ name: "down" })
      yield* tui.until("the tab line again", holds)
      yield* tui.type("?")
      yield* tui.until("typed", (frame) => composer(frame).includes(`${DRAFT}!?`) && !holds(frame))
      yield* save("typed")
      // Enter on a worker's row opens it.
      yield* tui.press({ name: "down" })
      yield* tui.press({ name: "down" })
      yield* tui.press({ name: "enter" })
      yield* tui.until("opened", (frame) => inside(frame) && has(WORKERS[0]!.working)(frame))
      yield* save("opened")
      return (name: Name): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => [])
    }),
  )

/** The scenario at `seed`, played once a seed (the tests read the same run). */
const played = new Map<number, (name: Name) => ReadonlyArray<string>>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () =>
      play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("Down from the prompt puts the caret on the dock's tab line, and no panel pops up", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(popup(shots("tabs"))).toBe(false)
    expect(tabLine(shots("tabs"))).toMatch(/^\s*◆ 8 subagents\s+·\s+0 shells\s+·\s+1 job/)
    // Only the caret's tab is lit; the line's words and the rows keep their columns.
    expect(lit(seed, "tabs")).toEqual(["◆ 8 subagents"])
    expect(hints(shots("tabs"))).toContain("Down rows · ←/→ tabs · Esc back")
  }),
)

seeded("→ → makes the third tab, Jobs, the active one, its rows under the line", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(popup(shots("jobs"))).toBe(false)
    expect(dock(shots("jobs")).join("\n")).toMatch(new RegExp(`${JOB.id} +${JOB.note.replaceAll(".", "\\.")} +${JOB.command} +running`))
    // The workers' rows give way to the tab's.
    expect(dock(shots("jobs")).join("\n")).not.toContain(WORKERS[0]!.title)
  }),
)

seeded("↓ walks the rows past the dock's limit: the window follows the caret and says where it is", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(lit(seed, "rows")).toHaveLength(1)
    const rows = (frame: ReadonlyArray<string>) => WORKERS.filter((worker) => has(worker.title)(dock(frame)))
    expect(rows(shots("rows")).map((worker) => worker.title)).toEqual(WORKERS.slice(0, 6).map((worker) => worker.title))
    // ↓ nine times from the first row stops on the last: the window shows the last six, the caret on the eighth.
    expect(rows(shots("scrolled")).map((worker) => worker.title)).toEqual(WORKERS.slice(2).map((worker) => worker.title))
    expect(lit(seed, "scrolled")).toEqual([expect.stringContaining(WORKERS[7]!.title)])
    expect(dock(shots("scrolled")).join("\n")).toContain("8 of 8")
  }),
)

seeded("the hint line names the keys of the caret's row", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(hints(shots("scrolled"))).toContain("Enter open · Ctrl+D interrupt · ←/→ tabs · Esc back")
    expect(dock(shots("scrolled")).filter((line) => line.includes("Esc back"))).toHaveLength(1)
  }),
)

seeded("Escape gives the prompt its keys back, the draft whole; a typed character in the dock types in the prompt", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(composer(shots("back"))).toContain(`${DRAFT}!`)
    expect(lit(seed, "back")).toEqual([])
    expect(hints(shots("back"))).toBe("")
    expect(composer(shots("typed"))).toContain(`${DRAFT}!?`)
    expect(lit(seed, "typed")).toEqual([])
  }),
)

seeded("Enter on a worker's row opens it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(inside(shots("opened"))).toBe(true)
    expect(shots("opened")[0]).toContain(WORKERS[0]!.title)
  }),
)

App.closeTest()
