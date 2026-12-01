// The dock's units: which unit an agent works, its stage from the dock's data, and its row's columns.
import { describe, expect, test } from "bun:test"
import type { Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Option } from "effect"
import { windowed } from "./rows.ts"
import { landsOf, MARKS, namedOf, shownUnits, TRACK_WIDTH, textOf, unitColumns, unitLine, unitsOf, type Unit } from "./units.ts"

const NOW = 10_000_000
const row = (id: string, role: string, unit: string, state: Row["state"], extra: Partial<Row> = {}): Row => ({ id, depth: 0, role, tone: "other", unit, state, update: `${id} says`, ...extra })
const LANE = "/w/.work/mods/dock-routes"

describe("the unit an agent works", () => {
  test("the skill's form names the unit and its lane; any other description is a unit of its own", () => {
    expect(namedOf({ role: "implementor", unit: `dock-routes r1 — the dock's units (lane: ${LANE})` })).toEqual({ name: "dock-routes", lane: Option.some(LANE), role: "implementor" })
    expect(namedOf({ role: "worker", unit: "worker sweep r2 - census" })).toEqual({ name: "sweep", lane: Option.none(), role: "worker" })
    expect(namedOf({ role: "general", unit: "Explore the dock code" })).toEqual({ name: "Explore the dock code", lane: Option.none(), role: "general" })
  })
})

describe("a unit's stage", () => {
  const rows = [
    row("a", "implementor", `dock-routes r1 — x (lane: ${LANE})`, "working", { since: NOW - 60_000 }),
    row("b", "implementor", "dock-routes r1", "waiting", { since: NOW - 5_000 }),
    row("c", "verifier", "batch-7 r1", "working", { since: NOW - 1_000 }),
    row("d", "implementor", "old r1 (lane: /w/.work/mods/old)", "done", { ended: NOW - 7_200_000 }),
    row("e", "worker", "sweep r1", "done", { ended: NOW - 60_000 }),
    row("f", "implementor", "parked r1 (lane: /w/.work/mods/parked)", "done", { ended: NOW - 30_000 }),
  ]
  const units = unitsOf(rows, [{ path: "/w/.work/mods/old/", at: NOW - 3_600_000 }], NOW)

  test("build while implementors work it, counted; verify while a verifier does; landed once its lane landed; ended with no lane, done; ended with one, its last stage", () => {
    expect(units.map((unit) => [unit.name, unit.stage, unit.done, unit.working, unit.active, unit.id])).toEqual([
      ["batch-7", "verify", false, 1, true, "c"],
      ["dock-routes", "build", false, 2, true, "b"],
      ["parked", "build", false, 0, false, "f"],
      ["sweep", "build", true, 0, false, "e"],
      ["old", "landed", false, 0, false, "d"],
    ])
    expect(units.map((unit) => Option.getOrUndefined(unit.age))).toEqual([1_000, 5_000, 30_000, 60_000, 3_600_000])
  })

  test("only units with a live agent show; the landed, done and ended unlanded ones only when asked", () => {
    expect(shownUnits(units, false).map((unit) => unit.name)).toEqual(["batch-7", "dock-routes"])
    expect(shownUnits(units, true)).toHaveLength(5)
  })

  test("the liveliest first: working now, the newest activity first; then waiting on the owner or held; then the rest, the newest first", () => {
    const ordered = unitsOf(
      [
        row("o", "implementor", "old", "done", { ended: NOW - 7_200_000 }),
        row("p", "implementor", "asks the owner", "blocked", { since: NOW - 600_000 }),
        row("h", "worker", "held", "latched", { since: NOW - 60_000 }),
        row("w", "implementor", "working long", "working", { since: NOW - 10_800_000, last: NOW - 120_000 }),
        row("n", "implementor", "working now", "working", { since: NOW - 3_600_000, last: NOW - 10_000 }),
        row("q", "implementor", "quiet", "done", { ended: NOW - 3_600_000 }),
      ],
      [],
      NOW,
    )
    expect(ordered.map((unit) => unit.name)).toEqual(["working now", "working long", "held", "asks the owner", "quiet", "old"])
  })

  // A 111-unit dock: 107 ended unlanded (one not known, quiet for days), and 4 working, started last.
  const ended = Array.from({ length: 107 }, (_, at) => row(`o${at}`, "implementor", `old-${at} r1 (lane: /w/old-${at})`, "done", { ended: NOW - 3_600_000 + at }))
  const lost = row("u", "implementor", "lost r1 (lane: /w/lost)", "unknown", { last: NOW - 48 * 3_600_000 })
  const working = ["a", "b", "c", "d"].map((id) => row(id, "implementor", `live-${id} r1 (lane: /w/live-${id})`, "working", { since: NOW - 7_200_000 }))
  const dock = unitsOf([...ended.slice(1), lost, ...working], [], NOW)

  test("a 111-unit dock with 4 working shows the 4; the 107 ended, and the one not known, show only when asked", () => {
    expect(shownUnits(dock, false).map((unit) => unit.name)).toEqual(["live-a", "live-b", "live-c", "live-d"])
  })

  test("asked, its first screenful still shows the 4 working first", () => {
    expect(windowed(shownUnits(dock, true), 0).rows.map((unit) => unit.name).slice(0, 4)).toEqual(["live-a", "live-b", "live-c", "live-d"])
  })

  test("a done unit's row: its last mark filled, the word done", () => {
    const sweep = units[3]!
    expect(textOf(unitLine(sweep, 80, unitColumns([sweep]), Option.none()))).toBe("sweep  ●──●──○──○  done    e says · 1m 00s")
  })

  test("a land reads from the root's completed land calls' metadata, kernel calls too", () => {
    const call = (status: "completed" | "error", metadata: Readonly<Record<string, string | ReadonlyArray<{ readonly path: string; readonly head: string }>>>) => ({ type: "call" as const, tool: "orchestrate", status, input: {}, metadata, completed: 7 })
    const lands = landsOf([
      { type: "assistant", parts: [call("completed", { action: "land", landed: [{ path: LANE, head: "abc" }] }), call("error", { action: "land", landed: [{ path: "/x", head: "d" }] })] },
      // A cell's land, as the kernel keeps it (mods/kernel/operations.ts): no time of its own, so its kernel call's end.
      { type: "assistant", parts: [{ ...call("completed", { action: "status" }), tool: "kernel", completed: 9, calls: [{ type: "call", tool: "work", status: "completed", input: {}, metadata: { action: "land", landed: [{ path: "/y" }] } }] }] },
    ])
    expect(lands).toEqual([{ path: LANE, at: 7 }, { path: "/y", at: 9 }])
  })
})

describe("a unit's row", () => {
  const unit = (name: string, stage: Unit["stage"], working: number, update: string): Unit => ({ name, id: name, ids: [name], stage, active: true, done: false, working, update, state: "working", age: Option.some(90_000), rank: 0, heard: Option.none() })
  const units = [unit("dock-routes", "build", 2, "running bun test"), unit("batch-7", "verify", 1, "editing"), unit("old", "landed", 0, "12 steps")]
  const cols = unitColumns(units)
  const lines = units.map((each) => textOf(unitLine(each, 80, cols, Option.none())))

  test("its name, a track whose marks share columns row to row with its stage's a diamond, its stage, the agents at it, then what it does and how long", () => {
    expect(lines).toEqual([
      "dock-routes  ●──◆──○──○  build  ×2  running bun test · 1m 30s",
      "batch-7      ●──●──◆──○  verify     editing · 1m 30s",
      "old          ●──●──●──◆  landed     12 steps · 1m 30s",
    ])
    // Each stage's mark sits in the same column on every row, on the rail, one cell wide.
    const track = 13
    lines.forEach((line) => {
      expect([0, 3, 6, 9].map((at) => line[track + at]).join("")).toMatch(/^[●◆○]{4}$/)
      expect(line.slice(track, track + TRACK_WIDTH).replace(/[●◆○]/g, "").split("")).toEqual(Array(6).fill("─"))
    })
    expect(lines.map((line) => line.indexOf(MARKS.now))).toEqual([track + 3, track + 6, track + 9])
  })

  test("narrower, the track drops first, then the update; a subagent's view leads with the mark column", () => {
    expect(textOf(unitLine(units[0]!, 44, cols, Option.none()))).toBe("dock-routes  build  ×2  running bu… · 1m 30s")
    expect(textOf(unitLine(units[0]!, 30, cols, Option.none()))).toBe("dock-routes  build  ×2  1m 30s")
    expect(textOf(unitLine(units[1]!, 80, cols, Option.some(true)))).toMatch(/^› batch-7 {6}●──●──◆──○/)
  })
})
