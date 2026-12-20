// The cell an agy worker calls (cells.ts) for a worker placed in a box: the tools its cell reaches here are held to
// the box's law, as the host's execute.before holds a boxed child's own calls (it calls them directly, past the host's
// hooks): a tool neither routed into the box (by cmd/box's own execute), nor run there by its own seam, nor
// home-server-only is refused by name, and nothing runs at home. An unplaced worker's cell reaches its tools as before.
import { describe, expect } from "bun:test"
import { Tool } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { ROUTED_MARK } from "../../box/route.ts"
import { Cells } from "../service.ts"
import { type Listed, layerOver } from "./cells.ts"

/** Wednesday 2 December 2026, noon in Knowlton: no Sabbath. */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")

const decodeCode = Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.String }))

/** A host whose kernel runs each line "CALL <tool>" of a cell through its runtime; `ran` records what ran at home. */
const toolsOf = (ran: Ref.Ref<ReadonlyArray<string>>): ReadonlyArray<Listed> => {
  const record = (what: string) => Effect.as(Ref.update(ran, (all) => [...all, what]), { output: what, content: what })
  const listed = (id: string, execute: Listed["execute"]): Listed => ({ id, name: id, description: id, input: Schema.Unknown, execute })
  const atHome = (id: string): Listed => listed(id, () => record(id))
  const routed: Listed["execute"] = Object.assign(() => record("read in the box"), { [ROUTED_MARK]: true })
  const kernel: Listed["execute"] = (input, context) =>
    Effect.gen(function* () {
      const { code } = yield* Effect.orDie(decodeCode(input))
      const said: Array<string> = []
      for (const name of code.split("\n").map((line) => line.replace("CALL ", "").trim()).filter((line) => line !== ""))
        said.push(name + ": " + (yield* context.tool.call(name, {}).pipe(Effect.as("ran"), Effect.catch((error: Tool.Error) => Effect.succeed(error.message)))))
      return { output: said.join("\n"), content: said.join("\n") }
    })
  return [listed("kernel", kernel), listed("read", routed), ...["write", "webfetch", "subagent", "some_mcp_tool"].map(atHome)]
}

const CODE = ["CALL read", "CALL write", "CALL webfetch", "CALL subagent", "CALL some_mcp_tool"].join("\n")

const cellOf = (placed: boolean) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(WEDNESDAY_NOON)
    const ran = yield* Ref.make<ReadonlyArray<string>>([])
    const cells = Context.get(yield* Layer.build(layerOver({ tools: Effect.succeed(toolsOf(ran)), placed: () => Effect.succeed(placed) })), Cells)
    const answer = yield* cells.run("ses_worker", CODE)
    return { text: answer.text, ran: yield* Ref.get(ran) }
  })

const withClock = <A, E>(body: Effect.Effect<A, E, import("effect").Scope.Scope>) => Effect.scoped(body).pipe(Effect.provide(TestClock.layer()))

describe("an agy worker's cell", () => {
  effectTest(
    "in a box: a routed tool runs in the box, a home-server tool at home, every other refused by name; nothing else runs at home",
    withClock(
      Effect.gen(function* () {
        const { text, ran } = yield* cellOf(true)
        expect(text.split("\n")).toEqual([
          "read: ran",
          "write: box: write is not routed into the box here; it never runs on the home host",
          "webfetch: box: webfetch runs on the home host; this subagent's tools run in its box (shell, read, write, edit, glob, grep, job, and the kernel)",
          "subagent: ran",
          "some_mcp_tool: box: some_mcp_tool runs on the home host; this subagent's tools run in its box (shell, read, write, edit, glob, grep, job, and the kernel)",
        ])
        expect(ran).toEqual(["read in the box", "subagent"])
      }),
    ),
    hangGuard("unit-law"),
  )

  effectTest(
    "without box nothing changes: every tool it names runs",
    withClock(
      Effect.gen(function* () {
        const { text, ran } = yield* cellOf(false)
        expect(text.split("\n")).toEqual(["read: ran", "write: ran", "webfetch: ran", "subagent: ran", "some_mcp_tool: ran"])
        expect(ran).toEqual(["read in the box", "write", "webfetch", "subagent", "some_mcp_tool"])
      }),
    ),
    hangGuard("unit-law"),
  )
})