// The status of running calls: when it is due, and what it says.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { statusDue, statusLines } from "./status.ts"

describe("the status of running calls", () => {
  test("is due 30 s before a five-minute cache lapses, and 5 minutes before an hour's", () => {
    expect([statusDue({ at: 1_000, ttlMs: 300_000 }), statusDue({ at: 1_000, ttlMs: 3_600_000 })]).toEqual([271_000, 3_301_000])
  })

  test("law 3: says plainly that nothing is asked of the model but to keep waiting, then names each call", () => {
    expect(statusLines([{ name: "shell", handle: "h_1", ranMs: 270_400, last: Option.some("compiling 12/40") }])).toEqual([
      "[status: these calls still run. Nothing is asked of you but to go on waiting: answer in a word and end your turn; each call's end wakes this session.]",
      "- shell → h_1 · running 4m 30s · last: compiling 12/40",
    ])
  })
})
