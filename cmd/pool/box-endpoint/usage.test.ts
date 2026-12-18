// What a box's completion used, read from the provider's answer as it passes: a streamed answer's usage chunk, a
// whole body's usage, cut anywhere between chunks; none when it never said (an aborted stream, a refusal). And its cost,
// as OpenCode prices a local step: the charge the endpoint reported, else the catalog's price of the tokens.
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { stepCost, tokensOfUsage, usageReader } from "./usage.ts"

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const USAGE = { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } }
const TOKENS = { input: 100, cacheRead: 20, cacheWrite: 0, output: 30 }
const encode = (text: string) => new TextEncoder().encode(text)
const readAll = (pieces: ReadonlyArray<string>) => {
  const reader = usageReader()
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
})
