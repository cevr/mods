// What the wakes tell at a turn's end (ends.ts `untold`), over the shapes the simulated host does not give: calls beside
// each other in one step, a digest of notices, and a call's records beside the end.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { claimOf, endOf, letterOf, type Stored, untold, withEnd } from "./ends.ts"

const end = (id: string, exitCode = 0) => ({ t: "shell.end" as const, id, state: "exited", exitCode })
const call = <A extends object>(metadata: A, status = "completed") => ({ type: "tool", state: { status, metadata } })
const step = (...content: NonNullable<Stored["content"]>): Stored => ({ type: "assistant", content })
const looked = call({ turnEnds: true })

describe("the ends no request read", () => {
  test("a wait beside the second look that ended the turn: its shell's end is untold, once per shell", () => {
    const messages = [step(looked, call({ records: [end("sh_1")] }), call({ record: end("sh_1") }), call({ records: [{ t: "subagent.start" }, end("sh_2", 7)] }))]
    expect(untold(messages)).toEqual([end("sh_1"), end("sh_2", 7)])
  })

  test("nothing is untold when no call ended the turn, when an earlier step's call or a notice told it, or when the call failed", () => {
    const taken = call({ records: [end("sh_1")] })
    const notice = { type: "synthetic", metadata: { source: "shell", shellID: "sh_1" } }
    expect(untold([])).toEqual([])
    expect(untold([step(taken)])).toEqual([])
    expect(untold([step(taken), step(looked, taken)])).toEqual([])
    expect(untold([notice, step(looked, taken)])).toEqual([])
    expect(untold([{ type: "synthetic", metadata: { digest: ["msg_1"], results: [{ metadata: notice.metadata }] } }, step(looked, taken)])).toEqual([])
    expect(untold([step(looked, call({ records: [end("sh_1")] }, "error"))])).toEqual([])
    // A notice that only names a shell of a child is no notice of its end.
    expect(untold([{ type: "synthetic", metadata: { source: "subagent", shellID: "sh_1" } }, step(looked, taken)])).toEqual([end("sh_1")])
  })

  test("only a wait or a kill of a shell takes its end, and only a handle that no longer runs shows one", () => {
    expect(claimOf("shell", { action: "wait", id: "sh_1", ms: 5 })).toEqual(Option.some("sh_1"))
    expect(claimOf("shell", { action: "check", id: "sh_1" })).toEqual(Option.none())
    expect(claimOf("job", { action: "wait", id: "sh_1" })).toEqual(Option.none())
    expect(endOf({ id: "sh_1", state: "running" })).toEqual(Option.none())
    expect(endOf({ id: "sh_1", state: "exited", exitCode: 7, output: "x" })).toEqual(Option.some(end("sh_1", 7)))
    expect(withEnd({ id: "sh_1", records: [1] }, end("sh_1")).records).toHaveLength(2)
  })

  test("the letter reads as the host's own notice: its shell, and whether it finished, failed or was killed", () => {
    expect(letterOf(end("sh_1")).metadata).toEqual({ source: "shell", shellID: "sh_1", state: "completed" })
    expect(letterOf(end("sh_1", 7)).metadata["state"]).toBe("error")
    expect(letterOf({ t: "shell.end", id: "sh_1", state: "killed" }).metadata["state"]).toBe("cancelled")
  })
})
