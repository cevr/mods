// The server plugin's answers to the fork's hooks: experimental.queue.deliver (every queued prompt the host offers
// goes out as one message, joined by a newline; queued background results as one digest) and experimental.step (the
// user-waiting notice). tests/queue-merge.test.ts runs the prompts in OpenCode, where three queued prompts arrive as
// one user message; tests/root-turn-stays-short.test.ts runs the digest and the notice.
import { describe, expect, test } from "bun:test"
import { deliver, type Notice, step } from "./server.ts"

describe("queue.deliver", () => {
  test("takes every offered prompt, joined by a newline", () => {
    const event = { prompts: [{ id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C" }], take: 1, separator: "\n\n" }
    deliver(event)
    expect(event).toEqual({ prompts: event.prompts, take: 3, separator: "\n" })
  })

  test("delivers queued background results as one digest naming each", () => {
    const event: Parameters<typeof deliver>[0] = {
      kind: "synthetic",
      prompts: [
        { id: "msg_1", text: "shell ended", metadata: { source: "shell" } },
        { id: "msg_2", text: "job ended", metadata: { source: "job" } },
      ],
      take: 1,
      separator: "\n\n",
    }
    deliver(event)
    expect({ take: event.take, description: event.description, separator: event.separator }).toEqual({ take: 2, description: "2 background results", separator: "\n\n" })
    expect(event.text).toContain("1. shell msg_1: shell ended")
    expect(event.text).toContain("2. job msg_2: job ended")
  })
})

describe("step", () => {
  test("a step that delivers the user's prompt mid-work is told the user waits", () => {
    const messages: Array<Notice> = []
    step({ first: false, delivers: { user: true, waiting: 1 }, messages })
    expect(messages).toEqual([{ text: expect.stringMatching(/user[^"]{0,80}waiting/i), metadata: { source: "escape", notice: "user-waiting" } }])
  })

  test("a step without the user's prompt is told nothing", () => {
    const messages: Array<Notice> = []
    step({ first: false, delivers: { user: false, waiting: 4 }, messages })
    expect(messages).toEqual([])
  })
})
