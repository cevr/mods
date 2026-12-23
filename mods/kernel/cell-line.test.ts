// What a lost cell's words promise of the shell its call ran: nothing more once the answer is the shell's end.
import { expect, test } from "bun:test"
import { Option } from "effect"
import { lostWords, stateOf } from "./cell-line.ts"

const CLAUSE = "no further notice of that shell comes"

test("a shell's end is said to be the last word on it; a shell left running, and another tool's answer, are not", () => {
  const said = (call: string, state: string) => lostWords({ line: 2, lines: 3, call }, Option.some({ text: `{"id":"sh_1","state":"${state}","output":"x"}`, state: stateOf({ id: "sh_1", state, output: "x" }) }))
  expect(stateOf("a text with state in it")).toEqual(Option.none())
  expect(stateOf({ id: "sh_1" })).toEqual(Option.none())
  expect(said("shell", "exited")).toContain(`; ${CLAUSE}; the call answered: {"id":"sh_1"`)
  expect(said("shell", "running")).not.toContain(CLAUSE)
  expect(said("slow", "exited")).not.toContain(CLAUSE)
})
