// What a box's completion used, read from the provider's answer as it passes to the box: the usage block a
// chat-completions provider sends (a non-streamed body's, or the streamed chunk that carries one), its completion id,
// and its price by the pool's own data. The pool counts it as a local step's (Model.stepEnded), the same code.
import { Option, Schema } from "effect"
import type { Tokens } from "@dotfiles/opencode-pool/limits"
import { priceOf } from "@dotfiles/opencode-pool/provider/domain"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"

const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Usage = Schema.Struct({
  prompt_tokens: Count,
  completion_tokens: Count,
  prompt_tokens_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({ cached_tokens: Schema.optionalKey(Schema.NullOr(Count)) }))),
  /** Another name some models' hosts give the cached part of the prompt. */
  prompt_cache_hit_tokens: Schema.optionalKey(Schema.NullOr(Count)),
})
const Part = Schema.fromJsonString(Schema.Struct({ id: Schema.optionalKey(Schema.String), usage: Schema.optionalKey(Schema.NullOr(Usage)) }))
const partOf = Schema.decodeUnknownOption(Part)

/** A whole body past this many characters is not kept to read: its usage goes uncounted rather than held in memory. */
const BODY_LIMIT = 4_000_000

/** Tokens from a usage block: the prompt less its cached part is input, the cached part a cache read; output counts reasoning. */
export const tokensOfUsage = (usage: typeof Usage.Type): Tokens => {
  const cached = Option.getOrElse(Option.orElse(
    Option.flatMap(Option.fromNullishOr(usage.prompt_tokens_details), (details) => Option.fromNullishOr(details.cached_tokens)),
    () => Option.fromNullishOr(usage.prompt_cache_hit_tokens),
  ), () => 0)
  const cacheRead = Math.min(cached, usage.prompt_tokens)
  return { input: usage.prompt_tokens - cacheRead, cacheRead, cacheWrite: 0, output: usage.completion_tokens }
}

/** What an answer said it used, once it ended: its id and its tokens, each none when it never said. */
export interface WireUsage {
  readonly id: Option.Option<string>
  readonly tokens: Option.Option<Tokens>
}

/** Reads an answer's chunks as they pass (`feed`), and what it said it used when it ends (`read`). */
export const usageReader = () => {
  const decoder = new TextDecoder()
  let pending = ""
  let streamed = false
  let id = Option.none<string>()
  let tokens = Option.none<Tokens>()
  const take = (text: string) => {
    for (const part of Option.toArray(partOf(text))) {
      if (Option.isNone(id)) id = Option.fromUndefinedOr(part.id)
      tokens = Option.orElse(Option.map(Option.fromNullishOr(part.usage), tokensOfUsage), () => tokens)
    }
  }
  const lines = (final: boolean) => {
    const all = pending.split("\n")
    // A last line not yet ended waits for the next chunk; at the end it is read too.
    pending = ""
    if (!final) pending = Option.getOrElse(Option.fromUndefinedOr(all.pop()), () => "")
    for (const line of all) {
      if (!line.startsWith("data:")) continue
      streamed = true
      take(line.slice("data:".length).trim())
    }
  }
  return {
    feed: (chunk: Uint8Array) => {
      pending += decoder.decode(chunk, { stream: true })
      if (pending.length > BODY_LIMIT) pending = pending.slice(-BODY_LIMIT)
      if (streamed || pending.startsWith("data:")) lines(false)
    },
    read: (): WireUsage => {
      pending += decoder.decode()
      if (streamed || pending.startsWith("data:")) lines(true)
      else take(pending)
      return { id, tokens }
    },
  }
}

/** A step's price in USD by the pool's data for its model: 0 for a model it prices not. */
export const costOf = (model: string, tokens: Tokens): number =>
  Option.match(priceOf(PROVIDERS, model), {
    onNone: () => 0,
    onSome: ([input, write, read, output]) => (tokens.input * input + tokens.cacheWrite * write + tokens.cacheRead * read + tokens.output * output) / 1_000_000,
  })
