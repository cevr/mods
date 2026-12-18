// Child process: the real SDK host and the real pool plugin on a scratch database, its spends kept in a scratch
// spends.db, and a fake OpenCode Go (usage meters and the chat endpoint) on one loopback port; nothing reaches
// opencode.ai. A box grant is opened through the pool's own RPC over the endpoint's real ssh seams, with the fake
// `ssh` and `instabox` of tests/pool-box/ on PATH (the "box" is a scratch HOME on this machine). Then requests go
// to the box's port as a box's opencode sends them: one while the key's rolling window is rate-limited (held), then a
// streamed and a non-streamed completion each with a usage block, and a stream the box aborts. It writes what it saw
// to POOL_FIXTURE_RESULT; the test reads spends.db once the host has stopped.
import { testHostOptions } from "../../scripts/test-host.ts"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Clock, Config, Effect, FileSystem, Match, Option, Path, Predicate, Schedule, Schema, Scope, Stream } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { OpenCode as sdk } from "pool-fixture-sdk"
import { make as fakeGo, meter, SYNTHETIC_KEY, USAGE_PATH } from "../fake-go.ts"

const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const POOL = "dotfiles-opencode.pool"
const HAND = "dotfiles-opencode.pool-hand"
const BOX = "fixture-box"
const KEY = SYNTHETIC_KEY
/** How long the rolling window stays rate-limited from the fixture's start. */
const LIMITED_MS = 5_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** What the fake provider reports for each completion: 120 prompt tokens, 20 of them read from its cache, 30 out. */
export const USAGE = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } }
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const RpcOutput = Schema.Struct({ output: Schema.optionalKey(Schema.Json), data: Schema.optionalKey(Schema.Json) })
interface Client {
  readonly session: { readonly create: (input: Schema.JsonObject) => Effect.Effect<{ readonly id: string }, Error> }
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

/** One box request: its status, its retry-after, and how many data lines its body carried (all of it, or until aborted). */
const ask = (port: number, token: string, body: Schema.JsonObject, abortAfter: Option.Option<number>) =>
  Effect.promise(async () => {
    const controller = new AbortController()
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST", body: serialize(body), signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-opencode-session": "ses_box_own_session" },
    })
    const reader = response.body?.getReader()
    let text = ""
    let reads = 0
    for (;;) {
      if (reader === undefined) break
      if (Option.isSome(abortAfter) && reads >= abortAfter.value) { controller.abort(); break }
      const next = await reader.read().catch(() => ({ done: true, value: undefined }))
      if (next.done) break
      reads += 1
      text += new TextDecoder().decode(next.value)
    }
    return { status: response.status, retryAfter: response.headers.get("retry-after"), dataLines: text.split("\n").filter((line) => line.startsWith("data: {")).length, json: text.startsWith("{") }
  })

const run = (base: string, pool: string, host: Sdk) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const boxHome = yield* Config.String("POOL_BOX_HOME")
  const boxPort = Number(yield* Config.String("POOL_BOX_PORT"))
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
  const answer = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const now = yield* Clock.currentTimeMillis
    const authorization = Option.getOrElse(Option.fromUndefinedOr(request.headers["authorization"]), () => "")
    if (request.url.startsWith(USAGE_PATH)) {
      go.accounts.set(KEY, meters(now))
      return HttpServerResponse.fromWeb(yield* go.serve({ path: USAGE_PATH, method: request.method, authorization }, now))
    }
    if (authorization !== `Bearer ${KEY}`) return HttpServerResponse.text("not signed", { status: 401 })
    // The provider refuses past a limit, as Go does with Extra Usage off: a request the pool let through then counts no spend.
    if (now < reopenAt) return yield* HttpServerResponse.json({ error: { type: "rate_limit_error", message: "synthetic Go limit" } }, { status: 429 })
    const asked = Schema.decodeUnknownSync(Asked)(yield* request.text)
    const streamed = asked.stream === true
    upstream.push({ stream: streamed, session: Option.getOrElse(Option.fromUndefinedOr(request.headers["x-opencode-session"]), () => "") })
    const id = `chatcmpl_box_${upstream.length}`
    if (!streamed) return HttpServerResponse.text(serialize({
      id, object: "chat.completion", created: 1, model: MODEL.id,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: USAGE,
    }), { contentType: "application/json" })
    const slow = asked.messages.some((message) => message.content === "slow")
    const events = [chunk(id, { role: "assistant", content: "" }, {}), ...Array.from({ length: 5 }, () => chunk(id, { content: "ok " }, {})), { ...chunk(id, {}, { finish_reason: "stop" }), usage: USAGE }]
    const lines = Stream.fromIterable(events).pipe(
      Stream.mapEffect((event) => Effect.as(Effect.sleep(slow ? "300 millis" : "1 millis"), new TextEncoder().encode(`data: ${serialize(event)}\n\n`))),
      Stream.concat(Stream.make(new TextEncoder().encode("data: [DONE]\n\n"))),
    )
    return HttpServerResponse.stream(lines, { contentType: "text/event-stream" })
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
    const session = yield* client.session.create({ location: { directory }, model: MODEL, title: "Box worker" })
    const call = (rpcID: string, method: string, input: Schema.JsonObject) => client.rpc.call({ rpcID, method, input, location: { directory } }).pipe(
      Effect.map((reply) => Option.getOrNull(Option.orElse(Option.fromUndefinedOr(reply.output), () => Option.fromUndefinedOr(reply.data)))),
    )
    // The pool's RPC is up once the plugin has loaded.
    yield* call(POOL, "status", {}).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced("250 millis") }))
    const opened = yield* call(HAND, "boxOpen", { box: BOX, session: session.id })
    const token = (yield* fs.readFileString(path.join(boxHome, ".config/opencode-box/token"))).trim()
    const message = (content: string, stream: boolean): Schema.JsonObject => ({ model: MODEL.id, stream, messages: [{ role: "user", content }] })
    const held = yield* ask(boxPort, token, message("say ok", true), Option.none())
    const before = yield* call(POOL, "status", {})
    yield* Effect.sleep(`${Math.max(0, reopenAt + 1_500 - (yield* Clock.currentTimeMillis))} millis`)
    const streamed = yield* ask(boxPort, token, message("say ok", true), Option.none())
    const whole = yield* ask(boxPort, token, message("say ok", false), Option.none())
    const aborted = yield* ask(boxPort, token, message("slow", true), Option.some(2))
    yield* Effect.sleep("2 seconds")
    const after = yield* call(POOL, "status", {})
    const closed = yield* call(HAND, "boxClose", { box: BOX })
    return { opened, held, streamed, whole, aborted, before, after, closed }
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
