import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { costOf } from "./acp.ts"
import { stepModelOf, stepUsageOf } from "./step.ts"

describe("agy's step as the host records it", () => {
  test("a model id splits into its model and effort, named and priced from the catalogue when it is listed", () => {
    expect(stepModelOf("gemini-4-neon-high")).toEqual({
      providerID: "antigravity",
      id: "gemini-4-neon",
      variant: "high",
      name: "Gemini 4 Neon",
      contextLimit: 1_048_576,
      pricedAs: { providerID: "google", modelID: "gemini-4-neon" },
    })
    expect(stepModelOf("gemini-helium-low")).toMatchObject({ id: "gemini-helium", variant: "low", name: "Gemini Helium", pricedAs: { providerID: "google", modelID: "gemini-helium" } })
    // A model the table lacks shows by its ids and is priced by none.
    expect(stepModelOf("claude-tide-5")).toEqual({ providerID: "antigravity", id: "claude-tide-5" })
    expect(stepModelOf("gemini-fake")).toEqual({ providerID: "antigravity", id: "gemini-fake" })
  })

  test("usage: input is the prompt less its cached part; a cost only when agy gave one", () => {
    const tokens = { input: 2000, output: 100, cacheRead: 1500, cacheWrite: 200, thought: 40 }
    expect(stepUsageOf(tokens, Option.none())).toEqual({ inputTokens: 300, outputTokens: 100, reasoningTokens: 40, cacheReadTokens: 1500, cacheWriteTokens: 200 })
    expect(stepUsageOf({ ...tokens, input: 10 }, Option.some(0.25))).toMatchObject({ inputTokens: 0, cost: 0.25 })
  })

  test("a usage update's cost counts only in USD", () => {
    expect(costOf({ sessionUpdate: "usage_update", cost: { amount: 1.5, currency: "USD" } })).toEqual(Option.some(1.5))
    expect(costOf({ sessionUpdate: "usage_update", cost: { amount: 1.5, currency: "EUR" } })).toEqual(Option.none())
    expect(costOf({ sessionUpdate: "usage_update" })).toEqual(Option.none())
    expect(costOf({ sessionUpdate: "agent_message_chunk", cost: { amount: 1, currency: "USD" } })).toEqual(Option.none())
  })
})
