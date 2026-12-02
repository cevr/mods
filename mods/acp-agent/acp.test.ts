import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { answerChunk, isOurCall, Said, saidOf, type Update } from "./acp.ts"

const said = (update: Update) => saidOf(update)

describe("what an ACP update says for the transcript", () => {
  test("a message chunk is reply text, a thought chunk thinking; an empty or non-text chunk says nothing", () => {
    expect(said({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } })).toEqual(Option.some(Said.Text({ delta: "Done." })))
    expect(said({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Run it." } })).toEqual(Option.some(Said.Thought({ delta: "Run it." })))
    expect(said({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } })).toEqual(Option.none())
    expect(said({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "…" } })).toEqual(Option.none())
    expect(said({ sessionUpdate: "available_commands_update" })).toEqual(Option.none())
  })

  test("only a message chunk adds to the answer", () => {
    expect(answerChunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" } })).toBe("a")
    expect(answerChunk({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "b" } })).toBe("")
  })

  test("a tool call is decoded by its id, with its title, kind, input and status", () => {
    const call = said({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Run mcp_ergo_cell", kind: "other", status: "pending", rawInput: { code: "1 + 1" } })
    expect(call).toEqual(Option.some(Said.Call({ id: "c1", title: Option.some("Run mcp_ergo_cell"), kind: Option.some("other"), input: { code: "1 + 1" }, status: Option.some("pending") })))
    expect(Option.exists(call, (one) => one._tag === "Call" && isOurCall(one))).toBe(true)
    const other = said({ sessionUpdate: "tool_call", toolCallId: "c2", title: "Read file", kind: "read", rawInput: "not a record" })
    expect(other).toEqual(Option.some(Said.Call({ id: "c2", title: Option.some("Read file"), kind: Option.some("read"), input: {}, status: Option.none() })))
    expect(Option.exists(other, (one) => one._tag === "Call" && isOurCall(one))).toBe(false)
    expect(said({ sessionUpdate: "tool_call", title: "no id" })).toEqual(Option.none())
  })

  test("a usage update carries the tokens in context and the window, and any token figures it names", () => {
    expect(said({ sessionUpdate: "usage_update", used: 53_000, size: 200_000 })).toEqual(Option.some(Said.Usage({ used: Option.some(53_000), size: Option.some(200_000), tokens: Option.none() })))
    expect(said({ sessionUpdate: "usage_update", used: 9, usage: { inputTokens: 5, cachedReadTokens: 3 } })).toEqual(
      Option.some(Said.Usage({ used: Option.some(9), size: Option.none(), tokens: Option.some({ inputTokens: 5, cachedReadTokens: 3 }) })),
    )
    expect(said({ sessionUpdate: "usage_update", used: "many" })).toEqual(Option.some(Said.Usage({ used: Option.none(), size: Option.none(), tokens: Option.none() })))
  })

  test("a call update carries its status and its content's text, else its raw output", () => {
    const content = [{ type: "content", content: { type: "text", text: "line 1" } }, { type: "diff", path: "a" }, { type: "content", content: { type: "text", text: "line 2" } }]
    expect(said({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content })).toEqual(
      Option.some(Said.CallUpdate({ id: "c1", status: Option.some("completed"), title: Option.none(), output: Option.some("line 1\nline 2") })),
    )
    expect(said({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", rawOutput: "boom" })).toEqual(
      Option.some(Said.CallUpdate({ id: "c1", status: Option.some("failed"), title: Option.none(), output: Option.some("boom") })),
    )
    expect(said({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress" })).toEqual(
      Option.some(Said.CallUpdate({ id: "c1", status: Option.some("in_progress"), title: Option.none(), output: Option.none() })),
    )
  })
})
