// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock's keys inside a subagent's view, in the Prime look, on the
// simulated TUI (sim-tui/): the fork's real TUI with Prime and the escape
// plugin loaded by path, in front of the server double. Two workers run; the
// second is entered from the parent's dock. There Down puts the caret on the
// dock's tab line and Down again on its first row (the view stays), ↑ goes
// back up to the tab line, ↑ from there gives the prompt the keys (the view
// still stays), and only then ↑ on the empty prompt goes back to the parent.
import { Array as Arr, Effect, Option } from "effect"
import { dockOf } from "../../scenarios/dock-frame.ts"
import { litWords } from "./dock-lit.ts"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-subagent-panel.sim.test.tsx"
/** Seeds this file runs: sim-tui's measured headroom rule (a file keeps half its 5 s of CPU). */
const SEEDS = 3
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 106, height: 40 }

App.bootTest(BOOT)

const ASK = "Fix the money parsing and the dates in two workers."
const STARTED = "Both workers are on it."
const WORKERS = [
  { id: "call_money", title: "Fix money parsing", brief: "Worker brief: fix money parsing.", working: "Reading the parser" },
  { id: "call_dates", title: "Fix date parsing", brief: "Worker brief: fix date parsing.", working: "Reading the calendar" },
] as const
const NAMES = ["entered", "tabs", "row", "moved", "closed", "parent"] as const
type Name = (typeof NAMES)[number]

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** A subagent's view: its title behind its parent's on the top bar. */
const inside = (frame: ReadonlyArray<string>) => (frame[0] ?? "").includes(" › ")
/** The dock's tab line. */
const tabLine = (frame: ReadonlyArray<string>) => frame.find((line) => /◆ \d+ subagents?\s+·/.test(line)) ?? ""
/** Whether the dock holds the keys: its hints show (scenarios/dock-frame.ts). */
const holds = (frame: ReadonlyArray<string>) => dockOf(frame).open
/** The dock's rows the caret lights (its lit words, cmd/prime/dock-lit.ts), by the worker each lists. */
const caretOn = (lit: ReadonlyArray<string>) => WORKERS.flatMap((worker) => Arr.filter([worker.title], () => lit.some((words) => words.includes(worker.title))))
/** Whether the caret lights the tab line's Subagents tab. */
const onTabs = (lit: ReadonlyArray<string>) => lit.some((words) => /^◆ \d+ subagents?$/.test(words))
/** The dock row that lists `title`, below the tab line. */
const rowOf = (frame: ReadonlyArray<string>, title: string) => {
  const header = frame.indexOf(tabLine(frame))
  return frame.findIndex((line, y) => header >= 0 && y > header && line.includes(title))
}

const play = (seed: number) => {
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
  return App.seed(BOOT, { key: "prime-subagent-panel", seed, model, title: () => "parsing" }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Name, ReadonlyArray<string>>()
      const lits = new Map<Name, ReadonlyArray<string>>()
      const lit = () => litWords(tui.frame())
      const save = (name: Name) =>
        Effect.sync(() => {
          shots.set(name, tui.text())
          lits.set(name, lit())
        })
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("started", (frame) => has(STARTED)(frame) && has("2 subagents")(frame))
      // The parent's dock, its second worker entered.
      yield* tui.press({ name: "down" })
      yield* tui.until("the parent's dock", (frame) => holds(frame) && WORKERS.every((worker) => rowOf(frame, worker.title) >= 0))
      const listed = tui.text()
      const second = WORKERS.toSorted((a, b) => rowOf(listed, a.title) - rowOf(listed, b.title))[1]!
      yield* tui.press({ name: "down" })
      yield* tui.press({ name: "down" })
      yield* tui.press({ name: "enter" })
      yield* tui.until("entered", (frame) => inside(frame) && has(second.working)(frame) && !holds(frame))
      yield* tui.advance(1_000)
      yield* save("entered")
      // Down: the caret's highlight on the tab line; Down again: on the first row.
      yield* tui.press({ name: "down" })
      yield* tui.until("the subagent's dock", (frame) => holds(frame) && onTabs(lit()))
      yield* save("tabs")
      yield* tui.press({ name: "down" })
      yield* tui.until("the first row", () => caretOn(lit()).length === 1)
      yield* save("row")
      // ↑ goes back up to the tab line.
      yield* tui.press({ name: "up" })
      yield* tui.advance(500)
      yield* save("moved")
      // ↑ from the tab line gives the prompt the keys.
      yield* tui.press({ name: "up" })
      yield* tui.advance(500)
      yield* save("closed")
      // ↑ on the empty prompt goes back to the parent.
      yield* tui.press({ name: "up" })
      yield* tui.until("parent", (frame) => !inside(frame) && has(ASK)(frame), 10_000)
      yield* save("parent")
      const shot = (name: Name) => shots.get(name) ?? []
      const litOf = (name: Name) => lits.get(name) ?? []
      return {
        second,
        shots: { entered: shot("entered"), tabs: shot("tabs"), row: shot("row"), moved: shot("moved"), closed: shot("closed"), parent: shot("parent") },
        lits: { tabs: litOf("tabs"), row: litOf("row"), moved: litOf("moved") },
      }
    }),
  )
}

/** The scenario at `seed`, played once a seed (the tests read the same run). */
const played = new Map<number, Effect.Success<ReturnType<typeof play>>>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("Down in a subagent's view gives the dock the keys, its caret on the tab line, then on the first row; the view stays", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { second, shots, lits } = yield* scenario(seed)
    expect(inside(shots.entered)).toBe(true)
    expect(holds(shots.tabs)).toBe(true)
    expect(onTabs(lits.tabs)).toBe(true)
    expect(caretOn(lits.tabs)).toEqual([])
    expect(inside(shots.row)).toBe(true)
    expect(has(second.working)(shots.row)).toBe(true)
    const first = WORKERS.toSorted((a, b) => rowOf(shots.row, a.title) - rowOf(shots.row, b.title))[0]!
    expect(caretOn(lits.row)).toEqual([first.title])
    // ↑ from the first row: the tab line again, the view still the subagent's.
    expect(onTabs(lits.moved)).toBe(true)
    expect(inside(shots.moved)).toBe(true)
  }),
)

seeded("↑ from the dock's tab line gives the prompt the keys and keeps the view; ↑ again goes to the parent", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { second, shots } = yield* scenario(seed)
    expect(inside(shots.closed)).toBe(true)
    expect(has(second.working)(shots.closed)).toBe(true)
    expect(holds(shots.closed)).toBe(false)
    expect(inside(shots.parent)).toBe(false)
    expect(has(STARTED)(shots.parent)).toBe(true)
  }),
)

App.closeTest()
