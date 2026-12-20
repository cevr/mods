// The wires the live prove (cmd/pool/box-endpoint/prove.ts) holds the box endpoint to, in each provider's own words:
// its request as a stock box client sends it, the scratch home's config and login, and the Codex stub's answers.
// prove-host.fixture.ts runs one of them per process; the launcher reads only how many there are and the variables
// that point a home's auth plugins at the stubs.
import { Schema, Stream } from "effect"
import { HttpServerResponse } from "effect/http"

/** The words a box request carries for a stub to refuse it (a plan limit's 429). */
export const REFUSE = "prove: refuse"
/** The ChatGPT account the Codex stub serves. */
export const CODEX_ACCOUNT = "prove-chatgpt-account"
/** The variables that point a home's auth plugin at the stubs' loopback origin: read by the plugin at its start. */
export const STUB_ENDPOINT_ENVS: ReadonlyArray<string> = ["ANTHROPIC_BASE_URL"]
/** The auth plugin a wire's home loads beside the pool, from the repository's root. */
export const AUTH_PLUGIN = "cmd/anthropic-auth"
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** What a wire's host is configured with: the stubs' URLs, the scratch base. */
export interface Stubs {
  readonly origin: string
  readonly base: string
  readonly pool: string
  readonly auth: string
}

/** The wire a run proves: its provider, its request as a stock box client sends it, the end its stream marks, its home. */
export interface Wire {
  readonly name: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly path: string
  readonly keyHeader: string
  /** What the key header carries before the token: "Bearer " for an Authorization header. */
  readonly scheme: string
  readonly headers: ReadonlyArray<string>
  readonly body: (text: string) => string
  readonly ended: string
  /** The first item it proves: 1 for Anthropic, 3 (the Codex route) for Codex. */
  readonly item: string
  readonly content: (stubs: Stubs) => Schema.JsonObject
  readonly login: (access: string, refresh: string, expires: number) => Schema.JsonObject
}

export const ANTHROPIC: Wire = {
  name: "anthropic", model: { providerID: "anthropic", id: "claude-opus-4-8" }, path: "/messages", keyHeader: "x-api-key", scheme: "",
  headers: ["anthropic-version: 2023-06-01", "accept: text/event-stream"],
  body: (text) => serialize({ model: "claude-opus-4-8", max_tokens: 1024, stream: true, messages: [{ role: "user", content: text }] }),
  ended: "message_stop", item: "1",
  content: (stubs) => {
    const plugins: ReadonlyArray<Schema.JsonObject> = [
      { package: stubs.auth },
      { package: stubs.pool, options: { sweepMinutes: 0, resets: false, boxUpstreams: { anthropic: `${stubs.origin}/v1` }, limitsFile: `${stubs.base}/limits-anthropic.json` } },
    ]
    return { model: "anthropic/claude-opus-4-8", enabled_providers: ["anthropic"], plugins }
  },
  login: (access, refresh, expires) => ({ type: "oauth", methodID: "claude-max", refresh, access, expires }),
}
export const CODEX: Wire = {
  name: "codex", model: { providerID: "openai", id: "gpt-6.1-sol" }, path: "/responses", keyHeader: "authorization", scheme: "Bearer ",
  headers: ["accept: text/event-stream"],
  body: (text) => serialize({ model: "gpt-6.1-sol", stream: true, store: false, input: [{ role: "user", content: [{ type: "input_text", text }] }] }),
  ended: "response.completed", item: "3",
  content: (stubs) => ({
    model: "openai/gpt-6.1-sol", enabled_providers: ["openai"],
    providers: { openai: { package: "@opencode/ai/providers/openai", settings: { baseURL: `${stubs.origin}/backend-api/codex`, transport: "http" },
      models: { "gpt-6.1-sol": { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 }, cost: { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } } } } } },
    plugins: [{ package: stubs.pool, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0, resets: false, usageURL: `${stubs.origin}/backend-api/wham/usage`,
      boxUpstreams: { openai: `${stubs.origin}/backend-api/codex` }, limitsFile: `${stubs.base}/limits-codex.json` } }],
  }),
  login: (access, refresh, expires) => ({ type: "oauth", methodID: "synthetic-fixture", refresh, access, expires, metadata: { accountID: CODEX_ACCOUNT } }),
}

const encoder = new TextEncoder()
const sse = (event: Schema.JsonObject) => encoder.encode(`event: ${String(event["type"])}\ndata: ${serialize(event)}\n\n`)

/** The Codex stub's streamed answer: an opening, a delta and its completion with usage. */
export const codexStream = (index: number) => {
  const id = `resp_prove_${index}`
  const item = { type: "message", id: `msg_${index}`, status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }
  const events: ReadonlyArray<Schema.JsonObject> = [
    { type: "response.created", response: { id, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 130 } } },
  ]
  return HttpServerResponse.stream(Stream.fromIterable(events.map(sse)), { contentType: "text/event-stream" })
}
export const codexRefusal = () =>
  HttpServerResponse.text(serialize({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }), { status: 429, contentType: "application/json", headers: { "retry-after": "3600" } })


/** Every wire, in the order the launcher runs them. */
export const WIRES: ReadonlyArray<Wire> = [ANTHROPIC, CODEX]
