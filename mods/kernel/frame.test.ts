// The continuation frames on the worker protocol: what each new frame and field reads as, and that a frame without
// them (an older worker's) reads as before.
import { describe, expect, test } from "bun:test"
import { Exit, Option, Schema } from "effect"
import { type Json, Request, Response } from "./frame.ts"

/** What a worker frame reads as: itself, or none when it is not one. */
const response = (frame: Json) => Exit.getSuccess(Schema.decodeUnknownExit(Response)(frame))
const request = (frame: Json) => Exit.getSuccess(Schema.decodeUnknownExit(Request)(frame))
const EVALUATED: Response = { type: "evaluated", id: "c1", ok: true, display: "", truncated: false, bindings: [], attached: [] }
const CALL: Response = { type: "call", call: "k1", name: "slow", input: {}, explicit: false }

describe("the continuation frames", () => {
  test("an older worker's answer and call, without `continues` or `cell`, read as before", () => {
    expect(response(EVALUATED)).toEqual(Option.some(EVALUATED))
    expect(response(CALL)).toEqual(Option.some(CALL))
  })

  test("a cell that runs on answers with `continues`, and its calls name their cell", () => {
    const continues: Response = { ...EVALUATED, type: "evaluated", continues: true }
    const named: Response = { type: "call", call: "k1", name: "slow", input: {}, explicit: false, cell: "c1" }
    expect(response(continues)).toEqual(Option.some(continues))
    expect(response(named)).toEqual(Option.some(named))
  })

  test("a continuation's end, its rest on timers, and the host's stop are frames of their own", () => {
    const ends: ReadonlyArray<Response> = [
      { type: "continued", id: "c1", outcome: "succeeded", output: "rang" },
      { type: "continued", id: "c1", outcome: "failed", output: "" },
      { type: "continued", id: "c1", outcome: "cut", output: "" },
    ]
    for (const frame of ends) expect(response(frame)).toEqual(Option.some(frame))
    expect(Option.isNone(response({ type: "continued", id: "c1", outcome: "lost", output: "" }))).toBe(true)
    const resting: Response = { type: "resting", id: "c1", resting: true }
    expect(response(resting)).toEqual(Option.some(resting))
    const stop: Request = { type: "stop", id: "c1" }
    expect(request(stop)).toEqual(Option.some(stop))
  })
})
