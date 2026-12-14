// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock's nested rows on a phone from inside a subagent's view, on the simulated TUI (sim-tui/): the fork's real
// TUI with Prime and the escape plugin loaded by path, in front of the server double. Six workers, each started by the
// one before, list at depths 0 to 5. At a 40-cell terminal every nested row keeps NESTED_NAME_MIN cells of its name,
// in the root's view and in a subagent's, where the mark column leads each row; the row at depth 3 there moves the part
// after its track as a marquee, its words read in turn. A family with no nesting draws in both views, at 160, 100 and
// 40 cells, exactly as before nesting.
import { Array as Arr, Effect, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, stall, subagent, text } from "../../sim-tui/server.ts"
import { NESTED_NAME_MIN } from "../../mods/prime/units.ts"

const FILE = "cmd/prime/prime-subagent-nest-view.sim.test.tsx"
/** Seeds this file runs: two families, each drawn in two views. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 160, height: 44 }

App.bootTest(BOOT)

type Worker = { readonly id: string; readonly title: string; readonly brief: string; readonly working: string }
const worker = (id: string, title: string, working: string): Worker => ({ id: `call_${id}`, title, brief: `Worker brief: ${title}.`, working })
const call = (each: Worker) =>
  subagent({ id: each.id, input: { agent: "general", description: each.title, prompt: each.brief, background: true }, title: each.title, agent: "general", model: MODEL_REF })

const NEST_ASK = "Rewrite the parser, all the way down."
/** The chain, each started by the one before: its place is its depth in the list. */
const CHAIN = [
  worker("alpha", "Alpha parser rewrite", "Reading the parser and its tables"),
  worker("bravo", "Bravo grammar pass", "Reading the grammar and its rules"),
  worker("charlie", "Charlie lexer tables", "Rebuilding the lexer tables now"),
  worker("delta", "Delta fuzz the grammar", "Fuzzing the grammar with corpora"),
  worker("echo", "Echo corpus builder", "Building the corpus from fixtures"),
  worker("foxtrot", "Foxtrot shrink cases", "Shrinking the failing cases"),
] as const
const FLAT_ASK = "Fix the money parsing, the dates and the cents."
const FLAT = [
  worker("money", "Money parsing fix", "Reading the parser"),
  worker("dates", "Dates parsing fix", "Reading the calendar"),
  worker("cents", "Cents rounding", "Writing the cents tests"),
] as const

const nested: Model = ({ text: prompt, step }) => {
  if (prompt === NEST_ASK) return [[call(CHAIN[0])], [text("On it.")]][step] ?? []
  const at = CHAIN.findIndex((each) => prompt.includes(each.brief))
  if (at < 0) return []
  // Each starts the next, then settles in; the last only settles in.
  const starts = Option.match(Arr.get(CHAIN, at + 1), { onNone: () => [], onSome: (below) => [[call(below)]] })
  return [...starts, [text(CHAIN[at]!.working), stall]][step] ?? []
}
const flat: Model = ({ text: prompt, step }) => {
  if (prompt === FLAT_ASK) return [FLAT.map(call), [text("On it.")]][step] ?? []
  const found = FLAT.find((each) => prompt.includes(each.brief))
  if (found && step === 0) return [text(found.working), stall]
  return []
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const tabLine = (frame: ReadonlyArray<string>) => frame.find((line) => /◆ \d+ subagents?/.test(line)) ?? ""
/** The tab line and the `count` rows under it. */
const dockOf = (frame: ReadonlyArray<string>, count: number) => {
  const header = frame.indexOf(tabLine(frame))
  return frame.slice(header, header + 1 + count)
}
/** The subagent whose view this is: the top bar ends its breadcrumb with its title. */
const viewing = (title: string) => (frame: ReadonlyArray<string>) => (frame[0] ?? "").includes(`› ${title}`)
const cellOf = (frame: ReadonlyArray<string>, shown: string) => {
  const y = frame.findLastIndex((line) => line.includes(shown))
  const line = frame[y] ?? ""
  return { x: Array.from(line.slice(0, line.indexOf(shown))).length, y }
}
/** A row's name column as drawn: its part before the track less the 2-cell gap, the mark column and the tree lines or depth mark. */
const columnOf = (row: string) => (row.split(/[●◆○]/)[0] ?? "").slice(0, -2).replace(/^\s*›?\s*(?:\d+›)?[\s│├└]*/, "")
/** A row's name as drawn: its name column less its padding. */
const nameOf = (row: string) => columnOf(row).trimEnd()
/** The row listing `each` (by its title's first word, which differs worker to worker). */
const rowOf = (dock: ReadonlyArray<string>, each: Worker) => dock.find((line) => nameOf(line).startsWith(each.title.split(" ")[0]!)) ?? ""

/** The family drawn by `model` after `ask`: the root's view at each width, then `enter`'s view at each, and a phone's frames for 3 s there. */
const play = (key: string, seed: number, model: Model, ask: string, workers: ReadonlyArray<Worker>, enter: Worker) =>
  App.seed(BOOT, { key, seed, model, title: () => "parsing" }, (tui) =>
    Effect.gen(function* () {
      const click = (at: { readonly x: number; readonly y: number }) =>
        Effect.gen(function* () {
          yield* tui.mouse({ action: "move", ...at })
          yield* tui.mouse({ action: "down", ...at })
          yield* tui.mouse({ action: "up", ...at })
        })
      /** The dock at 160, 100 and 40 cells (on a phone the caret on its tab line, so its rows show), back at 160 after. */
      const widths = Effect.gen(function* () {
        const shots: Array<ReadonlyArray<string>> = []
        for (const width of [160, 100, 40]) {
          yield* tui.resize(width, 44)
          if (width === 40) yield* tui.press({ name: "down" })
          yield* tui.advance(500)
          shots.push(dockOf(tui.text(), workers.length))
        }
        return shots
      })
      yield* tui.type(ask)
      yield* tui.press({ name: "enter" })
      yield* tui.until("started", (frame) => workers.every((each) => has(each.working)(frame)), 20_000)
      yield* tui.advance(2_000)
      const root = yield* widths
      yield* tui.press({ name: "escape" })
      yield* tui.resize(160, 44)
      yield* tui.advance(500)
      yield* click(cellOf(tui.text(), enter.title.split(" ")[0]!))
      yield* tui.until("entered", (frame) => viewing(enter.title)(frame) && has(enter.working)(frame), 10_000)
      yield* tui.advance(1_000)
      const inside = yield* widths
      // The phone's rows inside the view, a frame every 250 ms (the marquee's step) for 30 s while it moves.
      const moving: Array<ReadonlyArray<string>> = []
      for (let step = 0; step < 120; step++) {
        yield* tui.advance(250)
        moving.push(dockOf(tui.text(), workers.length))
      }
      return { root, inside, moving }
    }),
  )

const playedNest = new Map<number, Effect.Success<ReturnType<typeof play>>>()
const playedFlat = new Map<number, Effect.Success<ReturnType<typeof play>>>()
const once = (kept: typeof playedNest, seed: number, run: () => ReturnType<typeof play>) =>
  Option.match(Option.fromUndefinedOr(kept.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => run().pipe(Effect.tap((done) => Effect.sync(() => kept.set(seed, done)))),
  })
const nest = (seed: number) => once(playedNest, seed, () => play("prime-subagent-nest-view", seed, nested, NEST_ASK, CHAIN, CHAIN[5]))
const plain = (seed: number) => once(playedFlat, seed, () => play("prime-subagent-nest-view-flat", seed, flat, FLAT_ASK, FLAT, FLAT[1]))

seeded("at a 40-cell terminal every nested row keeps NESTED_NAME_MIN cells of its name, in the root's view and inside a subagent's", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* nest(seed)
    for (const dock of [run.root[2]!, run.inside[2]!]) {
      // The name's room; a cut at a word's end drops the space before its ellipsis (line.ts `fit`), so its text may end a cell short of it.
      for (const each of CHAIN.slice(1)) {
        expect(Array.from(columnOf(rowOf(dock, each))).length).toBeGreaterThanOrEqual(NESTED_NAME_MIN)
        expect(Array.from(nameOf(rowOf(dock, each))).length).toBeGreaterThanOrEqual(NESTED_NAME_MIN - 1)
      }
      dock.forEach((line) => expect(Array.from(line).length).toBeLessThanOrEqual(40))
    }
    // Inside the view the mark column leads every row, the shown one's marked.
    expect(rowOf(run.inside[2]!, CHAIN[5])).toMatch(/^\s*›/)
  }),
)

seeded("inside a subagent's view on a phone, the depth-3 row moves the part after its track through its room, its words read in turn", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* nest(seed)
    const tails = run.moving.map((dock) => (rowOf(dock, CHAIN[3]).split(/[●◆○]+(?:──[●◆○])*/)[1] ?? "").trim())
    // Its five cells of room show the model, the time and the update in turn, never an ellipsis alone.
    expect(new Set(tails).size).toBeGreaterThan(10)
    expect(tails.some((tail) => tail.includes("model"))).toBe(true)
    expect(tails.some((tail) => tail.includes("Fuzz"))).toBe(true)
    expect(tails.some((tail) => tail === "…")).toBe(false)
  }),
)

seeded("a family with no nesting draws in both views, at 160, 100 and 40 cells, as before nesting", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* plain(seed)
    expect({ root: run.root, inside: run.inside }).toEqual(FLAT_GOLDEN)
  }),
)

/** The flat family's dock as mods 45e9f642 drew it (the tab line and its rows). */
const FLAT_GOLDEN = {
  root: [
    [
      " ◆ 3 subagents",
      " Cents rounding     ●──◆──○  implement  gpt-sim-model      2s  Writing the cents tests",
      " Dates parsing fix  ●──◆──○  implement  gpt-sim-model      2s  Reading the calendar",
      " Money parsing fix  ●──◆──○  implement  gpt-sim-model      2s  Reading the parser                                       /tmp/opencode/packages/tui:main",
    ],
    [
      " ◆ 3 subagents",
      " Cents rounding     ●──◆──○  implement  gpt-sim-model      3s  Writing the cents tests",
      " Dates parsing fix  ●──◆──○  implement  gpt-sim-model      3s  Reading the calendar",
      " Money parsing fix  ●──◆──○  implement  gpt-sim-model      3s  Reading the parser",
    ],
    [
      " ◆ 3 subagents     Down rows · Esc back",
      " Cents roun…  ●──◆──○  gpt-sim-model",
      " Dates pars…  ●──◆──○  gpt-sim-model",
      " Money pars…  ●──◆──○  gpt-sim-model",
    ],
  ],
  inside: [
    [
      " ◆ 3 subagents",
      "   Cents rounding     ●──◆──○  implement  gpt-sim-model      5s  Writing the cents tests",
      " › Dates parsing fix  ●──◆──○  implement  gpt-sim-model      5s  Reading the calendar",
      "   Money parsing fix  ●──◆──○  implement  gpt-sim-model      5s  Reading the parser",
    ],
    [
      " ◆ 3 subagents",
      "   Cents rounding     ●──◆──○  implement  gpt-sim-model      6s  Writing the cents tests",
      " › Dates parsing fix  ●──◆──○  implement  gpt-sim-model      6s  Reading the calendar",
      "   Money parsing fix  ●──◆──○  implement  gpt-sim-model      6s  Reading the parser",
    ],
    [
      " ◆ 3 subagents     Down rows · Esc back",
      "   Cents ro…  ●──◆──○  gpt-sim-model",
      " › Dates pa…  ●──◆──○  gpt-sim-model",
      "   Money pa…  ●──◆──○  gpt-sim-model",
    ],
  ],
}

App.closeTest()
