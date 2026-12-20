// The cell an agy worker calls (cells.ts) for a worker placed in a box: the tools its cell reaches here are held to
// the box's law, as the host's execute.before holds a boxed child's own calls (it calls them directly, past the host's
// hooks): a tool neither routed into the box (by cmd/box's own execute), nor run there by its own seam, nor
// home-server-only is refused by name, and nothing runs at home. An unplaced worker's cell reaches its tools as before.
import { describe, expect, test } from "bun:test"
import type { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { ROUTED_MARK } from "../../box/route.ts"
import { PLACED_KEY } from "../../kernel/worker/place.ts"
import { Cells } from "../service.ts"
import { layer } from "./cells.ts"

/** Wednesday 2 December 2026, noon in Knowlton: no Sabbath. */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")

/** A host whose kernel runs each line "CALL <tool>" of a cell through its runtime, and records what ran at home. */
const hostWith = (placed: boolean, ran: Array<string>) => {
  const atHome = (id: string): Tool.Info["execute"] => () => Effect.sync(() => (ran.push(id), { output: "home " + id, content: "home " + id }))
  const routed = Object.assign((() => Effect.sync(() => (ran.push("read in the box"), { output: "box", content: "box" }))) as Tool.Info["execute"], { [ROUTED_MARK]: true })
  const kernel: Tool.Info["execute"] = (input, context) =>
    Effect.gen(function* () {
      const code = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }))(input).code
      const said: Array<string> = []
      for (const name of code.split("\n").map((line) => line.replace("CALL ", "").trim()).filter((line) => line !== ""))
        said.push(name + ": " + (yield* context.tool.call(name, {}).pipe(Effect.map(() => "ran"), Effect.catch((error) => Effect.succeed(error.message)))))
      return { output: said.join("\n"), content: said.join("\n") }
    })
  const tools = [
    { id: "kernel", description: "", input: undefined, execute: kernel },
    { id: "read", description: "", input: undefined, execute: routed },
    { id: "write", description: "", input: undefined, execute: atHome("write") },
    { id: "webfetch", description: "", input: undefined, execute: atHome("webfetch") },
    { id: "subagent", description: "", input: undefined, execute: atHome("subagent") },
    { id: "some_mcp_tool", description: "", input: undefined, execute: atHome("some_mcp_tool") },
  ]
  const ctx = {
    tool: { list: () => Effect.succeed(tools) },
    session: { get: () => Effect.succeed({ metadata: placed ? { [PLACED_KEY]: { directory: "/nonexistent/loop-probe-x" } } : {} }) },
  }
  return ctx as unknown as Plugin.Context
}

const CODE = ["CALL read", "CALL write", "CALL webfetch", "CALL subagent", "CALL some_mcp_tool"].join("\n")

const cellOf = (placed: boolean) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(WEDNESDAY_NOON)
    const ran: Array<string> = []
    const cells = Context.get(yield* Layer.build(layer(hostWith(placed, ran))), Cells)
    const answer = yield* cells.run("ses_worker", CODE)
    return { text: answer.text, ran }
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise)

describe("an agy worker's cell", () => {
  test("in a box: a routed tool runs in the box, a home-server tool at home, every other refused by name; nothing else runs at home", async () => {
    const { text, ran } = await cellOf(true)
    expect(text.split("\n")).toEqual([
      "read: ran",
      "write: box: write is not routed into the box here; it never runs on the home host",
      "webfetch: box: webfetch runs on the home host; this subagent's tools run in its box (shell, read, write, edit, glob, grep, job, and the kernel)",
      "subagent: ran",
      "some_mcp_tool: box: some_mcp_tool runs on the home host; this subagent's tools run in its box (shell, read, write, edit, glob, grep, job, and the kernel)",
    ])
    expect(ran).toEqual(["read in the box", "subagent"])
  })

  test("without box nothing changes: every tool it names runs", async () => {
    const { text, ran } = await cellOf(false)
    expect(text.split("\n")).toEqual(["read: ran", "write: ran", "webfetch: ran", "subagent: ran", "some_mcp_tool: ran"])
    expect(ran).toEqual(["read in the box", "write", "webfetch", "subagent", "some_mcp_tool"])
  })
})
