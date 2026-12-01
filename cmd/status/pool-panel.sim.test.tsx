// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The /pool panel on the simulated TUI (sim-tui/): the fork's real TUI with
// Prime and the status plugin loaded by path, in front of the server double,
// on a virtual clock. The pool's RPC is a stand-in answering a made-up reading
// (mods/status/pane-readings.ts `fable`: a Claude account with Fable resets,
// a Codex account, the fleet). Opened, the panel is about one screen of bars:
// at most 20 lines, a bar on each account's line, nothing wrapped, no claim
// history, no agents or runs, no absolute time.
import { Effect, Match, Option } from "effect"
import { READINGS } from "@dotfiles/opencode-status/pane-readings"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, type Rpc, text } from "../../sim-tui/server.ts"

const FILE = "cmd/status/pool-panel.sim.test.tsx"
/** Seeds this file runs: each boots a session and opens the panel once. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const WIDTH = 150
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/status"], width: WIDTH, height: 40 }

App.bootTest(BOOT)

const model: Model = () => [text("Done.")]
const READING = READINGS.fable

/** The pool's stand-in: each method the panel and the sidebar ask answers from the reading. */
const pool: Rpc = (call) => {
  if (call.rpcID !== "dotfiles-opencode.pool") return Option.none()
  return Match.value(call.method).pipe(
    Match.when("status", () => Option.some<unknown>(READING.pools)),
    Match.when("resets", () => Option.some<unknown>(READING.resets)),
    Match.when("fleet", () => Option.some<unknown>(READING.fleet)),
    Match.when("antigravity", () => Option.some<unknown>({ lines: [] })),
    Match.when("session", () => Option.some<unknown>({})),
    Match.orElse(() => Option.none()),
  )
}

/** The panel's lines: from its header down, right of the column the header starts at, blank ones dropped. */
const panelOf = (frame: ReadonlyArray<string>) => {
  const top = frame.findIndex((line) => line.includes("Account pool"))
  if (top < 0) return { column: -1, lines: [] }
  const column = (frame[top] ?? "").indexOf("Account pool")
  return { column, lines: frame.slice(top).flatMap((line) => Option.toArray(Option.liftPredicate(line.slice(column).trimEnd(), (shown) => shown.length > 0))) }
}

const BAR = /[█▌░│]{10}/

seeded("the panel is one short screen of bars: one per account, nothing wrapped, no history, agents, runs or timestamps", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shown = yield* App.seed(BOOT, { key: "pool-panel", seed, model, rpc: pool }, (tui) =>
      Effect.gen(function* () {
        yield* tui.until("the composer", (frame) => frame.some((line) => line.includes(MODEL_REF.id)))
        yield* tui.type("/pool")
        yield* tui.advance(300)
        yield* tui.press({ name: "enter" })
        yield* tui.until("the panel's accounts", (frame) => panelOf(frame).lines.some((line) => line.includes("a1")) && frame.join("\n").includes("Fleet"), 10_000)
        return tui.text()
      }),
    )
    const panel = panelOf(shown)
    expect(panel.column).toBeGreaterThan(0)
    expect(panel.lines.length).toBeLessThanOrEqual(20)
    // One line per account, its bar on it: a wrap would split the name from its bar.
    for (const account of [" a1 ", " codex 1 "]) {
      const line = panel.lines.find((each) => each.startsWith(account)) ?? ""
      expect(line).toMatch(BAR)
      expect(line).toMatch(/\d+%/)
    }
    // A grid: every bar starts in one column.
    expect(new Set(panel.lines.flatMap((line) => Option.toArray(Option.fromNullishOr(BAR.exec(line)?.index)))).size).toBe(1)
    // Each line ends inside the panel: none reaches the frame's edge, where a cut line would wrap.
    for (const line of panel.lines) expect(panel.column + line.length).toBeLessThan(WIDTH)
    const all = panel.lines.join("\n")
    for (const gone of ["Running agents", "Orchestrate runs", "Time in cells", "claimed ", "Accounts", "Mtok", "cred_"]) expect(all).not.toContain(gone)
    // No absolute time: no date, no clock time.
    expect(all).not.toMatch(/\d{4}-\d\d-\d\d|\d\d:\d\d|\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d/)
  }),
)

App.closeTest()
