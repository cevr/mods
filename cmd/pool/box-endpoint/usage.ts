// What a box's completion used, read from the provider's answer as it passes to the box: the usage block a
// chat-completions provider sends (a non-streamed body's, or the streamed chunk that carries one), its completion id,
// and the cost it reported. The pool counts it as a local step's (Model.stepEnded), the same code, at the cost a local
// step of the same model and usage carries: OpenCode's (`stepCost`), never a price of the pool's own.
import { Array as Arr, Option, Schema } from "effect"
import type { Tokens } from "@dotfiles/opencode-pool/limits"

const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Usage = Schema.Struct({
  prompt_tokens: Count,
  completion_tokens: Count,
  prompt_tokens_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    cached_tokens: Schema.optionalKey(Schema.NullOr(Count)),
    cache_write_tokens: Schema.optionalKey(Schema.NullOr(Count)),
  }))),
  /** Another name some models' hosts give the cached part of the prompt. */
  prompt_cache_hit_tokens: Schema.optionalKey(Schema.NullOr(Count)),
  /** Another name for the part of the prompt written to the cache. */
  cache_created_input_tokens: Schema.optionalKey(Schema.NullOr(Count)),
  /**
   * What the endpoint says it charged, in USD (OpenCode's `ReportedBilling`): OpenCode takes it over the catalog's
   * price, a reported 0 included. A malformed or negative one is absent, as OpenCode reads it.
   */
  cost: Schema.optionalKey(Schema.Unknown),
})
const Part = Schema.fromJsonString(Schema.Struct({ id: Schema.optionalKey(Schema.String), usage: Schema.optionalKey(Schema.NullOr(Usage)) }))
const chargedOf = Schema.decodeUnknownOption(Count)
const partOf = Schema.decodeUnknownOption(Part)

/** A whole body past this many characters is not kept to read: its usage goes uncounted rather than held in memory. */
const BODY_LIMIT = 4_000_000

/**
 * Tokens from a usage block, as OpenCode reads a chat-completions usage (its chat-completions protocol's `usage`): the
 * cached part of the prompt is a cache read, the part written to the cache a cache write, the rest input; output is
 * the completion, reasoning in it.
 */
export const tokensOfUsage = (usage: typeof Usage.Type): Tokens => {
  const details = Option.fromNullishOr(usage.prompt_tokens_details)
  const cached = Option.getOrElse(Option.orElse(
    Option.flatMap(details, (each) => Option.fromNullishOr(each.cached_tokens)),
    () => Option.fromNullishOr(usage.prompt_cache_hit_tokens),
  ), () => 0)
  const written = Option.getOrElse(Option.orElse(
    Option.flatMap(details, (each) => Option.fromNullishOr(each.cache_write_tokens)),
    () => Option.fromNullishOr(usage.cache_created_input_tokens),
  ), () => 0)
  const cacheRead = Math.min(cached, usage.prompt_tokens)
  const cacheWrite = Math.min(written, usage.prompt_tokens - cacheRead)
  return { input: usage.prompt_tokens - cacheRead - cacheWrite, cacheRead, cacheWrite, output: usage.completion_tokens }
}

/** What an answer said it used, once it ended: its id, its tokens and the cost it reported, each none when it never said. */
export interface WireUsage {
  readonly id: Option.Option<string>
  readonly tokens: Option.Option<Tokens>
  readonly charged: Option.Option<number>
}

/** Reads an answer's chunks as they pass (`feed`), and what it said it used when it ends (`read`). */
export const usageReader = () => {
  const decoder = new TextDecoder()
  let pending = ""
  let streamed = false
  let id = Option.none<string>()
  let tokens = Option.none<Tokens>()
  let charged = Option.none<number>()
  const take = (text: string) => {
    for (const part of Option.toArray(partOf(text))) {
      if (Option.isNone(id)) id = Option.fromUndefinedOr(part.id)
      for (const usage of Option.toArray(Option.fromNullishOr(part.usage))) {
        tokens = Option.some(tokensOfUsage(usage))
        charged = chargedOf(usage.cost)
      }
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
      return { id, tokens, charged }
    },
  }
}

/** A model's catalog price as OpenCode keeps it (Model.Info `cost`): USD per million tokens, a tier by context size. */
export interface CatalogCost {
  readonly tier?: { readonly type: "context"; readonly size: number }
  readonly input: number
  readonly output: number
  readonly cache: { readonly read: number; readonly write: number }
}

const finite = (value: number) => Option.getOrElse(Option.liftPredicate(value, Number.isFinite), () => 0)

/**
 * The cost a local step of the same model and usage carries, from the same source as OpenCode's
 * (packages/core/src/session/usage.ts `record`, called for every step at packages/core/src/session/runner/step.ts:415
 * with the step's model's catalog `cost`): what the endpoint reported it charged, a 0 included, else the catalog's
 * price of the tokens (usage.ts `calculateCost`: the largest context tier the prompt passes, else the untiered row,
 * else 0). The catalog row is the host's own (`ctx.model.list`), never a price of the pool's.
 */
export const stepCost = (charged: Option.Option<number>, tokens: Tokens, catalog: ReadonlyArray<CatalogCost>): number =>
  Option.getOrElse(charged, () => {
    const context = tokens.input + tokens.cacheRead + tokens.cacheWrite
    const tiered = catalog
      .flatMap((row) => Option.toArray(Option.map(Option.filter(Option.fromUndefinedOr(row.tier), (tier) => tier.type === "context" && context > tier.size), (tier) => ({ row, size: tier.size }))))
      .toSorted((a, b) => b.size - a.size)
      .map((each) => each.row)
    return Option.match(Option.orElse(Option.fromUndefinedOr(tiered[0]), () => Arr.findFirst(catalog, (row) => Option.isNone(Option.fromUndefinedOr(row.tier)))), {
      onNone: () => 0,
      onSome: (row) => (tokens.input * finite(row.input) + tokens.output * finite(row.output) + tokens.cacheRead * finite(row.cache.read) + tokens.cacheWrite * finite(row.cache.write)) / 1_000_000,
    })
  })
