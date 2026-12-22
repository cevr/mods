// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock lists units on a track, on the simulated TUI (sim-tui/): the fork's real TUI in this process with Prime and
// the escape plugin loaded by path, in front of the server double, on a virtual clock. The root starts two
// implementors on one unit, a verifier on another, an implementor on a third that finishes, six one-off workers
// (each a unit of its own, named by its description), one more that finishes and a fourth unit's implementor that
// finishes, then lands the third unit's lane from a kernel cell, as an orchestrator does (it is offered only the
// kernel): the cell's record of its `work` land, kept by the kernel's own journal (mods/kernel/operations.ts), names
// the workspace it pushed. The fourth unit's lane lands through a direct orchestrate call. The orchestrate plugin
// writes both lands to the host's ledger (its dock RPC, decider/dock-record.ts `DOCK`, stood in for here: sim-tui/
// dock-ledger.ts), which the dock reads them from. The dock then reads one row
// per unit: its name,
// its track with its stage's diamond in its stage's column, its stage and `×2` for the unit two agents work; the landed
// units and the finished worker (no lane: done) hide, counted neither in the tab line nor in `+N more`, until ctrl+o (named on the hint line only while the dock holds the
// keys) shows them, the worker as `done`. The dock keeps its height through focus,
// ctrl+o at its row limit and every tab; focus is an underline on the row's name, no ground; no `queued` anywhere;
// with no subagent the dock's line is not drawn.
import { Effect, Option, Schema } from "effect"
import { journal } from "../../mods/kernel/operations.ts"
import * as App from "../../sim-tui/app.ts"
import { dockLedger } from "../../sim-tui/dock-ledger.ts"
import { called, MODEL_REF, type Model, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-units.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 140, height: 44 }

App.bootTest(BOOT)

const GO = "Start the units."
const LAND = "Land the retired unit."
const STARTED = "The units are on it."
const LANDED = "It landed."
const LANE = "/w/.work/mods/retired-unit"
const DIRECT = "/w/.work/mods/direct-unit"
type Started = { readonly id: string; readonly agent: string; readonly step?: { readonly run: string; readonly unit: string; readonly round: number }; readonly description: string; readonly brief: string; readonly says: string }
const AGENTS: ReadonlyArray<Started> = [
  // Started in this order, so the dock (the newest first) lists dock-routes, batch-7, then the explorers, the newest first.
  ...Array.from({ length: 6 }, (_, at) => ({ id: `call_g${at}`, agent: "general", description: `Explore parser ${at + 1}`, brief: `Brief G${at}.`, says: `reading parser ${at + 1}` })),
  { id: "call_f", agent: "general", description: "Check the logs", brief: "Brief F.", says: "" },
  { id: "call_d", agent: "implementor", step: { run: "repository", unit: "direct-unit", round: 1 }, description: `done work (lane: ${DIRECT})`, brief: "Brief D.", says: "" },
  { id: "call_r", agent: "implementor", step: { run: "repository", unit: "retired-unit", round: 1 }, description: `done work (lane: ${LANE})`, brief: "Brief R.", says: "" },
  { id: "call_v", agent: "verifier", step: { run: "repository", unit: "batch-7", round: 1 }, description: "batch-7", brief: "Brief V.", says: "reading the batch" },
  { id: "call_a", agent: "implementor", step: { run: "repository", unit: "dock-routes", round: 1 }, description: "the units (lane: /w/.work/mods/dock-routes)", brief: "Brief A.", says: "running bun test" },
  { id: "call_b", agent: "implementor", step: { run: "repository", unit: "dock-routes", round: 1 }, description: "the height (lane: /w/.work/mods/dock-routes)", brief: "Brief B.", says: "writing the law" },
]

/** The kernel call's metadata for a cell that ran `await tools.work({ action: "land" })`: the journal's own record of it (`landCell`). */
const cells = new Map<"land", Readonly<Record<string, Schema.Json>>>()
const landCell = Effect.gen(function* () {
  const record = journal(() => Effect.void)
  yield* record.around(
    "work",
    { action: "land" },
    Effect.succeed({ content: "Landed 1 workspace(s) as one push.", metadata: { action: "land", source: "/w/mods", pushed: "abc1234", landed: [{ path: LANE, head: "abc1234" }] } }),
  )
  const kept = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))(record.metadata())
  cells.set("land", kept)
})

const model: Model = ({ text: prompt, step }) => {
  if (prompt === GO)
    return [
      AGENTS.map((each) => subagent({ id: each.id, input: { agent: each.agent, ...Option.match(Option.fromUndefinedOr(each.step), { onNone: () => ({}), onSome: (step) => ({ step }) }), description: each.description, prompt: each.brief, background: true }, title: each.description, agent: each.agent, model: MODEL_REF })),
      [text(STARTED)],
    ][step] ?? []
  if (prompt === LAND)
    return [
      [
        called({ id: "call_land", tool: "kernel", input: { code: 'await tools.work({ action: "land" })' }, output: "Landed 1 workspace(s) as one push.", metadata: Option.getOrElse(Option.fromUndefinedOr(cells.get("land")), () => ({})) }),
        called({ id: "call_direct", tool: "orchestrate", input: { action: "land", units: ["direct-unit"] }, output: "Landed 1 workspace(s) as one push.", metadata: { action: "land", pushed: "def5678", landed: [{ path: DIRECT, head: "def5678" }] } }),
      ],
      [text(LANDED)],
    ][step] ?? []
  const agent = AGENTS.find((each) => prompt.includes(each.brief))
  if (agent && agent.says === "" && step === 0) return [text("Done.")]
  if (agent && step === 0) return [text(agent.says), stall]
  return []
}

/** One cell of a frame: its character, its ground and its attributes. */
type Cell = { readonly ch: string; readonly bg: string; readonly attributes: number }
type Shot = ReadonlyArray<ReadonlyArray<Cell>>
const cellsOf = (frame: App.Frame): Shot => frame.lines.map((line) => line.spans.flatMap((span) => Array.from(span.text, (ch) => ({ ch, bg: span.bg, attributes: span.attributes }))))
const textOf = (row: ReadonlyArray<Cell>) => row.map((cell) => cell.ch).join("")
const linesOf = (shot: Shot) => shot.map(textOf)
/** OpenTUI's underline attribute (TextAttributes.UNDERLINE). */
const UNDERLINE = 1 << 3
const TAB_LINE = /◆ \d+ subagents?/
/** The line a unit's row is on. */
const rowOf = (shot: Shot, name: string) => Option.fromNullishOr(shot.find((row) => textOf(row).trimStart().startsWith(`${name} `)))
/** Where the dock's tab line is: it moves up as the rows under it take more lines. */
const tabLineAt = (shot: Shot) => linesOf(shot).findIndex((line) => TAB_LINE.test(line))
/** The underlined runs of a line. */
const underlinedOf = (row: ReadonlyArray<Cell>) =>
  row
    .map((cell) => [cell.ch, "\u0000"][Number((cell.attributes & UNDERLINE) === 0)])
    .join("")
    .split("\u0000")
    .filter((run) => run !== "")

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const NAMES = ["empty", "rest", "tabs", "row", "expanded", "collapsed"] as const
type Name = (typeof NAMES)[number]

const play = (seed: number) => {
  // The host's ledger the dock reads its lands from, as the orchestrate plugin writes them.
  const ledger = dockLedger()
  return App.seed(BOOT, { key: "prime-dock-units", seed, model, title: () => "units", rpc: ledger.rpc }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Name, Shot>()
      const save = (name: Name) => Effect.sync(() => shots.set(name, cellsOf(tui.frame())))
      yield* save("empty")
      yield* tui.type(GO)
      yield* tui.press({ name: "enter" })
      // The three that finish hide at once (no live agent), so the count tells they ended: 9 agents still work.
      yield* tui.until("the units run", (frame) => has(STARTED)(frame) && has("writing the law")(frame) && has("◆ 9 subagents")(frame))
      yield* landCell
      ledger.landed([{ path: LANE, at: tui.server.clock() }, { path: DIRECT, at: tui.server.clock() }])
      yield* tui.type(LAND)
      yield* tui.press({ name: "enter" })
      yield* tui.until("the retired unit landed", (frame) => has(LANDED)(frame) && !has("retired-unit")(frame) && !has("direct-unit")(frame))
      yield* save("rest")
      yield* tui.press({ name: "down" })
      yield* tui.until("the dock holds the keys", has("Down rows"))
      yield* save("tabs")
      yield* tui.press({ name: "down" })
      yield* tui.until("the caret on the first unit", has("Enter open"))
      yield* save("row")
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.until("the hidden units are asked for", has("hide finished"))
      // They list after the eight live ones: the caret walks down to them, the window following it.
      for (let row = 0; row < 10; row++) yield* tui.press({ name: "down" })
      yield* tui.until("the landed units show", (frame) => has("retired-unit")(frame) && has("Check the logs")(frame))
      yield* save("expanded")
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.until("the landed unit hides again", (frame) => !has("retired-unit")(frame) && has("show finished")(frame))
      yield* save("collapsed")
      // The caret stayed down the list: up, a row at a time, to the tab line.
      for (let row = 0; row < 12 && !has("Down rows")(tui.text()); row++) {
        yield* tui.press({ name: "up" })
        yield* tui.advance(100)
      }
      yield* tui.until("back on the tab line", has("Down rows"))
      yield* tui.press({ name: "escape" })
      return (name: Name): Shot => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => [])
    }),
  )
}

const played = new Map<number, (name: Name) => Shot>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("a row per unit: its name, its track with its stage's diamond in its column, its stage, ×2 for two agents; the landed unit hidden", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    const rest = shots("rest")
    const routes = textOf(Option.getOrElse(rowOf(rest, "dock-routes"), () => []))
    const batch = textOf(Option.getOrElse(rowOf(rest, "batch-7"), () => []))
    expect(routes).toMatch(/ dock-routes +●──◆──○ {2}implement ×2 {2}gpt-sim-model +\d+s {2}(running bun test|writing the law)/)
    expect(batch).toMatch(/ batch-7 +●──●──◆ {2}verify {8}gpt-sim-model +\d+s {2}reading the batch/)
    expect(textOf(Option.getOrElse(rowOf(rest, "Explore parser 6"), () => []))).toMatch(/Explore parser 6 +●──◆──○ {2}implement/)
    // The tracks share their columns, each stage's diamond on its stage's: plan behind both, done.
    const track = routes.indexOf("●")
    expect(batch.indexOf("●")).toBe(track)
    expect([routes.indexOf("◆", track), batch.indexOf("◆", track)]).toEqual([track + 3, track + 6])
    // No role on the row, its model once, in its column; the landed unit hides; no queue count.
    expect(routes).not.toMatch(/implementor/)
    expect(routes.match(/gpt-sim-model/g)).toHaveLength(1)
    expect(linesOf(rest).join("\n")).not.toContain("retired-unit")
    expect(linesOf(rest).join("\n")).not.toContain("direct-unit")
    expect(Option.isNone(rowOf(rest, "Check the logs"))).toBe(true)
    expect(linesOf(rest).join("\n")).not.toContain("queued")
    // Counted at rest: the agents of dock-routes (two), batch-7 and the six explorers, the hidden units' agents not; six rows show, two more below.
    expect(linesOf(rest).find((line) => TAB_LINE.test(line))).toMatch(/◆ 9 subagents/)
    expect(linesOf(rest).join("\n")).toMatch(/\+2 more/)
  }),
)

seeded("focus is an underline on the unit's name, no ground; ctrl+o shows the landed unit and the done worker and is named only with the keys", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    const rest = Option.getOrElse(rowOf(shots("rest"), "dock-routes"), () => [])
    const focused = Option.getOrElse(rowOf(shots("row"), "dock-routes"), () => [])
    expect(underlinedOf(focused)).toEqual(["dock-routes"])
    expect(focused.map((cell) => cell.bg)).toEqual(rest.map((cell) => cell.bg))
    expect(linesOf(shots("rest")).join("\n")).not.toMatch(/ctrl\+o|show finished/i)
    expect(linesOf(shots("tabs")).join("\n")).toContain("Ctrl+O show finished")
    expect(linesOf(shots("row")).join("\n")).toContain("Ctrl+O show finished")
    expect(textOf(Option.getOrElse(rowOf(shots("expanded"), "retired-unit"), () => []))).toMatch(/retired-unit +●──●──● {2}landed/)
    expect(textOf(Option.getOrElse(rowOf(shots("expanded"), "direct-unit"), () => []))).toMatch(/direct-unit +●──●──● {2}landed/)
    expect(textOf(Option.getOrElse(rowOf(shots("expanded"), "Check the logs"), () => []))).toMatch(/Check the logs +●──●──○ {2}done /)
    expect(Option.isNone(rowOf(shots("collapsed"), "Check the logs"))).toBe(true)
    expect(linesOf(shots("expanded")).join("\n")).toContain("Ctrl+O hide finished")
  }),
)

seeded("the dock keeps its height through focus, ctrl+o at its row limit and every tab; with no subagent its line is not drawn", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    const at = tabLineAt(shots("rest"))
    expect(at).toBeGreaterThan(0)
    const kept = NAMES.slice(1)
    expect(kept.map((name) => [name, tabLineAt(shots(name))])).toEqual(kept.map((name) => [name, at]))
    expect(tabLineAt(shots("empty"))).toBe(-1)
  }),
)

App.closeTest()
