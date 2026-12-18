// What a box's completion used, read from the provider's answer as it passes: a streamed answer's usage chunk, a
// whole body's usage, cut anywhere between chunks; none when it never said (an aborted stream, a refusal).
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { costOf, tokensOfUsage, usageReader } from "./usage.ts"

const USAGE = { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } }
const TOKENS = { input: 100, cacheRead: 20, cacheWrite: 0, output: 30 }
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const encode = (text: string) => new TextEncoder().encode(text)
const readAll = (pieces: ReadonlyArray<string>) => {
  const reader = usageReader()
  for (const piece of pieces) reader.feed(encode(piece))
  return reader.read()
}

describe("cmd/pool/box-endpoint/usage.ts", () => {
  test("a streamed answer's usage chunk, however the chunks cut its lines", () => {
    const body = [
      `data: {"id":"chatcmpl_1","choices":[{"delta":{"content":"ok"}}]}\n\n`,
      `data: {"id":"chatcmpl_1","choices":[{"delta":{},"finish_reason":"stop"}],"usage":${json(USAGE)}}\n\n`,
      "data: [DONE]\n\n",
    ].join("")
    for (const cut of [1, 7, 33, body.length - 3, body.length]) {
      const read = readAll([body.slice(0, cut), body.slice(cut)])
      expect(read).toEqual({ id: Option.some("chatcmpl_1"), tokens: Option.some(TOKENS) })
    }
  })
  test("a whole body's usage; DeepSeek's cache-hit name too", () => {
    expect(readAll([json({ id: "chatcmpl_2", choices: [], usage: USAGE })])).toEqual({ id: Option.some("chatcmpl_2"), tokens: Option.some(TOKENS) })
    expect(tokensOfUsage({ prompt_tokens: 50, completion_tokens: 5, prompt_cache_hit_tokens: 10 })).toEqual({ input: 40, cacheRead: 10, cacheWrite: 0, output: 5 })
  })
  test("none when the answer never said: an aborted stream, a refusal", () => {
    expect(readAll([`data: {"id":"chatcmpl_3","choices":[{"delta":{"content":"o"}}]}\n\n`]).tokens).toEqual(Option.none())
    expect(readAll([json({ error: { type: "rate_limit_error", message: "limit" } })])).toEqual({ id: Option.none(), tokens: Option.none() })
  })
  test("its price by the pool's data; 0 for a model it prices not", () => {
    expect(costOf("deepseek-v4.1-flash", TOKENS)).toBeGreaterThan(0)
    expect(costOf("no-such-model-anywhere", TOKENS)).toBe(0)
  })
})
