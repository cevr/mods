// The dock's units: which unit an agent works, its stage from the dock's data, and its row's columns.
import { describe, expect, test } from "bun:test"
import type { Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Option } from "effect"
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
      ["dock-routes", "build", false, 2, true, "b"],
      ["batch-7", "verify", false, 1, true, "c"],
      ["old", "landed", false, 0, false, "d"],
      ["sweep", "build", true, 0, false, "e"],
      ["parked", "build", false, 0, false, "f"],
    ])
    expect(units.map((unit) => Option.getOrUndefined(unit.age))).toEqual([5_000, 1_000, 3_600_000, 60_000, 30_000])
  })

  test("landed and done units show only when asked; a unit with a lane that has not landed stays", () => {
    expect(shownUnits(units, false).map((unit) => unit.name)).toEqual(["dock-routes", "batch-7", "parked"])
    expect(shownUnits(units, true)).toHaveLength(5)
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
  const unit = (name: string, stage: Unit["stage"], working: number, update: string): Unit => ({ name, id: name, ids: [name], stage, active: true, done: false, working, update, state: "working", age: Option.some(90_000) })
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
