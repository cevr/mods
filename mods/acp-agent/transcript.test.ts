import { describe, expect } from "bun:test"
import { Effect, Option, Ref } from "effect"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { Said } from "./acp.ts"
import { CELL_TOOL, FAILED_WORDS, make, type ToolCall, type ToolHandle } from "./transcript.ts"

type Seen = ReadonlyArray<readonly [string, ...ReadonlyArray<unknown>]>

/** A transcript over a host seam that records what it is told; with `seam` false, a host that takes text alone. */
const run = (steps: (written: Effect.Success<ReturnType<typeof make>>) => Effect.Effect<void>, seam = true): Effect.Effect<Seen> =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>([])
      const note = (...entry: readonly [string, ...ReadonlyArray<unknown>]) => Ref.update(seen, (all) => [...all, entry])
      const handle = (id: string): ToolHandle => ({
        update: (input) => note("update", id, input),
        complete: (input) => note("complete", id, input),
        fail: (message) => note("fail", id, message),
      })
      const withSeam = Option.liftPredicate(seam, Boolean)
      const written = yield* make({
        text: (delta) => note("text", delta),
        reasoning: Option.as(withSeam, (delta: string) => note("reasoning", delta)),
        tool: Option.as(withSeam, (call: ToolCall) => Effect.as(note("tool", call), handle(call.callID))),
        usage: (said) => note("usage", said.used),
      })
      yield* steps(written)
      return yield* Ref.get(seen)
    })

const cellCall = (id: string, code: string) => Said.Call({ id, title: Option.some("Run mcp_ergo_cell"), kind: Option.some("other"), input: { code }, status: Option.some("pending") })
const update = (id: string, status: string, output = Option.none<string>()) => Said.CallUpdate({ id, status: Option.some(status), title: Option.none(), output })

describe("agy's turn in its child's transcript", () => {
  effectTest("thinking, the cell's call (code in, the cell's answer and the kernel's record out), then the reply, in order", Effect.gen(function* () {
    const seen = yield* run((written) =>
      Effect.gen(function* () {
        yield* written.said(Said.Thought({ delta: "Run it." }))
        yield* written.said(Said.Usage({ used: Option.some(1800), size: Option.some(1_048_576), tokens: Option.none() }))
        yield* written.said(cellCall("c1", "1 + 1"))
        yield* written.said(update("c1", "in_progress"))
        yield* written.cell("1 + 1", { ok: true, text: "2", metadata: { operations: [] } })
        // agy's own completion comes after: the call has ended already.
        yield* written.said(update("c1", "completed", Option.some("2")))
        yield* written.said(Said.Text({ delta: "It is 2." }))
      }),
    )
    expect(seen).toEqual([
      ["reasoning", "Run it."],
      ["usage", Option.some(1800)],
      ["tool", { callID: "c1", tool: CELL_TOOL, input: { code: "1 + 1" }, title: "Run mcp_ergo_cell" }],
      ["update", "c1", {}],
      ["complete", "c1", { output: "2", metadata: { operations: [] } }],
      ["text", "It is 2."],
    ])
  }), hangGuard("in-memory"))

  effectTest("any other call is kept as a generic call and ends as agy says; a failed one keeps its words", Effect.gen(function* () {
    const seen = yield* run((written) =>
      Effect.gen(function* () {
        yield* written.said(Said.Call({ id: "r1", title: Option.some("Read a.ts"), kind: Option.some("read"), input: { path: "a.ts" }, status: Option.none() }))
        yield* written.said(Said.Call({ id: "r2", title: Option.none(), kind: Option.none(), input: {}, status: Option.none() }))
        yield* written.said(update("r1", "completed", Option.some("text of a")))
        yield* written.said(update("r2", "failed"))
      }),
    )
    expect(seen).toEqual([
      ["tool", { callID: "r1", tool: "agy_read", input: { path: "a.ts" }, title: "Read a.ts" }],
      ["tool", { callID: "r2", tool: "agy_tool", input: {} }],
      ["complete", "r1", { output: "text of a" }],
      ["fail", "r2", FAILED_WORDS],
    ])
  }), hangGuard("in-memory"))

  effectTest("a cell that did not run fails its call; agy's report of a call it repeats is the same call", Effect.gen(function* () {
    const seen = yield* run((written) =>
      Effect.gen(function* () {
        yield* written.said(cellCall("c1", "boom()"))
        yield* written.said(cellCall("c1", "boom()"))
        yield* written.cell("boom()", { ok: false, text: "ReferenceError: boom is not defined" })
      }),
    )
    expect(seen).toEqual([
      ["tool", { callID: "c1", tool: CELL_TOOL, input: { code: "boom()" }, title: "Run mcp_ergo_cell" }],
      ["update", "c1", { title: "Run mcp_ergo_cell" }],
      ["fail", "c1", "ReferenceError: boom is not defined"],
    ])
  }), hangGuard("in-memory"))

  effectTest("agy started again mid-turn: its open calls end errored, and the new agy's calls are new parts even on a reused id", Effect.gen(function* () {
    const seen = yield* run((written) =>
      Effect.gen(function* () {
        yield* written.said(cellCall("c1", "a"))
        yield* written.restarted("agy exited")
        yield* written.said(update("c1", "completed", Option.some("late")))
        yield* written.said(cellCall("c1", "a"))
        yield* written.cell("a", { ok: true, text: "done" })
      }),
    )
    expect(seen).toEqual([
      ["tool", { callID: "c1", tool: CELL_TOOL, input: { code: "a" }, title: "Run mcp_ergo_cell" }],
      ["fail", "c1", "agy exited"],
      ["tool", { callID: "c1#1", tool: CELL_TOOL, input: { code: "a" }, title: "Run mcp_ergo_cell" }],
      ["complete", "c1#1", { output: "done" }],
    ])
  }), hangGuard("in-memory"))

  effectTest("a host without the seam is told the text alone", Effect.gen(function* () {
    const seen = yield* run(
      (written) =>
        Effect.gen(function* () {
          yield* written.said(Said.Thought({ delta: "hm" }))
          yield* written.said(cellCall("c1", "a"))
          yield* written.cell("a", { ok: true, text: "done" })
          yield* written.said(Said.Text({ delta: "ok" }))
        }),
      false,
    )
    expect(seen).toEqual([["text", "ok"]])
  }), hangGuard("in-memory"))
})
