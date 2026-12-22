// Which turns stay word for word beside a derived checkpoint: never one that says the note, the status or the queue
// again; the newest within the bound; and always what a summary written ahead of time did not cover.
import { expect, test } from "bun:test"
import { Option } from "effect"
import { KEEP_TOKENS, KEEPS_NONE, keptFrom, restates, type Turn } from "./kept-range.ts"

const turn = (id: string, words = id, type = "assistant"): Turn => ({ id, type, words })
const again = restates(["the note's own line"], ['Land "alpha"'])
const NOTE = turn("note", "status\nthe note's own line", "synthetic")
const none: ReadonlySet<string> = new Set()

test("with nothing said again, the host picks", () => {
  expect(keptFrom([turn("a"), turn("b")], none, again)).toEqual(Option.none())
  expect(keptFrom([], none, again)).toEqual(Option.none())
})

test("the range starts after the last turn that says the note, a listing or a queue item again; none is left, none is kept", () => {
  expect(keptFrom([NOTE, turn("a"), turn("b")], none, again)).toEqual(Option.some("a"))
  expect(keptFrom([NOTE, turn("a"), turn("set", 'queue {"text":"Land \\"alpha\\""}'), turn("b")], none, again)).toEqual(Option.some("b"))
  expect(keptFrom([turn("a"), turn("status", "orchestrate: run p1:\n- alpha: verify"), turn("b")], none, again)).toEqual(Option.some("b"))
  expect(keptFrom([turn("a"), turn("cell", 'kernel "orchestrate: run p1:\\n- alpha: verify"'), turn("b")], none, again)).toEqual(Option.some("b"))
  expect(keptFrom([turn("a"), NOTE], none, again)).toEqual(Option.some(KEEPS_NONE))
})

test("past the bound the oldest turns go, and the newest always stays", () => {
  const long = "x".repeat(KEEP_TOKENS * 2)
  expect(keptFrom([NOTE, turn("a", long), turn("b", long), turn("c", long)], none, again)).toEqual(Option.some("b"))
  expect(keptFrom([NOTE, turn("a"), turn("b", long + long + long)], none, again)).toEqual(Option.some("b"))
})

test("the answer a summary written ahead does not cover stays, with what follows it", () => {
  const turns = [NOTE, turn("a"), turn("anchor", 'set Land "alpha"'), turn("tail", "word", "user")]
  expect(keptFrom(turns, new Set(["note", "a"]), again)).toEqual(Option.some("anchor"))
  expect(keptFrom(turns, new Set(["note", "a", "anchor", "tail"]), again)).toEqual(Option.some("tail"))
})
