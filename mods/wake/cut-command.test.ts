// The last line of a letter about a command a restart cut: what to run it with, so that the next restart does not end it.
// Only where the letter itself says the command was stopped or that its end was not found, in a session with the job
// tool. The host's own notice of a shell says it for the cells that defer to that notice.
import { describe, expect, test } from "bun:test"
import * as Handles from "./handle.ts"

const SENTENCE = "To run it again so that it survives a restart, start it with the job tool."
const { Ended, Noticed, Running, Unknown } = Handles.ShellFate.cases

const call: Handles.Told = { id: "h1", kind: "call", tool: "shell", note: "make", disposition: "lost", at: 0 }
const cell: Handles.Told = { id: "c1", kind: "call", tool: "continuation", note: "Await the shell", disposition: "lost", at: 0, line: 1, lines: 2, call: "tools.shell" }

const CUT: ReadonlyArray<readonly [string, Handles.Told]> = [
  ["a call whose command was still running and was stopped", { ...call, reaped: "stopped" }],
  ["a cell whose shell left no record of its end", { ...cell, fate: Unknown.make({ output: "a" }) }],
  ["a cell with its own words, whose shell left no record of its end", { ...cell, value: '"stopped in line 1"', fate: Unknown.make({ output: "" }) }],
]

const OTHER: ReadonlyArray<readonly [string, Handles.Told]> = [
  ["a call whose command had already ended", { ...call, reaped: "ended" }],
  ["a call whose command could not be confirmed, and was left alone", { ...call, reaped: "unconfirmed" }],
  ["a call with no process recorded", call],
  ["what a cell left running, whose command is another call's", { ...call, tool: "continuation", reaped: "stopped" }],
  ["a cell whose shell the host's notice tells of", { ...cell, fate: Noticed.make({}) }],
  ["a cell whose shell exited", { ...cell, fate: Ended.make({ exit: 5, output: "" }) }],
  ["a cell whose shell still runs", { ...cell, fate: Running.make({ shell: "sh_1", output: "" }) }],
  ["a cell that waited on no shell", cell],
  ["a call that failed by itself", { ...call, disposition: "failed" }],
]

const text = (told: ReadonlyArray<Handles.Told>, job: boolean, beside?: Handles.Beside) => Handles.letterOf(told, beside, job).text

describe("the letter of a command a restart cut", () => {
  for (const [name, told] of CUT) {
    test(`ends with how to run it again, for ${name}`, () => {
      expect(text([told], true)).toBe(`${text([told], false)}\n${SENTENCE}`)
    })
    test(`names no job in a session without the job tool, for ${name}`, () => {
      expect(text([told], false)).not.toContain("job")
    })
  }

  for (const [name, told] of OTHER)
    test(`says nothing of a job, for ${name}`, () => {
      expect(text([told], true)).toBe(text([told], false))
      expect(text([told], true)).not.toContain("job")
    })

  test("says nothing of a job for a call the session stopped", () => {
    expect(text([], true, { running: [], before: [], stopped: ["h1"] })).not.toContain("job")
  })

  test("says it once, last and whole, in a letter at its bound", () => {
    const many = Array.from({ length: 40 }, (_, at): Handles.Told => ({ ...call, id: `h${at}_${"x".repeat(36)}`, note: "n".repeat(80), startedAt: 0, reaped: "stopped" }))
    const letter = text(many, true)
    expect(letter.endsWith(`\n${SENTENCE}`)).toBe(true)
    expect(letter.split(SENTENCE)).toHaveLength(2)
    expect(letter.length).toBeLessThanOrEqual(Handles.LETTER_CHARS)
  })
})
