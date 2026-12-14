// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock's subagent list with a family nested three deep, on the simulated TUI
// (sim-tui/): the fork's real TUI with Prime and the escape plugin loaded by path,
// in front of the server double. The root starts three workers: the parser worker
// starts the lexer worker (which finishes) and the grammar worker, which starts a
// fuzz worker of its own; the dates verifier runs alone; the money worker starts a
// money-tests worker and finishes while it runs. The list is drawn wide (160), mid
// (100) and on a phone (40, the narrow path): each live descendant directly under
// its parent, a level three cells in wide and mid, one cell on a phone, every track
// at one x, and the deepest row's name whole on the phone. The tab line counts every
// live agent at every depth, as it did before nesting. A click on the deepest row
// opens that subagent, and ←/→ there moves to another and back, as on any row.
//
// A parent that ended while a child runs is not drawn here: in the server double
// (as on a host without the owner's lifecycle answer) a parent with a live child
// waits on it, so it is live itself; units-nest.test.ts holds that case.
import { Effect, Match, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-subagent-nest.sim.test.tsx"
/** Seeds this file runs: one family, drawn at three widths. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 160, height: 44 }

App.bootTest(BOOT)

const ASK = "Rewrite the parser, verify the dates and clean up the money code."
const STARTED = "Three workers are on it."
type Worker = { readonly id: string; readonly title: string; readonly brief: string; readonly working: string }
const worker = (id: string, title: string, working: string): Worker => ({ id: `call_${id}`, title, brief: `Worker brief: ${title}.`, working })
const PARSER = worker("parser", "Parser rewrite", "Reading the parser")
const LEXER = worker("lexer", "Lexer tables", "Lexer tables rebuilt")
const GRAMMAR = worker("grammar", "Grammar pass", "Reading the grammar")
const FUZZ = worker("fuzz", "Fuzz the grammar", "Fuzzing the grammar")
const DATES = worker("dates", "Verify dates", "Checking the calendar")
const MONEY = worker("money", "Money cleanup", "Money cleanup handed off")
const CENTS = worker("cents", "Cents tests", "Writing the cents tests")
/** The live family's rows (a finished child under a running parent is not live, so not listed), with their depth in the list. */
const LIVE = [
  { worker: MONEY, depth: 0 },
  { worker: CENTS, depth: 1 },
  { worker: DATES, depth: 0 },
  { worker: PARSER, depth: 0 },
  { worker: GRAMMAR, depth: 1 },
  { worker: FUZZ, depth: 2 },
] as const
const WIDTHS = { wide: 160, mid: 100, phone: 40 } as const
type Width = keyof typeof WIDTHS
const SHOWN: ReadonlyArray<Width> = ["wide", "mid", "phone"]

const call = (each: Worker) =>
  subagent({ id: each.id, input: { agent: "general", description: each.title, prompt: each.brief, background: true }, title: each.title, agent: "general", model: MODEL_REF })

const model: Model = ({ text: prompt, step }) => {
  if (prompt === ASK) return [[call(PARSER), call(DATES), call(MONEY)], [text(STARTED)]][step] ?? []
  const is = (each: Worker) => prompt.includes(each.brief)
  if (is(PARSER)) return [[call(LEXER), call(GRAMMAR)], [text(PARSER.working), stall]][step] ?? []
  if (is(GRAMMAR)) return [[call(FUZZ)], [text(GRAMMAR.working), stall]][step] ?? []
  // The money worker hands its tests to a worker of its own and finishes while that one runs.
  if (is(MONEY)) return [[call(CENTS)], [text(MONEY.working)]][step] ?? []
  // The lexer worker finishes under its running parent.
  if (is(LEXER)) return [[text(LEXER.working)]][step] ?? []
  const running = [FUZZ, DATES, CENTS].find(is)
  if (running && step === 0) return [text(running.working), stall]
  return []
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The dock's tab line. */
const tabLine = (frame: ReadonlyArray<string>) => frame.find((line) => /◆ \d+ subagents?/.test(line)) ?? ""

/** A subagent's view: its title behind its parent's on the top bar. */
const inside = (frame: ReadonlyArray<string>) => (frame[0] ?? "").includes(" › ")
/** The subagent whose view this is: the top bar ends its breadcrumb with its title. */
const viewing = (title: string) => (frame: ReadonlyArray<string>) => (frame[0] ?? "").includes(`› ${title}`)
/** The cell `shown` starts at on the last row holding it (the dock's, under the transcript), in characters (every glyph here takes one cell). */
const cellOf = (frame: ReadonlyArray<string>, shown: string) => {
  const y = frame.findLastIndex((line) => line.includes(shown))
  const line = frame[y] ?? ""
  return { x: Array.from(line.slice(0, line.indexOf(shown))).length, y }
}
/** A row's part before its track: its tree lines and its name (what it waits on comes after). */
const lead = (line: string) => line.split(/[●◆○]/)[0] ?? ""
/** Each live worker's row (found by its title's first four letters, which differ worker to worker) in the dock (its line under the tab line), where its name starts and where its track does. */
const rowsOf = (frame: ReadonlyArray<string>) => {
  const header = frame.indexOf(tabLine(frame))
  return LIVE.map(({ worker, depth }) => {
    const y = frame.findIndex((line, at) => header >= 0 && at > header && lead(line).includes(worker.title.slice(0, 4)))
    const line = frame[y] ?? ""
    const chars = Array.from(line)
    return { worker, depth, y, line, name: chars.findIndex((_, at) => chars.slice(at).join("").startsWith(worker.title.slice(0, 4))), track: chars.findIndex((char) => "●◆○".includes(char)) }
  })
}

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-subagent-nest", seed, model, title: () => "parsing" }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Width, ReadonlyArray<string>>()
      const click = (at: { readonly x: number; readonly y: number }) =>
        Effect.gen(function* () {
          yield* tui.mouse({ action: "move", ...at })
          yield* tui.mouse({ action: "down", ...at })
          yield* tui.mouse({ action: "up", ...at })
        })
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("started", (frame) => has(STARTED)(frame) && LIVE.every((each) => has(each.worker.title)(frame)))
      yield* tui.advance(2_000)
      shots.set("wide", tui.text())
      yield* tui.resize(WIDTHS.mid, 44)
      yield* tui.advance(500)
      shots.set("mid", tui.text())
      yield* tui.resize(WIDTHS.phone, 44)
      yield* tui.advance(500)
      // A phone's dock draws its rows once the caret is on its tab line.
      yield* tui.press({ name: "down" })
      yield* tui.advance(500)
      shots.set("phone", tui.text())
      // Wide again, the caret off the dock: a click on the deepest row opens it; → moves to another subagent, ← back.
      yield* tui.press({ name: "escape" })
      yield* tui.resize(WIDTHS.wide, 44)
      yield* tui.advance(500)
      yield* click(cellOf(tui.text(), FUZZ.title))
      yield* tui.until("entered", (frame) => viewing(FUZZ.title)(frame) && has(FUZZ.working)(frame), 10_000)
      yield* tui.advance(1_000)
      const entered = tui.text()
      yield* click({ ...cellOf(tui.text(), "←/→"), x: cellOf(tui.text(), "←/→").x + 2 })
      yield* tui.until("next", (frame) => inside(frame) && !viewing(FUZZ.title)(frame), 10_000)
      yield* tui.advance(1_000)
      const next = tui.text()
      yield* click(cellOf(tui.text(), "←/→"))
      yield* tui.until("previous", viewing(FUZZ.title), 10_000)
      const previous = tui.text()
      return { wide: shots.get("wide") ?? [], mid: shots.get("mid") ?? [], phone: shots.get("phone") ?? [], entered, next, previous }
    }),
  )

const played = new Map<number, Effect.Success<ReturnType<typeof play>>>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("every live descendant is listed directly under its parent, a level a step in at every width, every track at one x", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* scenario(seed)
    for (const name of SHOWN) {
      const rows = rowsOf(run[name])
      // Each row right under the one before it in the list: a child under its parent, the parent's own siblings after.
      expect(rows.map((row) => row.y - rows[0]!.y)).toEqual(rows.map((_, at) => at))
      expect(new Set(rows.map((row) => row.track)).size).toBe(1)
      // Wide and mid a level takes three cells (`└─ `); on a phone one, and a space before the name (`└ `).
      const level = (depth: number) => Match.value(name).pipe(Match.when("phone", () => depth + Number(depth > 0)), Match.orElse(() => depth * 3))
      expect(rows.map((row) => row.name - rows[0]!.name)).toEqual(rows.map((row) => level(row.depth)))
      rows.forEach((row) => expect(Array.from(row.line).length).toBeLessThanOrEqual(WIDTHS[name]))
    }
  }),
)

seeded("on a phone the deepest row keeps its whole name", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* scenario(seed)
    expect(rowsOf(run.phone).find((row) => row.worker === FUZZ)?.line).toContain(FUZZ.title)
  }),
)

seeded("the tab line counts every live agent at every depth: the six live workers, the finished lexer not", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* scenario(seed)
    expect(tabLine(run.wide)).toContain("6 subagents")
  }),
)

seeded("a click on the deepest row opens that subagent; → moves to another, ← back", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* scenario(seed)
    expect(run.entered[0]).toContain(`${GRAMMAR.title} › ${FUZZ.title}`)
    expect(inside(run.next) && !viewing(FUZZ.title)(run.next)).toBe(true)
    expect(viewing(FUZZ.title)(run.previous)).toBe(true)
  }),
)

App.closeTest()
