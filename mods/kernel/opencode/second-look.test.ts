// Law (wait-without-polling r2): a second look marks its result `turnEnds: true`, the one value the host ends a turn on
// (the fork's session/runner/step.ts `TURN_ENDS`), and puts its answer where the model reads it, the result's text.
import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { makeLooks, POLL_ENDS, TURN_ENDS, TURN_ENDS_KEY } from "../second-look.ts"
import { judge } from "./second-look.ts"

/** A finished check of sh_1 that shows nothing new while it runs, as the shell tool answers it. */
const check = (): Extract<ToolHooks["execute.after"], { readonly status: "completed" }> => ({
  tool: "shell",
  codemode: false,
  sessionID: SessionID.make("ses_a"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_a"),
  id: Tool.CallID.make("call_a"),
  input: { action: "check", id: "sh_1" },
  status: "completed",
  result: { output: { id: "sh_1", state: "running", runtimeMs: 1, next: 0, truncated: false, output: "" }, content: [{ type: "text", text: "sh_1 running" }], metadata: { exitCode: 0 } },
})

describe("the second look's result", () => {
  test("a first look is left as the tool answered it; a second is marked turnEnds: true, its answer in the text", () => {
    const looks = makeLooks()
    const first = check()
    judge(looks, first, 0)
    expect(first.result.metadata).toEqual({ exitCode: 0 })
    const second = check()
    judge(looks, second, 5_000)
    expect(second.result.metadata).toEqual({ exitCode: 0, [TURN_ENDS_KEY]: true })
    expect(second.result.content).toEqual([{ type: "text", text: expect.stringContaining(TURN_ENDS) }])
  })

  test("a foreground sleep-then-look run repeated in a turn reaches the poll rule and is marked turnEnds: true", () => {
    const looks = makeLooks()
    const sleepTail = (): ReturnType<typeof check> => ({
      ...check(),
      input: { command: "sleep 30; tail -20 build.log" },
      result: { output: { id: "sh_2", state: "exited", runtimeMs: 30_000, next: 9, truncated: false, output: "building\n" }, content: [{ type: "text", text: "sh_2 exited 0" }], metadata: { exitCode: 0 } },
    })
    const first = sleepTail()
    judge(looks, first, 30_000)
    expect(first.result.metadata).toEqual({ exitCode: 0 })
    const second = sleepTail()
    judge(looks, second, 61_000)
    expect(second.result.metadata).toEqual({ exitCode: 0, [TURN_ENDS_KEY]: true })
    expect(second.result.content).toEqual([{ type: "text", text: expect.stringContaining(POLL_ENDS) }])
  })

  test("a bare sleep and the next call's look, repeated in a turn, is marked turnEnds: true on the look", () => {
    const looks = makeLooks()
    const call = (command: string): ReturnType<typeof check> => ({
      ...check(),
      input: { command },
      result: { output: { id: "sh_3", state: "exited", runtimeMs: 1, next: 0, truncated: false, output: "" }, content: [{ type: "text", text: "sh_3 exited 0" }], metadata: { exitCode: 0 } },
    })
    const marks = [call("sleep 150"), call("wc -l out.log"), call("sleep 150"), call("wc -l out.log")].map((each, index) => {
      judge(looks, each, (index + 1) * 150_000)
      return each.result.metadata?.[TURN_ENDS_KEY] === true
    })
    expect(marks).toEqual([false, false, false, true])
  })
})
