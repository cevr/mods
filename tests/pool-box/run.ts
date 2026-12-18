// Child process: the real SDK host and the real pool plugin on a scratch database, its spends kept in a scratch
// spends.db, and a fake OpenCode Go (usage meters and the chat endpoint) on one loopback port; nothing reaches
// opencode.ai. A box grant is opened through the pool's own RPC over the endpoint's real ssh seams, with the fake
// `ssh` and `instabox` of tests/pool-box/ on PATH (the "box" is a scratch HOME on this machine). Then requests go
// to the grant's home port, where the box's forward lands, with the token the box holds, as a box's opencode sends them.
// The key's rolling window is rate-limited from the start: a local session's turn is held, and so is the box's first
// request (the pool's 429 with a Retry-After, nothing sent). The local turn goes out by itself once the window resets
// and ends (its step is the count a box's must equal). Then the box's: a streamed and a non-streamed completion each
// with a usage block, a stream the box aborts before its usage, and one the provider refuses (its 429 passed through).
// It writes what it saw to POOL_FIXTURE_RESULT; the test reads spends.db once the host has stopped.
import { testHostOptions } from "../../scripts/test-host.ts"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Clock, Config, Data, Effect, FileSystem, Match, Option, Path, Predicate, Result, Schema, Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { OpenCode as sdk } from "pool-fixture-sdk"
import { hangGuard } from "../hang-guard.ts"
import { make as fakeGo, meter, SYNTHETIC_KEY, USAGE_PATH } from "../fake-go.ts"

const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const POOL = "dotfiles-opencode.pool"
const HAND = "dotfiles-opencode.pool-hand"
const BOX = "fixture-box"
const KEY = SYNTHETIC_KEY
/** How long the rolling window stays rate-limited from the fixture's start. */
const LIMITED_MS = 4_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** What the fake provider reports for each completion: 120 prompt tokens, 20 of them read from its cache, 30 out. */
export const USAGE = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } }
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const RpcOutput = Schema.Struct({ output: Schema.optionalKey(Schema.Json), data: Schema.optionalKey(Schema.Json) })
const LogEvent = Schema.Struct({ type: Schema.String })
const wrappedOf = Schema.decodeUnknownOption(Schema.Struct({ event: LogEvent }))
const bareOf = Schema.decodeUnknownOption(LogEvent)
/** A log frame's event type, whether the frame wraps its event or is it. */
const typeOf = (value: Schema.Json) => Option.orElse(Option.map(wrappedOf(value), (frame) => frame.event.type), () => Option.map(bareOf(value), (event) => event.type))
const closeOf = (type: string) => type === "session.execution.failed" || type === "session.execution.succeeded"
interface Client {
  readonly session: {
    readonly create: (input: Schema.JsonObject) => Effect.Effect<{ readonly id: string }, Error>
    readonly prompt: (input: Schema.JsonObject) => Effect.Effect<unknown, Error>
  }
  readonly experimental: { readonly session: { readonly log: (input: Schema.JsonObject) => Stream.Stream<Schema.Json, Error> } }
  readonly credential: { readonly create: (input: Schema.JsonObject) => Effect.Effect<{ readonly id: string }, Error> }
  readonly rpc: { readonly call: (input: Schema.JsonObject) => Effect.Effect<typeof RpcOutput.Type, Error> }
}
interface Configured {
  readonly database: { readonly path: string }
  readonly models: { readonly fetch: boolean }
  readonly events: { readonly persist: boolean }
  readonly log: { readonly level: string; readonly emit: (entry: { readonly message: string }) => void }
  readonly plugins: ReadonlyArray<never>
  readonly config: { readonly directory: string; readonly project: boolean; readonly content: string }
}
interface Sdk { readonly create: (options: Configured) => Effect.Effect<Client, Error, Scope.Scope> }
const Sdk = Schema.declare((value): value is Sdk => Predicate.hasProperty(value, "create") && Predicate.isFunction(value.create))

const chunk = (id: string, delta: Schema.JsonObject, suffix: Schema.JsonObject) => ({
  id, object: "chat.completion.chunk", created: 1, model: MODEL.id, choices: [{ index: 0, delta, ...suffix }],
})
const Asked = Schema.fromJsonString(Schema.Struct({ stream: Schema.optionalKey(Schema.Boolean), messages: Schema.Array(Schema.Struct({ content: Schema.String })) }))

class FixtureFailure extends Data.TaggedError("FixtureFailure")<{ readonly message: string }> {}

/**
 * One box request: its status, its retry-after, and how many data lines its body carried: all of it, or its first
 * `abortAfter` chunks, after which the box stops reading and the request is interrupted (the box's abort).
 */
const ask = (port: number, token: string, body: Schema.JsonObject, abortAfter: Option.Option<number>) =>
  Effect.scoped(Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.post(`http://127.0.0.1:${port}/v1/chat/completions`).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${token}`, "x-opencode-session": "ses_box_own_session" }),
      HttpClientRequest.bodyText(serialize(body), "application/json"),
    ))
    const read = Option.match(abortAfter, { onNone: () => response.stream, onSome: (chunks) => Stream.take(response.stream, chunks) })
    const text = yield* read.pipe(Stream.decodeText(), Stream.mkString, Effect.orElseSucceed(() => ""))
    return {
      status: response.status,
      retryAfter: Option.getOrNull(Option.fromUndefinedOr(response.headers["retry-after"])),
      dataLines: text.split("\n").filter((line) => line.startsWith("data: {")).length,
      json: text.startsWith("{"),
    }
  })).pipe(Effect.provide(FetchHttpClient.layer))


const run = (base: string, pool: string, host: Sdk) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const boxHome = yield* Config.String("POOL_BOX_HOME")
  const directory = path.join(base, "project")
  yield* fs.makeDirectory(directory)
  const began = yield* Clock.currentTimeMillis
  const reopenAt = began + LIMITED_MS
  const go = fakeGo()
  const meters = (now: number) => ({
    rolling: Match.value(now >= reopenAt).pipe(
      Match.when(true, () => meter(1, now + 5 * HOUR)),
      Match.orElse(() => ({ status: "rate-limited" as const, percent: 100, resetsAt: reopenAt })),
    ),
    weekly: meter(10, began + 3 * DAY),
    monthly: meter(5, began + 20 * DAY),
  })
  const upstream: Array<{ readonly stream: boolean; readonly session: string }> = []
  const provider = { refusing: false }
  const answer = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const now = yield* Clock.currentTimeMillis
    const authorization = Option.getOrElse(Option.fromUndefinedOr(request.headers["authorization"]), () => "")
    if (request.url.startsWith(USAGE_PATH)) {
      go.accounts.set(KEY, meters(now))
      return HttpServerResponse.fromWeb(yield* go.serve({ path: USAGE_PATH, method: request.method, authorization }, now))
    }
    if (authorization !== `Bearer ${KEY}`) return HttpServerResponse.text("not signed", { status: 401 })
    const asked = Schema.decodeUnknownSync(Asked)(yield* request.text)
    const streamed = asked.stream === true
    upstream.push({ stream: streamed, session: Option.getOrElse(Option.fromUndefinedOr(request.headers["x-opencode-session"]), () => "") })
    // The provider refuses past a limit, as Go does with Extra Usage off: the pool holds the account on it.
    if (provider.refusing) return yield* HttpServerResponse.json({ error: { type: "rate_limit_error", message: "synthetic Go limit" } }, { status: 429 })
    const id = `chatcmpl_box_${upstream.length}`
    if (!streamed) return HttpServerResponse.text(serialize({
      id, object: "chat.completion", created: 1, model: MODEL.id,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: USAGE,
    }), { contentType: "application/json" })
    const line = (event: Schema.Json) => new TextEncoder().encode(`data: ${serialize(event)}\n\n`)
    const opening = [chunk(id, { role: "assistant", content: "" }, {}), chunk(id, { content: "ok " }, {})]
    // A slow answer sends its opening and then nothing more until the box goes: its usage never arrives.
    const rest = Match.value(asked.messages.some((message) => message.content === "slow")).pipe(
      Match.when(true, () => Stream.never),
      Match.orElse(() => Stream.make(line({ ...chunk(id, {}, { finish_reason: "stop" }), usage: USAGE }), new TextEncoder().encode("data: [DONE]\n\n"))),
    )
    return HttpServerResponse.stream(Stream.concat(Stream.fromIterable(opening.map(line)), rest), { contentType: "text/event-stream" })
  })
  yield* HttpServer.serveEffect(answer)
  const origin = HttpServer.formatAddress((yield* HttpServer.HttpServer).address)
  const warnings: Array<string> = []
  const outcome = yield* Effect.scoped(Effect.gen(function* () {
    const client = yield* host.create(testHostOptions({
      database: { path: path.join(directory, "fixture.db") }, models: { fetch: false }, events: { persist: true },
      log: { level: "warn", emit: (entry: { readonly message: string }) => { warnings.push(entry.message) } },
      plugins: [],
      config: { directory, project: false, content: serialize({
        model: `${MODEL.providerID}/${MODEL.id}`,
        providers: { "opencode-go": {
          package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: `${origin}/zen/go/v1`, transport: "http" },
          models: { [MODEL.id]: { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } } },
        } },
        enabled_providers: ["opencode-go"],
        plugins: [{ package: pool, options: {
          providers: {}, paced: { "opencode-go": "opencode-go" }, sweepMinutes: 0, resets: false,
          usageURLs: { "opencode-go": `${origin}${USAGE_PATH}` },
          boxUpstreams: { "opencode-go": `${origin}/zen/go/v1` },
          limitsFile: path.join(base, "limits.json"),
        } }],
      }) },
    }))
    yield* client.credential.create({ integrationID: "opencode-go", activate: true, value: { type: "key", key: KEY } })
    const session = yield* client.session.create({ location: { directory }, model: MODEL, title: "Home worker" })
    const call = (rpcID: string, method: string, input: Schema.JsonObject) => client.rpc.call({ rpcID, method, input, location: { directory } }).pipe(
      Effect.map((reply) => Option.getOrNull(Option.orElse(Option.fromUndefinedOr(reply.output), () => Option.fromUndefinedOr(reply.data)))),
    )
    // A local turn on the same model, held while the window is spent.
    yield* client.session.prompt({ sessionID: session.id, text: "say ok" })
    const opened = yield* call(HAND, "boxOpen", { box: BOX, session: session.id })
    const port = yield* Schema.decodeUnknownEffect(Schema.Struct({ homePort: Schema.Finite }))(opened).pipe(
      Effect.mapError(() => new FixtureFailure({ message: `the box was not opened: ${serialize(opened)}` })),
      Effect.map((read) => read.homePort),
    )
    const token = (yield* fs.readFileString(path.join(boxHome, ".config/opencode-box/token"))).trim()
    const message = (content: string, stream: boolean): Schema.JsonObject => ({ model: MODEL.id, stream, messages: [{ role: "user", content }] })
    const sentBeforeHeld = upstream.length
    const held = yield* ask(port, token, message("say ok", true), Option.none())
    const sentAfterHeld = upstream.length
    // The local turn goes out once the window resets, and ends.
    const local = yield* client.experimental.session.log({ sessionID: session.id, follow: true }).pipe(
      Stream.filterMap((value) => Result.fromOption(typeOf(value), () => "not an event")),
      Stream.filter(closeOf),
      Stream.runHead,
      Effect.timeout(hangGuard("local-fixture")),
    )
    const before = yield* call(POOL, "status", {})
    const streamed = yield* ask(port, token, message("say ok", true), Option.none())
    const whole = yield* ask(port, token, message("say ok", false), Option.none())
    const aborted = yield* ask(port, token, message("slow", true), Option.some(1))
    const after = yield* call(POOL, "status", {})
    // The provider refuses one (a limit the pool's reading had not seen): its 429 reaches the box, and no spend is kept.
    provider.refusing = true
    const refused = yield* ask(port, token, message("say ok", true), Option.none())
    const closed = yield* call(HAND, "boxClose", { box: BOX })
    return { local: Option.getOrNull(local), opened, held, sentBeforeHeld, sentAfterHeld, streamed, whole, aborted, refused, before, after, closed }
  }))
  return { ...outcome, upstream, warnings }
})

const main = Effect.gen(function* () {
  const base = yield* Config.String("POOL_FIXTURE_BASE")
  const pool = yield* Config.String("POOL_FIXTURE_PLUGIN")
  const host = yield* Schema.decodeUnknownEffect(Sdk)(sdk)
  const result = yield* run(base, pool, host).pipe(Effect.scoped)
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(yield* Config.String("POOL_FIXTURE_RESULT"), serialize(result))
})
BunRuntime.runMain(main.pipe(Effect.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })), Effect.provide(BunServices.layer)))
