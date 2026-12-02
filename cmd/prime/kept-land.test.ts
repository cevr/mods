// The dock's law for a land or verify a cut cell kept running: the root's cell was cut at its waiting bound and the
// call ran on as a handle (mods/kernel/operations.ts); its end comes in the handle's letter (mods/wake/handle.ts
// `letterOf`), which the transcript reads as that call's completion (mods/subagents/opencode/view.ts), so the unit
// lands (mods/prime/units.ts `landsOf`) or its batch is known (`batchesOf`) when the letter comes.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { message } from "../../mods/subagents/opencode/view.ts"
import { batchesOf, landsOf } from "@dotfiles/opencode-prime/units"

const LANE = "/w/.work/mods/u"

describe("a land or verify a cut cell kept running", () => {
  // The root's cell called orchestrate; its waiting bound cut it, and the call ran on as a handle (mods/kernel/operations.ts).
  const cutCell = (action: string) => ({
    type: "assistant",
    time: { created: 1, completed: 4 },
    content: [{ type: "tool", name: "kernel", time: { ran: 1, completed: 4 }, state: { status: "completed", input: { code: "…" }, metadata: { operations: [{ tool: "orchestrate", status: "running", input: { action }, output: "→ h_1", handle: "h_1" }] } } }],
  })
  // Its end: the handle's letter (mods/wake/handle.ts `letterOf`), carrying the call's record.
  /** A kept call's record, as the kernel's journal keeps it (mods/kernel/operations.ts `Operation`). */
  type Ended = {
    readonly tool: string
    readonly status: "completed" | "error"
    readonly input: { readonly action: string }
    readonly handle: string
    readonly output?: string
    readonly error?: string
    readonly metadata?: { readonly action: string; readonly landed?: ReadonlyArray<{ readonly path: string }>; readonly batch?: string; readonly units?: ReadonlyArray<string> }
  }
  const letter = (disposition: "succeeded" | "failed", record: Ended) => ({
    type: "synthetic",
    time: { created: 90 },
    text: "1 handle settled.",
    metadata: { source: "handles", handles: [{ id: "h_1", kind: "call", disposition, at: 90, record }], more: 0 },
  })
  const read = (items: ReadonlyArray<unknown>) => items.flatMap((item) => message(item) ?? [])
  const LANDED: Ended = { tool: "orchestrate", status: "completed", input: { action: "land" }, output: "Landed", metadata: { action: "land", landed: [{ path: LANE }] }, handle: "h_1" }

  test("lands when its letter comes, at the letter's time; while it runs, nothing has landed", () => {
    expect(landsOf(read([cutCell("land")]))).toEqual([])
    expect(landsOf(read([cutCell("land"), letter("succeeded", LANDED)]))).toEqual([{ path: LANE, at: 90 }])
  })

  test("a kept land that failed lands nothing, and its failure is the call's", () => {
    const failed = read([cutCell("land"), letter("failed", { tool: "orchestrate", status: "error", input: { action: "land" }, error: "cannot land u", handle: "h_1" })])
    expect(landsOf(failed)).toEqual([])
    const errors = failed.flatMap((each) => Option.toArray(Option.liftPredicate(each, (step) => step.type === "assistant"))).flatMap((step) => ("parts" in step && step.parts) || [])
    expect(errors.flatMap((part) => Option.toArray(Option.liftPredicate(part, (call) => call.type === "call" && call.status === "error"))).map((part) => "error" in part && part.error)).toEqual(["cannot land u"])
  })

  test("a kept verify names its batch's units when its letter comes", () => {
    const verified: Ended = { tool: "orchestrate", status: "completed", input: { action: "verify" }, metadata: { action: "verify", batch: "batch-u-1234567", units: ["u"] }, handle: "h_1" }
    expect(batchesOf(read([cutCell("verify")]))).toEqual([])
    expect(batchesOf(read([cutCell("verify"), letter("succeeded", verified)]))).toEqual([{ batch: "batch-u-1234567", units: ["u"] }])
  })
})
