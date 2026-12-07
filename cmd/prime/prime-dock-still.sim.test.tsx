// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock holds still when it takes the keys, on the simulated TUI (sim-tui/):
// the fork's real TUI in this process with Prime and the escape plugin loaded
// by path, in front of the server double, on a virtual clock. The caret is an
// underline under its tab's label or its row's first words (the agent's name),
// never a fill and never a column of its own, and the hints share a line the
// dock already draws: the line under the rows (`+2 more`, `1 of 8`) while it
// has one, else the tab line's right end. So with the caret on the tab line and
// on a row, against the dock with the prompt holding the keys, the frame has as
// many lines, and every cell holds the same character on the same ground in
// the same colour, save the hints' own place; the underline is the one change,
// on exactly the label's or the name's cells. It plays three workers (no line
// under the rows), then five more (a `+2 more` line), then a phone's width,
// where the dock is its tab line alone (rows.ts, `compact`) until the caret is on
// a tab, which shows its rows (dock.ts `opened`); from there to a row it holds still.
import { Effect, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-still.sim.test.tsx"
/** Seeds this file runs: a seed starts eight workers and walks the dock three times, so 2 keep most of the file's 5 s free. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const WIDE = 140
const HEIGHT = 44
/** A phone's width: under rows.ts's COMPACT_WIDTH (60). */
const NARROW = 52
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: WIDE, height: HEIGHT }

App.bootTest(BOOT)

const FIRST = "Fix the first three parsers in three workers."
const MORE = "Now fix the other five in five more workers."
const STARTED = "Three workers are on it."
const ADDED = "Five more are on it."
const DRAFT = "half a thought"
const WORKERS = Array.from({ length: 8 }, (_, at) => ({ id: `call_s${at}`, title: `Parser ${at + 1} fix`, brief: `Still brief ${at + 1}.`, working: `Reading parser ${at + 1}` }))

const spawn = (from: number, to: number) =>
  WORKERS.slice(from, to).map((worker) =>
    subagent({ id: worker.id, input: { agent: "general", description: worker.title, prompt: worker.brief, background: true }, title: worker.title, agent: "general", model: MODEL_REF }),
  )
const model: Model = ({ text: prompt, step }) => {
  if (prompt === FIRST) return [spawn(0, 3), [text(STARTED)]][step] ?? []
  if (prompt === `${DRAFT}${MORE}`) return [spawn(3, 8), [text(ADDED)]][step] ?? []
  const worker = WORKERS.find((each) => prompt.includes(each.brief))
  if (worker && step === 0) return [text(worker.working), stall]
  return []
}

/** One cell of a frame: its character and its colours and attributes. */
type Cell = { readonly ch: string; readonly fg: string; readonly bg: string; readonly attributes: number }
const cellsOf = (frame: App.Frame): ReadonlyArray<ReadonlyArray<Cell>> =>
  frame.lines.map((line) => line.spans.flatMap((span) => Array.from(span.text, (ch) => ({ ch, fg: span.fg, bg: span.bg, attributes: span.attributes }))))
const textOf = (row: ReadonlyArray<Cell>) => row.map((cell) => cell.ch).join("")

/** The hints' first words (the hint line's `Down rows`, a row's `Enter open`), from which on a line is theirs. */
const HINTS = /(?:Down rows|Enter open|←\/→ tabs|Esc back)/
/** The dock's tab line. */
const TAB_LINE = /◆ \d+ subagents?/

/** OpenTUI's underline attribute (TextAttributes.UNDERLINE). */
const UNDERLINE = 1 << 3
/** Whether `cell` is underlined. */
const underlined = (cell: Cell) => (cell.attributes & UNDERLINE) !== 0

/** A cell past a line's end. */
const BLANK: Cell = { ch: "", fg: "", bg: "", attributes: 0 }
const cellAt = (row: ReadonlyArray<Cell>, x: number): Cell => row[x] ?? BLANK

/**
 * The first of `row`'s cells before `end` that moved from `before`'s: another character, another ground (the
 * caret fills nothing), another colour, or another attribute than the underline (the caret's one mark).
 */
function firstMove(before: ReadonlyArray<Cell>, row: ReadonlyArray<Cell>, end: number, y: number): Option.Option<string> {
  for (let x = 0; x < end; x++) {
    const now = cellAt(row, x)
    const was = cellAt(before, x)
    const at = `line ${y} col ${x}: '${now.ch}'`
    if (now.ch !== was.ch) return Option.some(`${at} was '${was.ch}' in "${textOf(row).trimEnd()}"`)
    if (now.bg !== was.bg) return Option.some(`${at} took another ground in "${textOf(row).trimEnd()}"`)
    if (now.fg !== was.fg) return Option.some(`${at} changed colour in "${textOf(row).trimEnd()}"`)
    if ((now.attributes | UNDERLINE) !== (was.attributes | UNDERLINE)) return Option.some(`${at} changed attributes in "${textOf(row).trimEnd()}"`)
  }
  return Option.none()
}

/** Where the hints start on a frame's line, with the gap before them; none on a line without them. */
const hintStart = (row: ReadonlyArray<Cell>): Option.Option<number> =>
  Option.map(Option.fromNullishOr(HINTS.exec(textOf(row))), (found) => Math.max(0, found.index - 3))

/**
 * Every cell of `focused` against the same cell of `rest`: outside the hints' place, the same
 * character on the same ground in the same colour, only the underline free to change (`marked`
 * says where). The line under the rows is the hints' when they are on it: there its words
 * (`+2 more` to `1 of 8`) may change, from the same column.
 */
const moved = (rest: ReadonlyArray<ReadonlyArray<Cell>>, focused: ReadonlyArray<ReadonlyArray<Cell>>): ReadonlyArray<string> => {
  const found: Array<string> = []
  if (rest.length !== focused.length) found.push(`${rest.length} lines at rest, ${focused.length} with the keys`)
  focused.forEach((row, y) => {
    const before = rest[y] ?? []
    const hints = hintStart(row)
    const footLine = Option.isSome(hints) && !TAB_LINE.test(textOf(row))
    if (footLine) {
      const lead = (line: ReadonlyArray<Cell>) => textOf(line).search(/\S/)
      if (lead(before) !== lead(row)) found.push(`line ${y}: the line under the rows starts at ${lead(row)}, was ${lead(before)}`)
      return
    }
    found.push(...Option.toArray(firstMove(before, row, Option.getOrElse(hints, () => Math.max(row.length, before.length)), y)))
  })
  return found
}

/** The runs of cells the caret marked (underlined, where the rest was not), each run's text, line by line. */
const marked = (rest: ReadonlyArray<ReadonlyArray<Cell>>, focused: ReadonlyArray<ReadonlyArray<Cell>>): ReadonlyArray<string> =>
  focused.flatMap((row, y) =>
    row
      .map((cell, x) => [cell.ch, "\u0000"][Number(!underlined(cell) || underlined(cellAt(rest[y] ?? [], x)))])
      .join("")
      .split("\u0000")
      .filter((run) => run !== ""),
  )

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const holds = (frame: ReadonlyArray<string>) => /Down rows|Enter open/.test(frame.join("\n"))

type Shot = ReadonlyArray<ReadonlyArray<Cell>>
const NAMES = ["few", "few-tabs", "few-row", "many", "many-tabs", "many-row", "narrow", "narrow-tabs", "narrow-row"] as const
type Name = (typeof NAMES)[number]

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-dock-still", seed, model, title: () => "parsers" }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Name, Shot>()
      const save = (name: Name) => Effect.sync(() => shots.set(name, cellsOf(tui.frame())))
      /** At rest, then Down to the tab line, Down to the first row, and Escape back. */
      const walk = (rest: Name, tabs: Name, row: Option.Option<Name>) =>
        Effect.gen(function* () {
          yield* save(rest)
          yield* tui.press({ name: "down" })
          yield* tui.until(`${tabs}: the dock holds the keys`, holds)
          yield* save(tabs)
          yield* Effect.forEach(Option.toArray(row), (name) =>
            Effect.gen(function* () {
              yield* tui.press({ name: "down" })
              yield* tui.until(`${name}: the caret on a row`, has("Enter open"))
              yield* save(name)
            }),
          )
          yield* tui.press({ name: "escape" })
          yield* tui.until(`${rest}: the prompt holds the keys again`, (frame) => !holds(frame))
        })
      yield* tui.type(FIRST)
      yield* tui.press({ name: "enter" })
      yield* tui.until("three started", (frame) => has(STARTED)(frame) && has("3 subagents")(frame) && WORKERS.slice(0, 3).every((worker) => has(worker.working)(frame)))
      yield* tui.type(DRAFT)
      yield* tui.until("drafted", has(DRAFT))
      yield* walk("few", "few-tabs", Option.some("few-row"))
      // Five more, asked after the draft: the rows past the limit, and the line under them.
      yield* tui.type(MORE)
      yield* tui.press({ name: "enter" })
      yield* tui.until("five more", (frame) => has(ADDED)(frame) && has("+2 more")(frame) && WORKERS.slice(3, 6).every((worker) => has(worker.working)(frame)))
      yield* tui.type(DRAFT)
      yield* tui.until("drafted again", has(DRAFT))
      yield* walk("many", "many-tabs", Option.some("many-row"))
      // A phone's width: the dock is its tab line alone; Down to the tab line shows the tab's rows, Down again goes into them.
      yield* tui.resize(NARROW, HEIGHT)
      yield* tui.until("narrow", (frame) => has("8 subagents")(frame) && !has(WORKERS[0]!.title)(frame))
      yield* walk("narrow", "narrow-tabs", Option.some("narrow-row"))
      yield* tui.resize(WIDE, HEIGHT)
      return (name: Name): Shot => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => [])
    }),
  )

/** The scenario at `seed`, played once a seed (the tests read the same run). */
const played = new Map<number, (name: Name) => Shot>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("three rows: the caret on the tab line and on a row moves nothing, the hints at the tab line's end", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(moved(shots("few"), shots("few-tabs"))).toEqual([])
    expect(moved(shots("few"), shots("few-row"))).toEqual([])
    // The tab's label alone, not its diamond; the row's agent name alone, not its glyph or the padding after it.
    expect(marked(shots("few"), shots("few-tabs"))).toEqual(["3 subagents"])
    // The first row is the newest worker (mods/prime/units.ts lists the newest first).
    expect(marked(shots("few"), shots("few-row"))).toEqual(["Parser 3 fix"])
    expect(shots("few-row").find((row) => textOf(row).includes(WORKERS[2]!.title) && row.some(underlined))).toBeDefined()
    expect(shots("few-tabs").map(textOf).find((line) => TAB_LINE.test(line))).toMatch(/◆ 3 subagents\s+Down rows · Esc back/)
  }),
)

seeded("eight rows: the hints take the line under them, which still starts where it did", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(moved(shots("many"), shots("many-tabs"))).toEqual([])
    expect(moved(shots("many"), shots("many-row"))).toEqual([])
    expect(marked(shots("many"), shots("many-tabs"))).toEqual(["8 subagents"])
    // The caret's row is the first, the newest started (mods/prime/units.ts lists the newest first).
    const first = Option.getOrElse(Option.map(Option.fromUndefinedOr(shots("many-row").map(textOf).find((line) => /^ Parser \d fix /.test(line))), (line) => line.trim().slice(0, "Parser 1 fix".length)), () => "")
    expect(marked(shots("many"), shots("many-row"))).toEqual([first])
    const lines = (name: Name) => shots(name).map((row) => textOf(row).trim())
    // The host's directory shares the line's row, at its right.
    expect(lines("many").some((line) => line.startsWith("+2 more · ↓ to see all "))).toBe(true)
    expect(lines("many-tabs").some((line) => line.startsWith("+2 more   Down rows · Esc back "))).toBe(true)
    expect(lines("many-row").some((line) => line.startsWith("1 of 8   Enter open · Ctrl+D interrupt · Esc back "))).toBe(true)
  }),
)

seeded("on a phone the caret on the tab line shows the tab's rows, and from there to a row the dock holds still: the hints on the line under them", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    const lines = (name: Name) => shots(name).map((row) => textOf(row).trim())
    expect(lines("narrow").some((line) => line.includes(WORKERS[0]!.title))).toBe(false)
    expect(lines("narrow-tabs").some((line) => line.includes(WORKERS[7]!.title))).toBe(true)
    expect(moved(shots("narrow-tabs"), shots("narrow-row"))).toEqual([])
    expect(marked(shots("narrow"), shots("narrow-tabs"))).toEqual(["8 subagents"])
    expect(lines("narrow-tabs").some((line) => /^\+2 more\s+Down rows/.test(line))).toBe(true)
  }),
)

App.closeTest()
