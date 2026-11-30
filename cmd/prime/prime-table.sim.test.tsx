// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A reply's table in the fork's real TUI on the simulated TUI (sim-tui/), with
// Prime loaded by path (its Prose fits tables, mods/prime/tui/table.ts): at 160
// columns the table is the grid; resized to 45 it is a list, each column's
// name a heading line with its value below and a rule between rows; back at
// 160 the grid again.
import { Effect } from "effect"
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

/** The reply's rows, trimmed, from its first line to its last. */
const reply = (shown: ReadonlyArray<string>) => {
  const rows = shown.map((line) => line.trim())
  const first = rows.findIndex((line) => line.endsWith("Two units ran."))
  const last = rows.findIndex((line, row) => row > first && line.endsWith("That is all."))
  return rows.slice(first, last + 1).map((line) => line.replace(/^.*?(Two units ran\.)$/, "$1"))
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

App.closeTest()
