// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A finished automatic compaction with the compaction_fold experiment on, at verbosity low on the simulated TUI
// (sim-tui/): Prime draws it as one line, and its summary opens and closes with the host's fold (the slot's `fold`,
// mods/prime/tui/compaction.tsx). A click on the line opens the block and its summary; a click on its rule closes it;
// the palette's "Toggle compaction summary" does the same, below All and at All, where the closed rule reads `+`.
import { Array as Arr, Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import type { Model } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-compaction-fold.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 100, height: 30, config: { experimental: { compaction_fold: true } } }

App.bootTest(BOOT)

const SUMMARY = "The work so far: the parser is fixed."
const LINE = "◇ Compacted automatically"
const RULE = "Automatic compaction"
const model: Model = () => []
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const lacks = (shown: string) => (frame: ReadonlyArray<string>) => !has(shown)(frame)
/** The rows that hold the compaction: its line, or its rule and summary. */
const compaction = (frame: ReadonlyArray<string>) => frame.flatMap((line) => Arr.filter([line.replace(/─+/g, "─").trim()], () => [LINE, RULE, SUMMARY].some((each) => line.includes(each))))

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-compaction-fold", seed, model, title: () => "compacted" }, (tui) =>
    Effect.gen(function* () {
      const root = tui.server.session({ title: "compacted" })
      tui.server.history(root, [{ ask: "Fix the parser.", steps: ["Fixed it."] }])
      tui.server.compacted(root, SUMMARY)
      tui.server.history(root, [{ ask: "Go on.", steps: ["Going on."] }])
      yield* tui.navigate(root)
      yield* tui.until("the line", has(LINE))
      const closed = compaction(tui.text())
      const click = (shown: string) =>
        Effect.gen(function* () {
          const y = tui.text().findIndex((line) => line.includes(shown))
          const x = tui.text()[y]?.indexOf(shown) ?? 0
          yield* tui.mouse({ action: "down", x: x + 2, y })
          yield* tui.mouse({ action: "up", x: x + 2, y })
        })
      yield* click(LINE)
      yield* tui.until("the summary", has(SUMMARY))
      const opened = compaction(tui.text())
      yield* click(RULE)
      yield* tui.until("the line again", (frame) => has(LINE)(frame) && lacks(SUMMARY)(frame))
      const reclosed = compaction(tui.text())
      const palette = Effect.gen(function* () {
        yield* tui.press({ name: "p", ctrl: true })
        yield* tui.type("Toggle compaction summary")
        yield* tui.advance(200)
        yield* tui.press({ name: "enter" })
        yield* tui.advance(300)
      })
      yield* palette
      yield* tui.until("the summary by the palette", has(SUMMARY))
      const byPalette = compaction(tui.text())
      // At All the open summary stays open; the palette closes it to its rule.
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.advance(300)
      yield* palette
      yield* tui.until("the rule closed at All", (frame) => has(RULE)(frame) && lacks(SUMMARY)(frame))
      const closedAtAll = compaction(tui.text())
      // Back below All, as the next seed starts.
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.until("below All again", has(LINE))
      return { closed, opened, reclosed, byPalette, closedAtAll }
    }),
  )

seeded("a folded compaction summary opens and closes by a click and by the palette, below All and at All", ({ seed, expect }) =>
  Effect.gen(function* () {
    const seen = yield* play(seed)
    const open = ["─ − Automatic compaction · 50.0K in · 20 out ─", SUMMARY]
    const line = ["◇ Compacted automatically · 50k → 20 tokens"]
    expect(seen).toEqual({
      closed: line,
      opened: open,
      reclosed: line,
      byPalette: open,
      closedAtAll: ["─ + Automatic compaction · 50.0K in · 20 out ─"],
    })
  }),
)

App.closeTest()
