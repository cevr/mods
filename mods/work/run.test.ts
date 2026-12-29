// The rules of a merge queue's run (run.ts): which units a red line blames, who leaves the batch, and what a check that
// did not answer counts as.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { answered, blamed, type Changed, falloutOf, lawsOf, type LineRun, type RunLine } from "./run.ts"

const A: Changed = { unit: "a", path: "/w/a", files: ["/w/a/mods/a.ts", "/w/a/shared.ts"] }
const B: Changed = { unit: "b", path: "/w/b", files: ["/w/b/mods/b.ts", "/w/b/shared.ts"] }
const line = (name: string, exit: number, more: Partial<RunLine> = {}): RunLine => ({ name, exit, seconds: 1, units: [], paths: [], log: "", ...more })

describe("the units a red line blames", () => {
  const cases: ReadonlyArray<readonly [string, Partial<RunLine>, ReadonlyArray<string>]> = [
    ["paths only that unit changed", { paths: ["mods/a.ts"] }, ["a"]],
    ["paths of two units", { paths: ["mods/a.ts", "mods/b.ts"] }, []],
    ["a path two units changed", { paths: ["shared.ts"] }, []],
    ["a path nobody changed beside one's own", { paths: ["mods/a.ts", "other.ts"] }, []],
    ["no path, a law of two units", { units: ["a", "b"] }, ["a", "b"]],
    ["no path, a law of a unit not in the run", { units: ["gone"] }, []],
    ["no path and no unit", {}, []],
  ]
  for (const [name, more, expected] of cases) test(name, () => expect(blamed([A, B], line("types", 1, more))).toEqual(expected))
  test("paths all one unit's, relative or in its own lane", () => expect(blamed([A, B], line("types", 1, { paths: ["mods/a.ts", "/w/a/shared.ts"] }))).toEqual(["a"]))
})

test("only the blamed leave while some line blames a unit; with none blamed the whole batch goes back with every red line", () => {
  const shared = line("tests", 2)
  expect(falloutOf([A, B], [line("lint", 0), shared, line("types", 1, { paths: ["mods/a.ts"], log: "/l" })])).toEqual([{ unit: "a", line: "types", detail: "exit 1: mods/a.ts", log: "/l" }])
  expect(falloutOf([A, B], [shared, line("size", 1)]).map((each) => [each.unit, each.line])).toEqual([["a", "tests"], ["b", "tests"], ["a", "size"], ["b", "size"]])
  expect(falloutOf([A, B], [line("lint", 0)])).toEqual([])
})

describe("a check's answer", () => {
  const laws = lawsOf([
    { unit: "a", path: "/w/a", head: "1", law: "law one" },
    { unit: "b", path: "/w/b", head: "2", law: "law one" },
    { unit: "c", path: "/w/c", head: "3", law: "law two" },
  ])
  const run = (kind: LineRun["kind"]): LineRun => ({ kind, command: "check", base: "0", laws })
  const ran = (code: number) => ({ code, seconds: 9, log: "/check.log" })
  const whole = [line("types", 0), line("law one", 0, { units: ["a", "b"] }), line("law two", 0, { units: ["c"] })]

  test("the same law of two units is one line of both", () => expect(laws).toEqual([{ command: "law one", units: ["a", "b"] }, { command: "law two", units: ["c"] }]))

  test("a merge check with no answer, a law left out, or an exit no line explains did not finish: red, never green", () => {
    const verdict = (code: number, found: Option.Option<ReadonlyArray<RunLine>>) => answered(run("merge"), ran(code), found).lines.filter((each) => each.exit !== 0).map((each) => [each.name, each.exit])
    expect(verdict(0, Option.none())).toEqual([["merge-check", 1]])
    expect(verdict(0, Option.some(whole.slice(0, 2)))).toEqual([["merge-check", 1]])
    expect(verdict(7, Option.some(whole))).toEqual([["merge-check", 7]])
    expect(verdict(1, Option.some([line("types", 1), ...whole.slice(1)]))).toEqual([["types", 1]])
    expect(answered(run("merge"), ran(0), Option.some(whole))).toEqual({ lines: whole, owed: [] })
  })

  test("a gate with no answer is one line by its exit, and owes each law it did not run", () => {
    expect(answered(run("gate"), ran(0), Option.none())).toEqual({ lines: [line("gate", 0, { seconds: 9, log: "/check.log" })], owed: laws })
    expect(answered(run("gate"), ran(0), Option.some(whole)).owed).toEqual([])
  })
})
