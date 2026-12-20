// The Google plan's three models weigh apart (unit google-plan-is-its-own-pool, part one). Antigravity's Gemini quota
// is one meter for Gemini Helium, Neon and Carbon, drawn down by each model's API price (Google's rule, as reported
// in December 2026: input $1.50, $3 and $4 per million tokens). The pool counts an agy turn's tokens in Neon's units:
// a Helium token is half a Neon token, a Carbon token four thirds, and Neon (the default) counts as it always did.
// Live (an agy turn) and backfill (a stored message) count alike. Old against new: no other provider's spends move.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { PROVIDER as AGY } from "@dotfiles/opencode-pool/antigravity/data"
import { turnSpends } from "@dotfiles/opencode-pool/antigravity/spends"
import { PROVIDER as ANTHROPIC } from "@dotfiles/opencode-pool/anthropic/data"
import { PROVIDER as CHATGPT } from "@dotfiles/opencode-pool/chatgpt/data"
import { PROVIDER as GO } from "@dotfiles/opencode-pool/go/data"
import { AccountId, priceOf, reported, type Tokens, weightOf } from "@dotfiles/opencode-pool/provider/domain"
import { priorOf, spendOf } from "@dotfiles/opencode-pool/provider/worth"

const PROVIDERS = [ANTHROPIC, CHATGPT, GO, AGY]
const TOKENS: Tokens = { input: 600, cacheWrite: 0, cacheRead: 1500, output: 120 }
const scaled = (by: number): Tokens => ({ input: TOKENS.input * by, cacheWrite: 0, cacheRead: TOKENS.cacheRead * by, output: TOKENS.output * by })

/** One agy turn on `model`: 2100 in of which 1500 cached, 100 out, 20 of thought (so TOKENS once counted). */
const turnOn = (model: string): Tokens =>
  turnSpends([{ at: 1_000, sessionID: "ses_law", model, login: "law-login", tokens: { input: 2100, output: 100, cacheRead: 1500, cacheWrite: 0, thought: 20 } }])[0]!.tokens

const stored = (integration: string, model: string): Tokens =>
  Option.getOrThrow(spendOf(PROVIDERS, PROVIDERS.find((each) => each.integrations.includes(integration))!, () => Option.some(AccountId.make("law-login")), {
    id: "msg-law", at: 1_000, integration, model, tokens: TOKENS, login: Option.some("law-login"),
  })).tokens

describe("the Google plan's models weigh apart", () => {
  test("an agy turn counts in Neon's units: Helium 1/2, Neon 1, Carbon 4/3, whatever effort it ran at", () => {
    expect(turnOn("gemini-4-neon-high")).toEqual(TOKENS)
    expect(turnOn("gemini-helium-high")).toEqual(scaled(1 / 2))
    expect(turnOn("gemini-4-carbon-medium")).toEqual(scaled(4 / 3))
    expect(turnOn("gemini-4-carbon")).toEqual(scaled(4 / 3))
  })

  test("Helium takes the limits row and the weight its predecessor had, so its turn spends as that 1/2 row on the same usage sample", () => {
    expect(priceOf([AGY], "gemini-helium")).toEqual(Option.some([2, 2, 0.2, 12]))
    expect(priceOf([AGY], "gemini-helium-high")).toEqual(Option.some([2, 2, 0.2, 12]))
    expect(weightOf(AGY, "gemini-helium-high")).toBe(1 / 2)
    expect(turnOn("gemini-helium-high")).toEqual(scaled(1 / 2))
    expect(stored("antigravity", "gemini-helium")).toEqual(turnOn("gemini-helium-high"))
  })

  test("a stored agy message counts as the live turn does", () => {
    expect(stored("antigravity", "gemini-4-neon")).toEqual(TOKENS)
    expect(stored("antigravity", "gemini-helium")).toEqual(scaled(1 / 2))
    expect(stored("antigravity", "gemini-4-carbon-high")).toEqual(scaled(4 / 3))
  })

  test("a model with no weight counts as it did: Argon, and the shared Claude & GPT group", () => {
    expect(turnOn("gemini-4-argon-high")).toEqual(TOKENS)
    expect(turnOn("claude-opus-5-5")).toEqual(TOKENS)
  })

  test("old against new: no other provider's spends move, and Gemini's prior stays the ratio it was", () => {
    for (const provider of [ANTHROPIC, CHATGPT, GO])
      for (const model of Object.keys(provider.models?.prices ?? {}))
        expect(stored(provider.integrations[0]!, model)).toEqual(reported(provider, TOKENS))
    expect(priorOf(PROVIDERS, "Gemini")).toEqual({ input: 1, cacheWrite: 1, cacheRead: 0.1, output: 6 })
  })
})
