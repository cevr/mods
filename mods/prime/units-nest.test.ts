// The dock's subagent list with subagents that start subagents of their own: each live descendant under its parent,
// one level a step in, at every width. Wide and mid, the tree lines take a level three cells inside the name's
// column, every other column aligned; on a phone a level takes one cell, past NARROW_DEPTH_CAP levels a depth mark,
// and a nested row keeps its name's room. A parent with no live agent stays, dimmed, while a descendant is listed.
import { describe, expect, test } from "bun:test"
import type { Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Option } from "effect"
import { NARROW_ROOM_MIN } from "./panel.ts"
import { CAP, countLine, rowWidth, windowed } from "./rows.ts"
import { depthOf, NARROW_DEPTH_CAP, NESTED_NAME_MIN, narrowColumns, shownUnits, textOf, toneOf, unitColumns, unitLine, unitParts, unitsOf, type Unit, type UnitSegment } from "./units.ts"

const NOW = 10_000_000
const cells = (text: string) => Array.from(text).length
/** A worker of `unit` the root started `at` ms after the first; one no longer working ended a minute ago. */
const top = (id: string, unit: string, state: Row["state"], at: number): Row => {
  const row: Row = { id, depth: 0, role: "worker", tone: "other", unit: `worker ${unit} r1`, state, update: `${id} says`, since: NOW - 180_000 + at }
  return Option.match(Option.liftPredicate(row, () => state !== "working"), { onNone: () => row, onSome: (ended) => ({ ...ended, ended: NOW - 60_000 }) })
}
/** A worker of `unit` that the session `parent` started. */
const child = (id: string, unit: string, state: Row["state"], parent: string, at: number): Row => ({ ...top(id, unit, state, at), parent })

/**
 * The family the owner pointed at: the parser worker (working) started the lexer worker (finished) and the grammar
 * worker, whose fuzz worker started a corpus worker of its own (three deep); the dates verifier runs alone; the money
 * worker finished while the money-tests worker it started runs.
 */
const FAMILY: ReadonlyArray<Row> = [
  top("p", "parser", "working", 1),
  top("d", "dates", "working", 2),
  top("m", "money", "done", 3),
  child("l", "lexer", "done", "p", 4),
  child("g", "grammar", "working", "p", 5),
  child("c", "money-tests", "working", "m", 6),
  child("f", "grammar-fuzz", "working", "g", 7),
  child("k", "corpus-generation-for-fuzz", "working", "f", 8),
]
const listOf = (rows: ReadonlyArray<Row>, all = false) => shownUnits(unitsOf(rows, [], NOW), all)
/** Where the first segment of `kinds` starts on a line, in cells. */
const startOf = (segments: ReadonlyArray<UnitSegment>, kinds: ReadonlyArray<UnitSegment["kind"]>) =>
  Option.getOrElse(
    Option.map(Arr.findFirstIndex(segments, (segment) => kinds.includes(segment.kind)), (at) => cells(textOf(segments.slice(0, at)))),
    () => -1,
  )
const TRACK: ReadonlyArray<UnitSegment["kind"]> = ["done", "now", "ahead"]
/** Wide rows on a row `width` cells wide, as live.tsx draws them; with `mark`, inside a subagent's view. */
const wide = (list: ReadonlyArray<Unit>, width: number, mark = false) => {
  const cols = unitColumns(list, width - Number(mark) * 2)
  return list.map((unit) => unitLine(unit, width, cols, Option.liftPredicate(false, () => mark)))
}
/**
 * A phone's rows on a row `width` cells wide: each lead, and the rest it moves (the marquee shows `width` less the
 * lead of it); with `mark`, inside a subagent's view, its mark column leading.
 */
const phone = (list: ReadonlyArray<Unit>, width: number, mark = false) => {
  const cols = narrowColumns(list, width, Number(mark) * 2)
  return list.map((unit) => unitParts(unit, cols, Option.liftPredicate(false, () => mark)))
}

describe("a nested family", () => {
  const list = listOf(FAMILY)

  test("every live descendant is listed directly under its parent, one level deeper, siblings in the list's order (newest first)", () => {
    expect(list.map((unit) => [unit.name, depthOf(unit)])).toEqual([
      ["money", 0],
      ["money-tests", 1],
      ["dates", 0],
      ["parser", 0],
      ["grammar", 1],
      ["grammar-fuzz", 2],
      ["corpus-generation-for-fuzz", 3],
    ])
    const siblings = listOf([top("p", "parser", "working", 0), child("a", "first", "working", "p", 1), child("b", "second", "working", "p", 2)])
    expect(siblings.map((unit) => unit.name)).toEqual(["parser", "second", "first"])
  })

  test("wide and mid: a level three cells in, the name's column shrinking first, every track at one x", () => {
    for (const width of [160, 100, 70]) {
      const lines = wide(list, width)
      expect(new Set(lines.map((line) => startOf(line, TRACK))).size).toBe(1)
      lines.forEach((line, at) => {
        expect(cells(textOf(line))).toBeLessThanOrEqual(width)
        expect(startOf(line, ["name"])).toBe(Math.min(depthOf(list[at]!) * 3, startOf(line, TRACK) - 2))
      })
    }
  })

  // Round 1 drew this at a row of 40 cells, where a 40-cell terminal's row has rowWidth(40): the view's mark column then left 15.
  test(`a phone (a 40-cell terminal): a level a cell, and a row at depth 3 keeps NARROW_ROOM_MIN (${NARROW_ROOM_MIN}) cells of its name, inside a subagent's view too`, () => {
    for (const mark of [false, true]) {
      const rows = phone(list, rowWidth(40), mark)
      const deepest = rows[list.findIndex((unit) => depthOf(unit) === 3)]!
      const name = deepest.lead.find((segment) => segment.kind === "name")?.text.trimEnd() ?? ""
      expect(cells(name)).toBeGreaterThanOrEqual(NARROW_ROOM_MIN)
      expect(rows.map((parts) => startOf(parts.lead, ["name"]) - Number(mark) * 2)).toEqual([0, 2, 0, 0, 2, 3, 4])
      // The track stays at one x, and the lead leaves the moving part room on the line.
      expect(new Set(rows.map((parts) => startOf(parts.lead, TRACK))).size).toBe(1)
      rows.forEach((parts) => expect(cells(textOf(parts.lead))).toBeLessThan(rowWidth(40)))
    }
  })

  test("past NARROW_DEPTH_CAP levels a phone's row says its depth, as wide as the cap's lead", () => {
    const deep = listOf([top("s0", "level-0", "working", 0), ...Array.from({ length: 6 }, (_, at) => child(`s${at + 1}`, `level-${at + 1}`, "working", `s${at}`, at + 1))])
    const leads = phone(deep, 40).map((parts) => parts.lead.filter((segment) => segment.kind === "branch").map((segment) => segment.text).join(""))
    expect(leads).toEqual(["", "└ ", " └ ", "  └ ", ` ${NARROW_DEPTH_CAP + 1}› `, " 5› ", " 6› "])
  })

  test("a finished parent stays, one dim line, while a descendant is listed; with its last descendant gone, it leaves", () => {
    const money = list.find((unit) => unit.name === "money")!
    expect(money.active).toBe(false)
    expect(toneOf(money)).toBe("faint")
    expect(wide([money], 160)[0]!.some((segment) => segment.text.includes("\n"))).toBe(false)
    const ended = [...FAMILY.filter((each) => each.id !== "c"), top("c", "money-tests", "done", 6)]
    expect(listOf(ended).map((unit) => unit.name)).toEqual(["dates", "parser", "grammar", "grammar-fuzz", "corpus-generation-for-fuzz"])
    // Asked for every unit (ctrl+o), the kept parent stays with the live ones, its child under it; the rest follow.
    expect(listOf(FAMILY, true).map((unit) => unit.name)).toEqual([
      "money", "money-tests", "dates", "parser", "grammar", "grammar-fuzz", "corpus-generation-for-fuzz", "lexer",
    ])
  })

  test("a list past CAP rows drops none: it scrolls, its count line naming the rows below, every parent before its children", () => {
    const long = listOf([...FAMILY, child("x", "extra", "working", "g", 9), child("y", "extra-two", "working", "k", 10)])
    const top = windowed(long, 0)
    expect(top.rows).toEqual(long.slice(0, CAP))
    expect(countLine(top, false)).toBe(`+${long.length - CAP} more · ↓ to see all`)
    long.forEach((unit, at) =>
      Option.map(unit.parent, (parent) => expect(long.findIndex((each) => each.name === parent)).toBeLessThan(at)),
    )
  })
})

describe("generated trees", () => {
  let seed = 11
  const next = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed % below
  }
  test("depth 0..8, terminals 24..200, in the root's view and a subagent's: no row wider than its width; a nested row keeps NESTED_NAME_MIN of its name from 40 cells; a child's name starts at or right of its parent's; one depth, one start", () => {
    for (let tree = 0; tree < 60; tree++) {
      const rows: Array<Row> = []
      const depths = new Map<string, number>()
      for (let at = 0; at < 2 + next(12); at++) {
        const parents = rows.filter((each) => Option.getOrElse(Option.fromUndefinedOr(depths.get(each.id)), () => 0) < 8)
        const parent = Option.filter(Arr.get(parents, next(Math.max(1, parents.length))), () => next(3) > 0)
        const id = `r${at}`
        const unit = `unit-${at}-${"x".repeat(next(20))}`
        depths.set(id, Option.match(parent, { onNone: () => 0, onSome: (above) => Option.getOrElse(Option.fromUndefinedOr(depths.get(above.id)), () => 0) + 1 }))
        rows.push(Option.match(parent, { onNone: () => top(id, unit, "working", at), onSome: (above) => child(id, unit, "working", above.id, at) }))
      }
      const list = listOf(rows)
      const terminal = 24 + next(177)
      const width = rowWidth(terminal)
      const mark = next(2) === 1
      const byName = new Map(list.map((unit) => [unit.name, unit] as const))
      const check = (leads: ReadonlyArray<ReadonlyArray<UnitSegment>>, lines: ReadonlyArray<number>, cap: number) => {
        lines.forEach((line) => expect(line).toBeLessThanOrEqual(width))
        const start = (unit: Unit) => startOf(leads[list.indexOf(unit)]!, ["name"])
        for (const unit of list) {
          Option.map(
            Option.flatMap(unit.parent, (name) => Option.fromUndefinedOr(byName.get(name))),
            (parent) => depthOf(unit) <= cap && expect(start(unit)).toBeGreaterThanOrEqual(start(parent)),
          )
          for (const other of list) if (depthOf(other) === depthOf(unit)) expect(start(other)).toBe(start(unit))
        }
      }
      const lines = wide(list, width, mark)
      check(lines, lines.map((line) => cells(textOf(line))), Number.POSITIVE_INFINITY)
      const parts = phone(list, width, mark)
      check(parts.map((each) => each.lead), parts.map((each) => cells(textOf(each.lead))), NARROW_DEPTH_CAP)
      // From a 40-cell terminal on, a nested row's name keeps NESTED_NAME_MIN cells (its own when fewer), in either view.
      parts.forEach((each, at) => {
        const unit = list[at]!
        const name = Option.getOrElse(Option.map(Option.fromUndefinedOr(each.lead.find((segment) => segment.kind === "name")), (segment) => segment.text.trimEnd()), () => "")
        if (terminal >= 40 && depthOf(unit) > 0) expect(cells(name)).toBeGreaterThanOrEqual(Math.min(NESTED_NAME_MIN, cells(unit.name)))
      })
    }
  })
})

describe("a family with no nesting", () => {
  const FLAT = [top("a", "dock-plan", "working", 1), top("b", "dock-routes-and-the-long-name", "working", 2), top("c", "batch", "working", 3)]
  test("renders as before nesting, wide, mid and on a phone", () => {
    const list = listOf(FLAT)
    expect(wide(list, 160).map(textOf)).toEqual(GOLDEN.wide)
    expect(wide(list, 100).map(textOf)).toEqual(GOLDEN.mid)
    expect(phone(list, 40).map((parts) => `${textOf(parts.lead)}|${textOf(parts.rest)}`)).toEqual(GOLDEN.phone)
    expect(phone(list, 40, true).map((parts) => `${textOf(parts.lead)}|${textOf(parts.rest)}`)).toEqual(GOLDEN.marked)
  })
})

/** The flat family's rows as the dock drew them before nesting (mods main at the Luau retirement). */
const GOLDEN = {
  "wide": [
    "batch                     ●──◆──○  implement  2m 59s  c says",
    "dock-routes-and-the-lon…  ●──◆──○  implement  2m 59s  b says",
    "dock-plan                 ●──◆──○  implement  2m 59s  a says"
  ],
  "mid": [
    "batch                     ●──◆──○  implement  2m 59s  c says",
    "dock-routes-and-the-lon…  ●──◆──○  implement  2m 59s  b says",
    "dock-plan                 ●──◆──○  implement  2m 59s  a says"
  ],
  "phone": [
    "batch          ●──◆──○  |2m 59s  c says",
    "dock-routes-…  ●──◆──○  |2m 59s  b says",
    "dock-plan      ●──◆──○  |2m 59s  a says"
  ],
  "marked": [
    "  batch        ●──◆──○  |2m 59s  c says",
    "  dock-route…  ●──◆──○  |2m 59s  b says",
    "  dock-plan    ●──◆──○  |2m 59s  a says"
  ]
} satisfies Record<string, ReadonlyArray<string>>
