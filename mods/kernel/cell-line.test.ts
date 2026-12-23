// What a lost cell's words promise of the shell its call ran: nothing more once the answer is the shell's end.
import { expect, test } from "bun:test"
import { Option } from "effect"
import { lostWords } from "./cell-line.ts"

const CLAUSE = "no further notice of that shell comes"

test("a shell's end is said to be the last word on it; a shell left running, and another tool's answer, are not", () => {
  const said = (call: string, state: string) => lostWords({ line: 2, lines: 3, call }, Option.some(`{"id":"sh_1","state":"${state}","output":"x"}`))
  expect(said("shell", "exited")).toContain(`; ${CLAUSE}; the call answered: {"id":"sh_1"`)
  expect(said("shell", "running")).not.toContain(CLAUSE)
  expect(said("slow", "exited")).not.toContain(CLAUSE)
})
