// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A reply's table in the fork's real TUI on the simulated TUI (sim-tui/), with
// Prime loaded by path (its Prose fits tables, mods/prime/tui/table.ts): at 160
// columns the table is the grid; resized to 45 it is a list, each column's
// name a heading line with its value below and a rule between rows; back at
// 160 the grid again. The owner's table, one cell a long sentence, stays a
// grid at 170 and at 100 columns (the grid wraps the sentence) and is the
// heading list at 45.
import { Effect, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import { type Model, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-table.sim.test.tsx"
/** One streamed reply and two resizes a seed: well inside a file's CPU headroom at 2. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 160, height: 60 }

App.bootTest(BOOT)

const ASK = "Which units ran?"
const REPLY = [
  "Two units ran.",
  "",
  "| unit | state | note | owner |",
  "|---|---|---|---|",
  "| **draw** | [[Failed: 3 tests]] | see `bun test` output | [docs](https://example.com/d) |",
  "| lint | [[Done]] | | cvr |",
  "",
  "That is all.",
].join("\n")

const model: Model = ({ step }) => [[text(REPLY)]][step] ?? []

const done = (shown: ReadonlyArray<string>) => shown.join("\n").includes("That is all.") && !shown.join("\n").includes("Executing")

/** The reply's rows, trimmed, from its first line (`opening`) to its last. */
const reply = (shown: ReadonlyArray<string>, opening = "Two units ran.") => {
  const rows = shown.map((line) => line.trim())
  const first = rows.findIndex((line) => line.endsWith(opening))
  const last = rows.findIndex((line, row) => row > first && line.endsWith("That is all."))
  // The opening line without the gutter drawn before it.
  const bare = (line: string) => Option.getOrElse(Option.as(Option.filter(Option.some(line), (row) => row.endsWith(opening)), opening), () => line)
  return rows.slice(first, last + 1).map(bare)
}

const grid = (rows: ReadonlyArray<string>) => rows.some((line) => line.includes("│ unit") && line.includes("│ owner"))

seeded("a reply's table: the grid at 160 columns, headings and rules at 45, the grid again at 160", ({ seed, expect }) =>
  App.seed(BOOT, { key: "prime-table", seed, model, title: () => "units" }, (tui) =>
    Effect.gen(function* () {
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("reply", done)
      const wide = reply(tui.text())
      expect(grid(wide)).toBe(true)
      yield* tui.resize(45, 60)
      yield* tui.until("list", (shown) => reply(shown).includes("owner"))
      const narrow = reply(tui.text())
      expect(grid(narrow)).toBe(false)
      const rule = narrow.findIndex((line) => /^─{20,}$/.test(line))
      expect(narrow.slice(0, rule)).toEqual(["Two units ran.", "", "unit", "draw", "state", "✗ Failed: 3 tests", "note", "see bun test output", "owner", "docs (https://example.com/d)"])
      expect(narrow.slice(rule + 1)).toEqual(["unit", "lint", "state", "✓ Done", "note", "owner", "cvr", "", "That is all."])
      yield* tui.resize(160, 60)
      yield* tui.until("grid", (shown) => grid(reply(shown)))
      expect(reply(tui.text())).toEqual(wide)
    }),
  ),
)

/** The owner's table (2026-11-30): a wide Rex pane drew it as a list for its one long-sentence cell. */
const SENTENCE = "74% of 21.5 GB allocated is per-test keys, each rebuilding one memo; garbage collection is 51% of CPU"
const OWNER = [
  "The costs:",
  "",
  "| Command | Instructions | Memory | Where it goes |",
  "|---|---|---|---|",
  `| \`ergo graph export\` on the compiler | 1,146.5 G | 919 MB | ${SENTENCE} |`,
  "| `ergo check` on the compiler | 412.0 G | 610 MB | parsing dominates: 38% in the lexer's token table |",
  "",
  "That is all.",
].join("\n")
const ownerModel: Model = ({ step }) => [[text(OWNER)]][step] ?? []
const costs = (shown: ReadonlyArray<string>) => reply(shown, "The costs:")
const ownerGrid = (rows: ReadonlyArray<string>) => rows.some((line) => line.includes("│ Command") && line.includes("│ Where it goes"))

seeded("the owner's table with a long-sentence cell: a grid at 170 and at 100 columns, the heading list at 45", ({ seed, expect }) =>
  App.seed({ ...BOOT, width: 170 }, { key: "prime-table-owner", seed, model: ownerModel, title: () => "costs" }, (tui) =>
    Effect.gen(function* () {
      yield* tui.type("Where do the costs go?")
      yield* tui.press({ name: "enter" })
      yield* tui.until("reply", done)
      const wide = costs(tui.text())
      expect(ownerGrid(wide)).toBe(true)
      // Every word of the long cell is drawn in the grid, whole, on one line or wrapped.
      const drawn = wide.join(" ")
      expect(SENTENCE.split(" ").filter((word) => !drawn.includes(word))).toEqual([])
      yield* tui.resize(100, 60)
      yield* tui.until("grid at 100", (shown) => ownerGrid(costs(shown)) && costs(shown).some((line) => line.includes("│ 919 MB")))
      const mid = costs(tui.text())
      expect(ownerGrid(mid)).toBe(true)
      expect(SENTENCE.split(" ").filter((word) => !mid.join(" ").includes(word))).toEqual([])
      yield* tui.resize(45, 60)
      yield* tui.until("list", (shown) => costs(shown).includes("Where it goes"))
      const narrow = costs(tui.text())
      expect(ownerGrid(narrow)).toBe(false)
      expect(narrow.filter((line) => /^─{20,}$/.test(line)).length).toBe(1)
    }),
  ),
)

App.closeTest()
