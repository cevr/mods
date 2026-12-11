// A shell's running answer that the cell's hold gave back names itself (hold.ts `heldAnswer`): a wait or a foreground
// run cut short at the hold carries "still running" in its `note`, so it is never read as the command's end; an answer
// within the caller's own limit, an ended one, and the actions that answer at once are as the shell gave them.
import { describe, expect, test } from "bun:test"
import type { Json } from "./frame.ts"
import { clampShell, heldAnswer } from "./hold.ts"

const running = { id: "sh_1", state: "running", runtimeMs: 4000, output: "", next: 0, truncated: false }
const exited = { ...running, state: "exited", exitCode: 0 }

describe("a shell answer held to the hold", () => {
  test("a wait without a limit, or past the hold, that the hold gave back says it is still running", () => {
    const inputs: ReadonlyArray<Json> = [{ action: "wait", id: "sh_1" }, { action: "wait", id: "sh_1", ms: 600_000 }]
    for (const input of inputs)
      expect(heldAnswer(input, 4000, running)).toMatchObject({ note: expect.stringMatching(/^still running: .*4000 ms/) })
  })

  test("a wait made once the cell's wait is spent says so", () => {
    expect(heldAnswer({ action: "wait", id: "sh_1" }, 0, running)).toMatchObject({ note: expect.stringContaining("already spent") })
  })

  test("a foreground run given back at the hold says it is still running", () => {
    expect(heldAnswer({ command: "sleep 9" }, 4000, running)).toMatchObject({ note: expect.stringMatching(/^still running/) })
  })

  test("an answer within the caller's own limit, an ended one, a background start and a check are as given", () => {
    expect(heldAnswer({ action: "wait", id: "sh_1", ms: 500 }, 4000, running)).toEqual(running)
    expect(heldAnswer({ action: "wait", id: "sh_1" }, 4000, exited)).toEqual(exited)
    expect(heldAnswer({ command: "sleep 9", background: true }, 4000, running)).toEqual(running)
    expect(heldAnswer({ action: "check", id: "sh_1" }, 4000, running)).toEqual(running)
  })

  test("the limit the clamp gives is the one the note names", () => {
    expect(clampShell({ action: "wait", id: "sh_1" }, 4000)).toEqual({ action: "wait", id: "sh_1", ms: 4000 })
  })
})
