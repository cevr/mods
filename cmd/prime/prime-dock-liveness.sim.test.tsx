// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock of a long-lived root puts what is live first, on the simulated TUI (sim-tui/): the fork's real TUI with
// Prime loaded by path, in front of the server double, on a virtual clock. The root starts 15 implementors, each a
// unit with a lane: 11 finish at once and never land, and 4 keep working, started last. The dock shows only the 4
// working units; the 11 ended ones hide until ctrl+o (named on the hint line, as for the landed ones), which lists
// them after the 4. (The 111-unit dock is mods/prime/units.test.ts's.) The queue (its RPC stood in for) holds an item
// that needs the owner, and the dock says nothing of it. Focus on a row is an underline on its name, no ground, and
// the tab line keeps its place.
import { Effect, Option } from "effect"
import { QUEUE } from "../../mods/queue/queue.ts"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, type Rpc, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-liveness.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 140, height: 44 }

App.bootTest(BOOT)

const GO = "Start the units."
const STARTED = "The units are on it."
const ENDED = 11
const LIVE = ["live-a", "live-b", "live-c", "live-d"]
const name = (index: number) => `old-${String(index + 1).padStart(3, "0")}`
const UNITS = [...Array.from({ length: ENDED }, (_, index) => name(index)), ...LIVE]
const brief = (unit: string) => `Brief for ${unit}.`

const model: Model = ({ text: prompt, step }) => {
  if (prompt === GO)
    return [
      UNITS.map((unit, index) =>
        subagent({
          id: `call_${index}`,
          input: { agent: "implementor", step: { run: "repository", unit: unit, round: 1 }, description: `work (lane: /w/.work/mods/${unit})`, prompt: brief(unit), background: true },
          title: unit,
          agent: "implementor",
          model: MODEL_REF,
        }),
      ),
      [text(STARTED)],
    ][step] ?? []
  if (step !== 0) return []
  return Option.match(Option.fromUndefinedOr(LIVE.find((unit) => prompt.includes(brief(unit)))), {
    onNone: () => [text("Done.")],
    onSome: (live) => [text(`working on ${live}`), stall],
  })
}

/** The queue server's stand-in: one item that needs the owner. */
const rpc: Rpc = (call) => {
  if (call.rpcID !== QUEUE.id || call.method !== "get") return Option.none()
  return Option.some({ revision: 1, items: [{ id: "pick", text: "Pick the layout", state: "needs-you", owner: "mine" }] })
}

type Cell = { readonly ch: string; readonly bg: string; readonly attributes: number }
type Shot = ReadonlyArray<ReadonlyArray<Cell>>
const cellsOf = (frame: App.Frame): Shot => frame.lines.map((line) => line.spans.flatMap((span) => Array.from(span.text, (ch) => ({ ch, bg: span.bg, attributes: span.attributes }))))
const textOf = (row: ReadonlyArray<Cell>) => row.map((cell) => cell.ch).join("")
const linesOf = (shot: Shot) => shot.map(textOf)
/** OpenTUI's underline attribute (TextAttributes.UNDERLINE). */
const UNDERLINE = 1 << 3
const TAB_LINE = /◆ \d+ subagents?/
const tabLineAt = (shot: Shot) => linesOf(shot).findIndex((line) => TAB_LINE.test(line))
/** The dock's unit rows, top to bottom: the lines under its tab line that carry a track. */
const unitRows = (shot: Shot) => linesOf(shot).slice(tabLineAt(shot) + 1).filter((line) => /[●◆○]──/.test(line))
const namesOf = (shot: Shot) => unitRows(shot).map((line) => line.trim().split(/\s+/)[0] ?? "")
const underlinedOf = (row: ReadonlyArray<Cell>) =>
  row
    .map((cell) => [cell.ch, "\u0000"][Number((cell.attributes & UNDERLINE) === 0)])
    .join("")
    .split("\u0000")
    .filter((run) => run !== "")
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)

const NAMES = ["rest", "row", "all"] as const
type Name = (typeof NAMES)[number]

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-dock-liveness", seed, model, rpc, title: () => "units" }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Name, Shot>()
      const save = (shot: Name) => Effect.sync(() => shots.set(shot, cellsOf(tui.frame())))
      yield* tui.type(GO)
      yield* tui.press({ name: "enter" })
      yield* tui.until(
        "the old units ended, the live ones work",
        (frame) => has(STARTED)(frame) && has("◆ 4 subagents")(frame) && LIVE.every((unit) => has(`working on ${unit}`)(frame) || !has(unit)(frame)),
        30_000,
      )
      yield* tui.advance(2_000)
      yield* save("rest")
      yield* tui.press({ name: "down" })
      yield* tui.until("the dock holds the keys", has("Down rows"))
      yield* tui.press({ name: "down" })
      yield* tui.until("the caret on the first unit", has("Enter open"))
      yield* save("row")
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.until("the ended units show", has("Ctrl+O hide finished"))
      yield* save("all")
      yield* tui.press({ name: "escape" })
      return (shot: Name): Shot => Option.getOrElse(Option.fromUndefinedOr(shots.get(shot)), () => [])
    }),
  )

const played = new Map<number, (shot: Name) => Shot>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("of 15 units only the 4 working show, counted; ctrl+o lists the 11 ended after them", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(namesOf(shots("rest")).toSorted()).toEqual(LIVE)
    expect(linesOf(shots("rest")).join("\n")).not.toMatch(/more/)
    expect(linesOf(shots("rest")).find((line) => TAB_LINE.test(line))).toMatch(/◆ 4 subagents/)
    expect(linesOf(shots("row")).join("\n")).toContain("Ctrl+O show finished")
    expect(namesOf(shots("all")).slice(0, 4).toSorted()).toEqual(LIVE)
    expect(namesOf(shots("all"))[4]).toMatch(/^old-/)
    expect(linesOf(shots("all")).join("\n")).toMatch(/ 1 of 15 /)
  }),
)

seeded("no count of what needs the owner; focus an underline on the name, no ground; the tab line keeps its place", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    expect(linesOf(shots("rest")).join("\n")).not.toMatch(/needs? you/)
    const row = tabLineAt(shots("row")) + 1
    expect(underlinedOf(shots("row")[row] ?? [])).toEqual([namesOf(shots("row"))[0]])
    expect((shots("row")[row] ?? []).map((cell) => cell.bg)).toEqual((shots("rest")[row] ?? []).map((cell) => cell.bg))
    expect(tabLineAt(shots("row"))).toBe(tabLineAt(shots("rest")))
  }),
)

App.closeTest()
