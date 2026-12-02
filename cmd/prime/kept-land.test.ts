// The transcript's law for a land or verify a cut cell kept running: the root's cell was cut at its waiting bound and
// the call ran on as a handle (mods/kernel/operations.ts); its end comes in the handle's letter (mods/wake/handle.ts
// `letterOf`), which the transcript reads as that call's completion, at the letter's time, with its answer's metadata
// (mods/subagents/opencode/view.ts). (The dock's stages come from the root's dock record, decider/dock-record.ts.)
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import type { Call, Message, Part } from "../../mods/subagents/family.ts"
import { message } from "../../mods/subagents/opencode/view.ts"

/** The completed orchestrate calls among the read messages, kernel cells' inner calls too: each one's end and metadata. */
const partsOf = (each: Message): ReadonlyArray<Part> => {
  if (each.type !== "assistant") return []
  return each.parts
}
const callOf = (part: Part): ReadonlyArray<Call> => {
  if (part.type !== "call") return []
  return [part]
}
const callsIn = (call: Call): ReadonlyArray<Call> => [call, ...(call.calls ?? []).flatMap((inner) => callsIn({ ...inner, completed: inner.completed ?? call.completed }))]
const ended = (read: ReadonlyArray<Message>) =>
  read
    .flatMap(partsOf)
    .flatMap(callOf)
    .flatMap(callsIn)
    .values()
    .filter((call) => call.tool === "orchestrate" && call.status === "completed")
    .map((call) => ({ at: call.completed, metadata: call.metadata }))
    .toArray()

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

  test("a kept land completes when its letter comes, at the letter's time; while it runs, it has not", () => {
    expect(ended(read([cutCell("land")]))).toEqual([])
    expect(ended(read([cutCell("land"), letter("succeeded", LANDED)]))).toEqual([{ at: 90, metadata: { action: "land", landed: [{ path: LANE }] } }])
  })

  test("a kept land that failed completes nothing, and its failure is the call's", () => {
    const failed = read([cutCell("land"), letter("failed", { tool: "orchestrate", status: "error", input: { action: "land" }, error: "cannot land u", handle: "h_1" })])
    expect(ended(failed)).toEqual([])
    const errors = failed.flatMap((each) => Option.toArray(Option.liftPredicate(each, (step) => step.type === "assistant"))).flatMap((step) => ("parts" in step && step.parts) || [])
    expect(errors.flatMap((part) => Option.toArray(Option.liftPredicate(part, (call) => call.type === "call" && call.status === "error"))).map((part) => "error" in part && part.error)).toEqual(["cannot land u"])
  })

  test("a kept verify's answer names its batch's units when its letter comes", () => {
    const verified: Ended = { tool: "orchestrate", status: "completed", input: { action: "verify" }, metadata: { action: "verify", batch: "batch-u-1234567", units: ["u"] }, handle: "h_1" }
    expect(ended(read([cutCell("verify")]))).toEqual([])
    expect(ended(read([cutCell("verify"), letter("succeeded", verified)])).map((each) => each.metadata)).toEqual([{ action: "verify", batch: "batch-u-1234567", units: ["u"] }])
  })
})
