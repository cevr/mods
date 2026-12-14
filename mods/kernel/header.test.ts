// A kernel cell's derived header: what it ran, when the model gave no description.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { HEADER_CHARS, headerOf } from "./header.ts"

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
