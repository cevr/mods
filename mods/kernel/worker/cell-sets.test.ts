// @reads mods/kernel/*
// What a cell's lines set, from their text: the names a lost cell's letter says were not saved.
import { describe, expect, test } from "bun:test"
import { Option, Predicate } from "effect"
import type { Json } from "../frame.ts"
import { makeCellSets, type Global } from "./cell-sets.ts"

/** Globals as a worker has them: `fixed` for a value nothing can change inside. */
const realm = (held: Readonly<Record<string, Json>>) => {
  const values = new Map<string, unknown>(Object.entries(held))
  const globals = () => new Map(values.entries().map(([name, stamp]): readonly [string, Global] => [name, { stamp, fixed: !Predicate.isObject(stamp) && !Array.isArray(stamp) }]))
  return { values, sets: makeCellSets(globals) }
}
const HELD = { rows: [], box: {}, n: 1, text: "a" }

describe("the names a line that runs on sets", () => {
  const TABLE: ReadonlyArray<readonly [line: string, names: ReadonlyArray<string>]> = [
    ["const late = 3", ["late"]],
    ["n = 2, n++", ["n"]],
    ["const { a, b: [c], ...d } = box", ["a", "c", "d"]],
    ["rows.push(n)", ["rows"]],
    ["box.a.b = 1", ["box"]],
    ["delete box.a", ["box"]],
    ["Object.assign(box, { n })", ["box"]],
    ["globalThis.fresh = 1", ["fresh"]],
    ["for (const row of rows) row.x = 1", ["rows"]],
    ["rows.forEach((row) => { row.x = 1 })", ["rows"]],
    ["await tools.map(rows, async (row) => { box[row] = row })", ["box"]],
    ["add(1)", ["n", "rows"]],
    ["await Promise.all(rows.map(add))", ["n", "rows"]],
    ["if (n) { const inner = 1; n = inner }", ["n"]],
    ["console.log(rows, text.trim(), rows.length)", []],
    ["await tools.shell({ command: text, env: box })", []],
    ["{ let rows = 1; rows = 2 }", []],
  ]
  for (const [line, names] of TABLE)
    test(line, () => {
      const { sets } = realm({ ...HELD, add: "function" })
      sets.learn("function add(row) { rows.push(row); n += 1 }")
      sets.restored()
      sets.begin("c", `await 0\n${line}\nawait 1`)
      expect(sets.at("c", 1)).toEqual([])
      expect(sets.at("c", 3)).toEqual(names)
    })
})

describe("what a save has", () => {
  test("a save that landed takes the names of the lines before it; the line it stands in is still named", () => {
    const { sets } = realm(HELD)
    sets.restored()
    sets.begin("c", "const a = 1\nconst b = await 0\nn = 5")
    sets.at("c", 2)
    sets.taking()
    // A line that starts before the save lands has both.
    expect(sets.at("c", 2)).toEqual(["a", "b"])
    expect(sets.landed([], false)).toEqual({ c: ["b"] })
    expect(sets.at("c", 3)).toEqual(["b", "n"])
  })
  test("a save that left a name out, or did not land, leaves it named; a last save has the standing line too", () => {
    const { sets } = realm(HELD)
    sets.restored()
    sets.begin("c", "const a = 1\nconst b = await 0")
    sets.at("c", 2)
    sets.taking()
    expect(sets.landed(["a"], true)).toEqual({ c: ["a"] })
    sets.taking()
    expect(sets.at("c", 2)).toEqual(["a", "b"])
  })
  test("work a line did not await counts until the cell ends", () => {
    const { sets } = realm(HELD)
    sets.restored()
    sets.begin("c", "work().then(() => { n = 9 })\nawait 0")
    sets.at("c", 2)
    sets.taking()
    expect(sets.landed([], false)).toEqual({ c: ["n"] })
  })
  test("a global no text names is found as a call goes out, once", () => {
    const { sets, values } = realm(HELD)
    sets.restored()
    sets.begin("c", "await 0")
    sets.at("c", 1)
    values.set("made", 1)
    expect(sets.called("c")).toMatchObject({ value: ["made"] })
    expect(Option.isNone(sets.called("c"))).toBe(true)
  })
  test("a name a newer cell declares is that cell's", () => {
    const { sets } = realm(HELD)
    sets.restored()
    sets.begin("old", "await 0\nconst r = 1")
    sets.begin("new", "const r = 2")
    expect(sets.at("old", 2)).toEqual([])
  })
})
