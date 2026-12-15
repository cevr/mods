// A kernel cell's derived header: what it ran, when the model gave no description.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { type Called, HEADER_CHARS, headerOf, spelledIn, titledMetadata, titleOf } from "./header.ts"

// A cell the model gave no description is named by what it ran: 57.5% of one day's tool-calling cells came with none
// (the model left it out; it was never dropped on the way), and the hour's longest cells read "(no description)".
describe("headerOf", () => {
  test("names each tool a cell called once, in order, by its subject: a description, a command, a path, a query", () => {
    expect(headerOf([
      { tool: "shell", input: { command: "git status --short\ngit log -3" } },
      { tool: "read", input: { path: "/repo/mods/a.ts" } },
      { tool: "shell", input: { command: "bun test" } },
      { tool: "subagent", input: { description: "Implement the pool unit", prompt: "long brief" } },
    ])).toEqual(Option.some("shell git status --short · read /repo/mods/a.ts · subagent Implement the pool unit"))
    expect(headerOf([{ tool: "websearch", input: { query: "effect deferred" } }, { tool: "queue", input: {} }])).toEqual(Option.some("websearch effect deferred · queue"))
  })

  test("past three tools says how many more; a long header is cut at HEADER_CHARS; a cell that called nothing has none", () => {
    const many = ["a", "b", "c", "d", "e"].map((tool) => ({ tool, input: {} }))
    expect(headerOf(many)).toEqual(Option.some("a · b · c · +2 more"))
    const long = Option.getOrElse(headerOf([{ tool: "shell", input: { command: "x".repeat(500) } }]), () => "")
    expect(long.length).toBe(HEADER_CHARS)
    expect(long.endsWith("…")).toBe(true)
    expect(headerOf([])).toEqual(Option.none())
  })
})

/** mulberry32: a seeded generator, so a seed walks the same cells. */
const random = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

// 38.3% of one day's tool-calling cells were untitled in the transcript: the header named only the timing. A cell's
// title is its description, else what it ran, else what its code spells out, so no cell that calls a tool is untitled.
describe("titleOf", () => {
  const TOOLS = ["shell", "read", "commitments", "subagent", "docs", "webfetch"]
  const CALLS = [(tool: string) => `await tools.${tool}({ x: 1 })`, (tool: string) => `tools["${tool}"]({})`, (tool: string) => `const h = tools.${tool}(input).handle`, (tool: string) => `await tools.${tool}.search("q")`]
  const NOISE = ["const a = 1", "console.log(a)", "// tools are listed below", "const t = { tools: 1 }", "if (x) { y() }"]
  const DESCRIPTIONS: ReadonlyArray<Option.Option<string>> = [Option.none(), Option.some(""), Option.some("   "), Option.some("\n")]

  test("no cell that calls a tool is untitled: with no description, recorded calls or none, its title names a tool it called", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const pick = random(seed)
      const pickOf = <A>(items: ReadonlyArray<A>): A => Option.getOrThrow(Arr.get(items, pick(items.length)))
      const called = Array.from({ length: 1 + pick(3) }, () => pickOf(TOOLS))
      const lines = [...Array.from({ length: pick(4) }, () => pickOf(NOISE)), ...called.map((tool) => pickOf(CALLS)(tool)), ...Array.from({ length: pick(3) }, () => pickOf(NOISE))]
      const recorded: ReadonlyArray<Called> = Arr.take(called.map((tool) => ({ tool, input: {} })), pick(called.length + 1))
      const title = titleOf(pickOf(DESCRIPTIONS), recorded, lines.join("\n"))
      expect({ seed, untitled: Option.isNone(title) }).toEqual({ seed, untitled: false })
      expect({ seed, names: called.some((tool) => Option.getOrElse(title, () => "").includes(tool)) }).toEqual({ seed, names: true })
    }
  })

  test("a description is the title, on one line; a cell that calls nothing and says nothing has none", () => {
    expect(titleOf(Option.some("Merge the\n  worker "), [{ tool: "shell", input: { command: "git merge" } }], "tools.shell(x)")).toEqual(Option.some("Merge the worker"))
    expect(titleOf(Option.none(), [{ tool: "shell", input: { command: "git status" } }], "")).toEqual(Option.some("shell git status"))
    expect(titleOf(Option.none(), [], "const a = 1 + 1")).toEqual(Option.none())
    expect(spelledIn("xtools.no(1); tools.read(a); tools['shell'](b); tools.docs.search('q')").map((call) => call.tool)).toEqual(["read", "shell", "docs"])
  })
})

describe("titledMetadata", () => {
  test("a cell with no description, or a blank one, carries its title in the call's metadata; a described one does not", () => {
    const operations: ReadonlyArray<Called> = [{ tool: "shell", input: { command: "git status" } }]
    expect(titledMetadata({ operations }, Option.none(), "")).toEqual({ operations, title: "shell git status" })
    expect(titledMetadata({}, Option.some("  "), "await tools.read({ path })")).toEqual({ title: "read" })
    expect(titledMetadata({ operations }, Option.some("Check the tree"), "")).toEqual({ operations })
    expect(titledMetadata({}, Option.none(), "const a = 1")).toEqual({})
  })
})
