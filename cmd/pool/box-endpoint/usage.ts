// What a box's completion used, read from the provider's answer as it passes to the box, one reader per wire: the
// usage block a chat-completions provider sends (a non-streamed body's, or the streamed chunk that carries one), or
// the usage a Messages provider sends (a whole message's, or a stream's `message_start` and closing `message_delta`),
// or the usage a Responses provider sends (a whole response's, or a stream's closing `response.completed`);
// its completion id, and the cost it reported. The pool counts it as a local step's (Model.stepEnded), the same code, at the cost a local
// step of the same model and usage carries: OpenCode's (`stepCost`), never a price of the pool's own.
import { Array as Arr, Match, Option, Schema } from "effect"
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

/** The wire a box's request and its answer speak, read from the request's path: Messages (`…/messages`), Responses (`…/responses`), else chat completions. */
export type Wire = "chat-completions" | "messages" | "responses"
export const wireOf = (path: string): Wire => {
  const route = Option.getOrElse(Option.fromUndefinedOr(path.split("?")[0]), () => "")
  return Match.value(route).pipe(
    Match.when((each) => each.endsWith("/messages"), (): Wire => "messages"),
    Match.when((each) => each.endsWith("/responses"), (): Wire => "responses"),
    Match.orElse((): Wire => "chat-completions"),
  )
}

/** One wire's reading: each JSON payload of the answer (`take`: a stream's data line, or a whole body), and what it said at the end. */
interface WireReading {
  readonly take: (text: string) => void
  readonly said: () => WireUsage
}

const chatCompletions = (): WireReading => {
  let id = Option.none<string>()
  let tokens = Option.none<Tokens>()
  let charged = Option.none<number>()
  return {
    take: (text) => {
      for (const part of Option.toArray(partOf(text))) {
        if (Option.isNone(id)) id = Option.fromUndefinedOr(part.id)
        for (const usage of Option.toArray(Option.fromNullishOr(part.usage))) {
          tokens = Option.some(tokensOfUsage(usage))
          charged = chargedOf(usage.cost)
        }
      }
    },
    said: () => ({ id, tokens, charged }),
  }
}

const Tally = Schema.optionalKey(Schema.NullOr(Count))
const MessagesCounts = {
  input_tokens: Tally,
  output_tokens: Tally,
  cache_read_input_tokens: Tally,
  cache_creation_input_tokens: Tally,
}
const MessagesUsage = Schema.Struct({
  ...MessagesCounts,
  /** A server-side loop's turns (a tool the provider ran, a compaction): the usage is their sum, as OpenCode reads it. */
  iterations: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct(MessagesCounts)))),
  /** What the endpoint says it charged, in USD, read as the chat-completions one is. */
  cost: Schema.optionalKey(Schema.Unknown),
})
const MessagesPart = Schema.fromJsonString(Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String), usage: Schema.optionalKey(Schema.NullOr(MessagesUsage)) })),
  usage: Schema.optionalKey(Schema.NullOr(MessagesUsage)),
}))
const messagesPartOf = Schema.decodeUnknownOption(MessagesPart)
type Counted = "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens"
const COUNTED: ReadonlyArray<Counted> = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]

/** A Messages usage's tally of `name`, the sum of its iterations' when it lists any (OpenCode's Messages protocol, `mapUsage`); none when it never names it. */
const tallyOf = (usage: typeof MessagesUsage.Type, name: Counted) => {
  const turns = Option.getOrElse(Option.filter(Option.fromNullishOr(usage.iterations), Arr.isReadonlyArrayNonEmpty), () => [usage])
  const named = turns.flatMap((turn) => Option.toArray(Option.fromNullishOr(turn[name])))
  return Option.map(Option.liftPredicate(named, Arr.isReadonlyArrayNonEmpty), (counts) => counts.reduce((total, count) => total + count, 0))
}

/**
 * Messages: the usage comes at the stream's `message_start` (the prompt's) and again at its closing `message_delta`
 * (the totals), each tally the latest that names it, as OpenCode merges them (its Messages protocol's `mergeUsage`); a
 * whole message carries it once. Tokens are read once the answer ends (its `message_delta`, or a whole message), as a
 * local step counts only a step that finished: a stream cut before its end said nothing.
 */
const messages = (): WireReading => {
  let id = Option.none<string>()
  let ended = false
  let charged = Option.none<number>()
  const tallies = new Map<Counted, number>()
  const merge = (usage: typeof MessagesUsage.Type) => {
    for (const name of COUNTED) {
      for (const count of Option.toArray(tallyOf(usage, name))) tallies.set(name, count)
    }
    charged = Option.orElse(chargedOf(usage.cost), () => charged)
  }
  const tally = (name: Counted) => Option.getOrElse(Option.fromUndefinedOr(tallies.get(name)), () => 0)
  return {
    take: (text) => {
      for (const part of Option.toArray(messagesPartOf(text))) {
        const message = Option.fromUndefinedOr(part.message)
        if (Option.isNone(id)) id = Option.orElse(Option.flatMap(message, (each) => Option.fromUndefinedOr(each.id)), () => Option.fromUndefinedOr(part.id))
        for (const usage of Option.toArray(Option.flatMap(message, (each) => Option.fromNullishOr(each.usage)))) merge(usage)
        for (const usage of Option.toArray(Option.fromNullishOr(part.usage))) merge(usage)
        if (part.type === "message_delta" || part.type === "message") ended = true
      }
    },
    said: () => ({
      id,
      tokens: Option.map(Option.liftPredicate(ended, (value) => value), (): Tokens => ({
        input: tally("input_tokens"),
        cacheRead: tally("cache_read_input_tokens"),
        cacheWrite: tally("cache_creation_input_tokens"),
        output: tally("output_tokens"),
      })),
      charged: Option.flatMap(Option.liftPredicate(ended, (value) => value), () => charged),
    }),
  }
}

const ResponsesUsage = Schema.Struct({
  input_tokens: Count,
  output_tokens: Count,
  input_tokens_details: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    cached_tokens: Schema.optionalKey(Schema.NullOr(Count)),
    cache_write_tokens: Schema.optionalKey(Schema.NullOr(Count)),
  }))),
  /** What the endpoint says it charged, in USD, read as the chat-completions one is. */
  cost: Schema.optionalKey(Schema.Unknown),
})
const ResponseBody = Schema.Struct({ id: Schema.optionalKey(Schema.NullOr(Schema.String)), usage: Schema.optionalKey(Schema.NullOr(ResponsesUsage)) })
const ResponsesPart = Schema.fromJsonString(Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  object: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  usage: Schema.optionalKey(Schema.NullOr(ResponsesUsage)),
  response: Schema.optionalKey(Schema.NullOr(ResponseBody)),
}))
const responsesPartOf = Schema.decodeUnknownOption(ResponsesPart)
/** The events that end a response with its usage (OpenCode's Responses protocol, `onResponseFinish`); a failure ends it with none. */
const FINISHED = new Set(["response.completed", "response.incomplete"])

/**
 * Tokens from a Responses usage, as OpenCode reads it (its Responses protocol's `mapUsage`): the cached part of the input
 * is a cache read, the part written to the cache a cache write, the rest input; output is the output, reasoning in it.
 */
export const tokensOfResponses = (usage: typeof ResponsesUsage.Type): Tokens => {
  const details = Option.fromNullishOr(usage.input_tokens_details)
  const cached = Option.getOrElse(Option.flatMap(details, (each) => Option.fromNullishOr(each.cached_tokens)), () => 0)
  const written = Option.getOrElse(Option.flatMap(details, (each) => Option.fromNullishOr(each.cache_write_tokens)), () => 0)
  const cacheRead = Math.min(cached, usage.input_tokens)
  const cacheWrite = Math.min(written, usage.input_tokens - cacheRead)
  return { input: usage.input_tokens - cacheRead - cacheWrite, cacheRead, cacheWrite, output: usage.output_tokens }
}

/**
 * Responses: the usage comes once, on the event that ends the response (`response.completed` or `response.incomplete`,
 * its `response.usage`), or in a whole response body; its id from the first event that names the response. A stream cut
 * before its end, or one that failed, said nothing, as a local step that never finished counts none.
 */
const responses = (): WireReading => {
  let id = Option.none<string>()
  let tokens = Option.none<Tokens>()
  let charged = Option.none<number>()
  return {
    take: (text) => {
      for (const part of Option.toArray(responsesPartOf(text))) {
        const response = Option.fromNullishOr(part.response)
        if (Option.isNone(id)) id = Option.orElse(Option.flatMap(response, (each) => Option.fromNullishOr(each.id)), () => Option.filter(Option.fromNullishOr(part.id), () => part.object === "response"))
        const finished = Option.match(Option.fromUndefinedOr(part.type), { onNone: () => part.object === "response", onSome: (type) => FINISHED.has(type) })
        if (!finished) continue
        const usage = Option.orElse(Option.flatMap(response, (each) => Option.fromNullishOr(each.usage)), () => Option.fromNullishOr(part.usage))
        for (const used of Option.toArray(usage)) {
          tokens = Option.some(tokensOfResponses(used))
          charged = chargedOf(used.cost)
        }
      }
    },
    said: () => ({ id, tokens, charged }),
  }
}

/** Reads an answer's chunks as they pass (`feed`), and what it said it used when it ends (`read`), by its wire's reader. */
export const usageReader = (wire: Wire = "chat-completions") => {
  const reading = Match.value(wire).pipe(Match.when("messages", messages), Match.when("responses", responses), Match.orElse(chatCompletions))
  const decoder = new TextDecoder()
  let pending = ""
  let streamed = false
  const lines = (final: boolean) => {
    const all = pending.split("\n")
    // A last line not yet ended waits for the next chunk; at the end it is read too.
    pending = ""
    if (!final) pending = Option.getOrElse(Option.fromUndefinedOr(all.pop()), () => "")
    for (const line of all) {
      if (!line.startsWith("data:")) continue
      streamed = true
      reading.take(line.slice("data:".length).trim())
    }
  }
  // A stream opens with a data line, or (Messages) with its event's name before it.
  const framed = () => streamed || pending.startsWith("data:") || pending.startsWith("event:")
  return {
    feed: (chunk: Uint8Array) => {
      pending += decoder.decode(chunk, { stream: true })
      if (pending.length > BODY_LIMIT) pending = pending.slice(-BODY_LIMIT)
      if (framed()) lines(false)
    },
    read: (): WireUsage => {
      pending += decoder.decode()
      if (framed()) lines(true)
      else reading.take(pending)
      return reading.said()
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
