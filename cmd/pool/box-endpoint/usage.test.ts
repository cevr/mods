// What a box's completion used, read from the provider's answer as it passes: a streamed answer's usage chunk, a
// whole body's usage, cut anywhere between chunks; none when it never said (an aborted stream, a refusal). And its cost,
// as OpenCode prices a local step: the charge the endpoint reported, else the catalog's price of the tokens.
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { stepCost, tokensOfUsage, usageReader, wireOf, type Wire } from "./usage.ts"

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const USAGE = { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } }
const TOKENS = { input: 100, cacheRead: 20, cacheWrite: 0, output: 30 }
const encode = (text: string) => new TextEncoder().encode(text)
const readAll = (pieces: ReadonlyArray<string>, wire: Wire = "chat-completions") => {
  const reader = usageReader(wire)
  for (const piece of pieces) reader.feed(encode(piece))
  return reader.read()
}
const row = (input: number, output: number, read: number, write: number) => ({ input, output, cache: { read, write } })

describe("cmd/pool/box-endpoint/usage.ts", () => {
  test("a streamed answer's usage chunk, however the chunks cut its lines", () => {
    const body = [
      `data: {"id":"chatcmpl_1","choices":[{"delta":{"content":"ok"}}]}\n\n`,
      `data: {"id":"chatcmpl_1","choices":[{"delta":{},"finish_reason":"stop"}],"usage":${json({ ...USAGE, cost: 0.002 })}}\n\n`,
      "data: [DONE]\n\n",
    ].join("")
    for (const cut of [1, 7, 33, body.length - 3, body.length]) {
      const read = readAll([body.slice(0, cut), body.slice(cut)])
      expect(read).toEqual({ id: Option.some("chatcmpl_1"), tokens: Option.some(TOKENS), charged: Option.some(0.002) })
    }
  })
  test("a whole body's usage; the other cache names too", () => {
    expect(readAll([json({ id: "chatcmpl_2", choices: [], usage: USAGE })])).toEqual({ id: Option.some("chatcmpl_2"), tokens: Option.some(TOKENS), charged: Option.none() })
    expect(tokensOfUsage({ prompt_tokens: 50, completion_tokens: 5, prompt_cache_hit_tokens: 10 })).toEqual({ input: 40, cacheRead: 10, cacheWrite: 0, output: 5 })
    expect(tokensOfUsage({ prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 15 } })).toEqual({ input: 25, cacheRead: 10, cacheWrite: 15, output: 5 })
  })
  test("none when the answer never said: an aborted stream, a refusal", () => {
    expect(readAll([`data: {"id":"chatcmpl_3","choices":[{"delta":{"content":"o"}}]}\n\n`]).tokens).toEqual(Option.none())
    expect(readAll([json({ error: { type: "rate_limit_error", message: "limit" } })])).toEqual({ id: Option.none(), tokens: Option.none(), charged: Option.none() })
  })
  test("a reported charge is the cost, a 0 included; a malformed one is absent", () => {
    expect(stepCost(Option.some(0), TOKENS, [row(1, 2, 0.1, 0)])).toBe(0)
    expect(readAll([json({ usage: { ...USAGE, cost: -1 } })]).charged).toEqual(Option.none())
    expect(readAll([json({ usage: { ...USAGE, cost: "free" } })]).charged).toEqual(Option.none())
  })
  test("else the catalog's price: the largest context tier passed, else the untiered row, else 0", () => {
    const flat = row(0.15, 0.6, 0.003, 0)
    expect(stepCost(Option.none(), TOKENS, [flat])).toBeCloseTo((100 * 0.15 + 30 * 0.6 + 20 * 0.003) / 1_000_000, 15)
    expect(stepCost(Option.none(), TOKENS, [row(0, 0, 0, 0)])).toBe(0)
    expect(stepCost(Option.none(), TOKENS, [])).toBe(0)
    const tiered = [flat, { ...row(1, 1, 1, 1), tier: { type: "context" as const, size: 100 } }, { ...row(9, 9, 9, 9), tier: { type: "context" as const, size: 1_000 } }]
    expect(stepCost(Option.none(), TOKENS, tiered)).toBeCloseTo(150 / 1_000_000, 15)
  })

  describe("the Messages wire", () => {
    const prompt = { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 40 }
    const MESSAGES_TOKENS = { input: 100, cacheRead: 20, cacheWrite: 40, output: 10 }
    const event = (body: Schema.Json) => `event: ${String(Schema.decodeUnknownSync(Schema.Struct({ type: Schema.String }))(body).type)}\ndata: ${json(body)}\n\n`
    const opening = [
      event({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], usage: { ...prompt, output_tokens: 1 } } }),
      event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
    ]
    test("which wire: the request's path", () => {
      expect(wireOf("/messages")).toBe("messages")
      expect(wireOf("/messages?beta=true")).toBe("messages")
      expect(wireOf("/chat/completions")).toBe("chat-completions")
    })
    test("a stream's message_start and closing message_delta, the latest tally of each, however the chunks cut them", () => {
      const body = [...opening, event({ type: "content_block_stop", index: 0 }), event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } }), event({ type: "message_stop" })].join("")
      for (const cut of [1, 6, 40, body.length - 3, body.length]) {
        expect(readAll([body.slice(0, cut), body.slice(cut)], "messages")).toEqual({ id: Option.some("msg_1"), tokens: Option.some(MESSAGES_TOKENS), charged: Option.none() })
      }
    })
    test("a whole message's usage; a reported charge; iterations summed", () => {
      expect(readAll([json({ id: "msg_2", type: "message", content: [], usage: { ...prompt, output_tokens: 10 } })], "messages")).toEqual({ id: Option.some("msg_2"), tokens: Option.some(MESSAGES_TOKENS), charged: Option.none() })
      expect(readAll([json({ id: "msg_3", type: "message", content: [], usage: { ...prompt, output_tokens: 10, cost: 0 } })], "messages").charged).toEqual(Option.some(0))
      const iterations = [{ ...prompt, output_tokens: 4 }, { input_tokens: 5, cache_read_input_tokens: 140, output_tokens: 6 }]
      expect(readAll([json({ id: "msg_4", type: "message", content: [], usage: { ...prompt, output_tokens: 10, iterations } })], "messages").tokens)
        .toEqual(Option.some({ input: 105, cacheRead: 160, cacheWrite: 40, output: 10 }))
    })
    test("none when the answer never ended: a stream cut before its message_delta, a refusal", () => {
      expect(readAll(opening, "messages")).toEqual({ id: Option.some("msg_1"), tokens: Option.none(), charged: Option.none() })
      expect(readAll([json({ type: "error", error: { type: "rate_limit_error", message: "limit" } })], "messages")).toEqual({ id: Option.none(), tokens: Option.none(), charged: Option.none() })
    })
    test("a Messages answer read as chat completions says nothing, and the reverse: one reader per wire", () => {
      expect(readAll([json({ id: "msg_5", type: "message", content: [], usage: { ...prompt, output_tokens: 10 } })]).tokens).toEqual(Option.none())
      expect(readAll([json({ id: "chatcmpl_9", choices: [], usage: USAGE })], "messages").tokens).toEqual(Option.none())
    })
  })

  describe("the Responses wire", () => {
    const used = { input_tokens: 160, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 170 }
    const RESPONSES_TOKENS = { input: 100, cacheRead: 20, cacheWrite: 40, output: 10 }
    const event = (body: Schema.Json) => `event: ${String(Schema.decodeUnknownSync(Schema.Struct({ type: Schema.String }))(body).type)}\ndata: ${json(body)}\n\n`
    const opening = [
      event({ type: "response.created", response: { id: "resp_1", status: "in_progress", usage: null } }),
      event({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } }),
      event({ type: "response.output_text.delta", item_id: "msg_1", delta: "ok" }),
    ]
    test("which wire: the request's path", () => {
      expect(wireOf("/responses")).toBe("responses")
      expect(wireOf("/openai/responses?x=1")).toBe("responses")
    })
    test("a stream's closing response.completed, however the chunks cut it; reasoning is in the output", () => {
      const body = [...opening, event({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: used } })].join("")
      for (const cut of [1, 6, 40, body.length - 3, body.length]) {
        expect(readAll([body.slice(0, cut), body.slice(cut)], "responses")).toEqual({ id: Option.some("resp_1"), tokens: Option.some(RESPONSES_TOKENS), charged: Option.none() })
      }
    })
    test("an incomplete response counts what it used; a whole response; a reported charge", () => {
      expect(readAll([...opening, event({ type: "response.incomplete", response: { id: "resp_1", incomplete_details: { reason: "max_output_tokens" }, usage: used } })], "responses").tokens).toEqual(Option.some(RESPONSES_TOKENS))
      expect(readAll([json({ id: "resp_2", object: "response", status: "completed", output: [], usage: used })], "responses")).toEqual({ id: Option.some("resp_2"), tokens: Option.some(RESPONSES_TOKENS), charged: Option.none() })
      expect(readAll([json({ id: "resp_3", object: "response", output: [], usage: { ...used, cost: 0 } })], "responses").charged).toEqual(Option.some(0))
    })
    test("none when the answer never ended: a stream cut before its end, a failed response, a refusal", () => {
      expect(readAll(opening, "responses")).toEqual({ id: Option.some("resp_1"), tokens: Option.none(), charged: Option.none() })
      expect(readAll([...opening, event({ type: "response.failed", response: { id: "resp_1", status: "failed", usage: used } })], "responses").tokens).toEqual(Option.none())
      expect(readAll([json({ error: { type: "usage_limit_reached", message: "limit" } })], "responses")).toEqual({ id: Option.none(), tokens: Option.none(), charged: Option.none() })
    })
    test("a Responses answer read by another wire's reader says nothing, and the reverse", () => {
      const whole = json({ id: "resp_4", object: "response", output: [], usage: used })
      expect(readAll([whole]).tokens).toEqual(Option.none())
      expect(readAll([whole], "messages").tokens).toEqual(Option.none())
      expect(readAll([json({ id: "chatcmpl_9", choices: [], usage: USAGE })], "responses").tokens).toEqual(Option.none())
    })
  })
})
