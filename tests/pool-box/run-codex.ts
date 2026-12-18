// Child process: the real SDK host and the real pool plugin on a scratch database, its spends kept in a scratch
// spends.db, against a fake ChatGPT backend on loopback (its usage meter, as tests/fake-chatgpt.ts serves it, and its
// Codex Responses route, each answering only the one login's bearer and account); nothing reaches chatgpt.com. One synthetic ChatGPT login, made at the run's start. A box grant of Codex is
// opened through the pool's own RPC over the endpoint's real ssh seams, with the fake `ssh` and `instabox` of
// tests/pool-box/ on PATH (the "box" is a scratch HOME on this machine). Then Responses requests go to the grant's home
// port, where the box's forward lands, with the token the box holds as its bearer, as a box's opencode sends them.
// First a local session's turn of the model over HTTP (its step is the count a box's must equal), then the box's: a
// streamed and a whole response each with the same usage, a stream the box aborts before its end, one the backend
// refuses (a 429, passed through), and then one the pool holds (its own 429 with a Retry-After, nothing sent): the
// refusal held the model on the only login.
// It writes what it saw to POOL_FIXTURE_RESULT; the test reads spends.db once the host has stopped.
import { testHostOptions } from "../../scripts/test-host.ts"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Config, Data, Effect, FileSystem, Match, Option, Path, Predicate, Result, Schema, Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { OpenCode as sdk } from "pool-fixture-sdk"
import { hangGuard } from "../hang-guard.ts"
import { COST, MODEL, REFUSE, SLOW, USAGE } from "./codex.ts"

const POOL = "dotfiles-opencode.pool"
const HAND = "dotfiles-opencode.pool-hand"
const BOX = "fixture-box"
const HOUR = 3_600_000
const DAY = 24 * HOUR
const ACCOUNT = "fixture-chatgpt-account"
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const Loads = Schema.Struct({ openai: Schema.Struct({ accounts: Schema.Array(Schema.Struct({ load: Schema.Finite })) }) })
/** The account load the pool's status line shows for OpenAI; NaN for a status that shows none. */
const load = (status: Schema.Json) => Option.match(Schema.decodeUnknownOption(Loads)(status), {
  onNone: () => Number.NaN,
  onSome: (read) => read.openai.accounts.reduce((total, each) => total + each.load, 0),
})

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
  readonly events: { readonly subscribe: (input: Schema.JsonObject) => Stream.Stream<unknown, Error> }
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

class FixtureFailure extends Data.TaggedError("FixtureFailure")<{ readonly message: string }> {}

const encoder = new TextEncoder()
const sse = (event: Schema.JsonObject) => encoder.encode(`event: ${String(event["type"])}\ndata: ${serialize(event)}\n\n`)
const Streamed = Schema.fromJsonString(Schema.Struct({ stream: Schema.optionalKey(Schema.Boolean) }))
/** What the fake answered a Responses request with: never a token. */
type Answered = { readonly status: number; readonly stream: boolean; readonly originator: string }

/** The fake backend's answer to a signed Responses request: a usage limit's 429, a stream it never ends, a whole response, or a stream that completes with the usage. */
const answerOf = (text: string, index: number) => {
  const id = `resp_fixture_${index}`
  const streamed = Option.exists(Schema.decodeUnknownOption(Streamed)(text), (read) => read.stream === true)
  if (text.includes(REFUSE))
    return { streamed, response: HttpServerResponse.text(serialize({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }), { status: 429, contentType: "application/json", headers: { "retry-after": "3600" } }) }
  const item = { type: "message", id: `msg_${index}`, status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }
  const opening: ReadonlyArray<Schema.JsonObject> = [
    { type: "response.created", response: { id, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
  ]
  const closing: ReadonlyArray<Schema.JsonObject> = [
    { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: "ok" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item], usage: USAGE } },
  ]
  // A slow answer sends its opening and then nothing more until the box goes: its usage never arrives.
  const rest = Match.value(text.includes(SLOW)).pipe(Match.when(true, () => Stream.never), Match.orElse(() => Stream.fromIterable(closing.map(sse))))
  if (!streamed) return { streamed, response: HttpServerResponse.text(serialize({ id, object: "response", status: "completed", output: [item], usage: USAGE }), { contentType: "application/json" }) }
  return { streamed, response: HttpServerResponse.stream(Stream.concat(Stream.fromIterable(opening.map(sse)), rest), { contentType: "text/event-stream" }) }
}

/**
 * One box request: its status, its retry-after, and how many data lines its body carried: all of it, or its first
 * `abortAfter` chunks, after which the box stops reading and the request is interrupted (the box's abort).
 */
const ask = (port: number, token: string, body: Schema.JsonObject, abortAfter: Option.Option<number>) =>
  Effect.scoped(Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.post(`http://127.0.0.1:${port}/v1/responses`).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${token}`, "x-opencode-session": "ses_box_own_session" }),
      HttpClientRequest.bodyText(serialize(body), "application/json"),
    ))
    const read = Option.match(abortAfter, { onNone: () => response.stream, onSome: (chunks) => Stream.take(response.stream, chunks) })
    const text = yield* read.pipe(Stream.decodeText(), Stream.mkString, Effect.orElseSucceed(() => ""))
    return {
      status: response.status,
      retryAfter: Option.getOrNull(Option.fromUndefinedOr(response.headers["retry-after"])),
      dataLines: text.split("\n").filter((line) => line.startsWith("data: {")).length,
      completed: text.split("\n").filter((line) => line.startsWith("data: {\"type\":\"response.completed\"")).length,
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
  const access = `synthetic-access-${began.toString(36)}`
  const answered: Array<Answered> = []
  const seconds = (at: number) => Math.round(at / 1000)
  const window = (length: number, resetAt: number) => ({ used_percent: 10, limit_window_seconds: length, reset_at: seconds(resetAt) })
  const backend = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const header = (name: string) => Option.getOrElse(Option.fromUndefinedOr(request.headers[name]), () => "")
    // Only the one login, signed as the pool signs it: its bearer and its account.
    if (header("authorization") !== `Bearer ${access}` || header("chatgpt-account-id") !== ACCOUNT) return HttpServerResponse.text("unauthorized", { status: 401 })
    if (request.url.startsWith("/backend-api/wham/usage"))
      return HttpServerResponse.text(serialize({
        plan_type: "pro",
        rate_limit: { allowed: true, limit_reached: false, primary_window: window(18_000, began + 3 * HOUR), secondary_window: window(604_800, began + 3 * DAY) },
        rate_limit_reset_credits: { available_count: 0 },
      }), { contentType: "application/json" })
    if (!request.url.startsWith("/backend-api/codex/responses")) return HttpServerResponse.text("not found", { status: 404 })
    const { streamed, response } = answerOf(yield* request.text, answered.length + 1)
    answered.push({ status: response.status, stream: streamed, originator: header("originator") })
    return response
  }).pipe(Effect.orDie)
  yield* HttpServer.serveEffect(backend)
  const origin = HttpServer.formatAddress((yield* HttpServer.HttpServer).address)
  const codex = `${origin}/backend-api/codex`
  const warnings: Array<string> = []
  const outcome = yield* Effect.scoped(Effect.gen(function* () {
    const client = yield* host.create(testHostOptions({
      database: { path: path.join(directory, "fixture.db") }, models: { fetch: false }, events: { persist: true },
      log: { level: "warn", emit: (entry: { readonly message: string }) => { warnings.push(entry.message) } },
      plugins: [],
      config: { directory, project: false, content: serialize({
        model: `${MODEL.providerID}/${MODEL.id}`,
        providers: { openai: {
          package: "@opencode/ai/providers/openai", settings: { baseURL: codex, transport: "http" },
          models: { [MODEL.id]: { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 }, cost: COST } },
        } },
        enabled_providers: ["openai"],
        plugins: [{ package: pool, options: {
          providers: {}, paced: { openai: "openai" }, sweepMinutes: 0, resets: false,
          usageURL: `${origin}/backend-api/wham/usage`,
          boxUpstreams: { openai: codex },
          limitsFile: path.join(base, "limits.json"),
        } }],
      }) },
    }))
    // The login goes in through the host's own credential API, as a sign-in leaves it; its token is drawn now.
    yield* client.credential.create({ integrationID: "openai", activate: true, value: {
      type: "oauth", methodID: "synthetic-fixture", refresh: "synthetic-refresh", access, expires: (yield* Clock.currentTimeMillis) + 8 * HOUR,
      metadata: { accountID: ACCOUNT },
    } })
    const session = yield* client.session.create({ location: { directory }, model: MODEL, title: "Home worker" })
    // The box's home session is another, which never runs a local turn: the box's steps are its only ones.
    const boxSession = yield* client.session.create({ location: { directory }, model: MODEL, title: "Box home" })
    const call = (rpcID: string, method: string, input: Schema.JsonObject) => client.rpc.call({ rpcID, method, input, location: { directory } }).pipe(
      Effect.map((reply) => Option.getOrNull(Option.orElse(Option.fromUndefinedOr(reply.output), () => Option.fromUndefinedOr(reply.data)))),
    )
    const status = call(POOL, "status", {})
    const ended = (sessionID: string) => client.experimental.session.log({ sessionID, follow: true }).pipe(
      Stream.filterMap((value) => Result.fromOption(typeOf(value), () => "not an event")),
      Stream.filter(closeOf),
      Stream.runHead,
      Effect.timeout(hangGuard("local-fixture")),
    )
    /**
     * `read` now and again on each change it can see, until `ok` holds of an answer: each event of the host (a
     * location's plugins loading among them) and each file written under the scratch base (the pool's spends, kept as it
     * counts a step). No timer reads it. A read that fails is read again on the next change.
     */
    const onChanges = <A,>(read: Effect.Effect<A, Error>, ok: (value: A) => boolean, what: string) =>
      Stream.mergeAll([Stream.make("now"), Stream.map(client.events.subscribe({}), () => "event"), Stream.map(fs.watch(base, { recursive: true }), () => "file")], { concurrency: 3 }).pipe(
        Stream.mapEffect(() => Effect.option(read)),
        Stream.filterMap((answer) => Result.fromOption(Option.filter(answer, ok), () => "not yet")),
        Stream.runHead,
        Effect.flatMap((answer) => Effect.mapError(Effect.fromOption(answer), () => new FixtureFailure({ message: `${what}: the changes ended first` }))),
        Effect.timeout(hangGuard("local-fixture")),
      )
    // The location's plugins load as it is first used: the pool's RPC answers once they have.
    const start = yield* onChanges(status, (now) => !Number.isNaN(load(now)), "the pool's status")
    const opened = yield* call(HAND, "boxOpen", { box: BOX, session: boxSession.id, providers: ["openai"] })
    const port = yield* Schema.decodeUnknownEffect(Schema.Struct({ homePort: Schema.Finite }))(opened).pipe(
      Effect.mapError(() => new FixtureFailure({ message: `the box was not opened: ${serialize(opened)}` })),
      Effect.map((read) => read.homePort),
    )
    const token = (yield* fs.readFileString(path.join(boxHome, ".config/opencode-box/token"))).trim()
    // As the box's @ai-sdk/openai asks: an output limit the home drops, as a local request never carries one.
    const request = (text: string, stream: boolean): Schema.JsonObject => ({
      model: MODEL.id, stream, store: false, max_output_tokens: 16_000,
      input: [{ role: "developer", content: "You are opencode." }, { role: "user", content: [{ type: "input_text", text }] }],
    })
    yield* client.session.prompt({ sessionID: session.id, text: "say ok" })
    const local = yield* ended(session.id)
    // The host tells the pool of the step's end by its event, after the turn ends: the read waits until the load moved,
    // so a step counted late is not read as the box's.
    const afterLocal = yield* onChanges(status, (now) => load(now) !== load(start), "the local step's count")
    const streamed = yield* ask(port, token, request("say ok", true), Option.none())
    const afterBox = yield* status
    const whole = yield* ask(port, token, request("say ok", false), Option.none())
    const aborted = yield* ask(port, token, request(SLOW, true), Option.some(1))
    // The backend refuses one on a limit the pool's reading had not seen: its 429 reaches the box, and no spend is kept.
    const refused = yield* ask(port, token, request(REFUSE, true), Option.none())
    // The refusal holds the model on the only login: the next request is held by the pool (its 429 and when to come back), nothing sent.
    const held = yield* ask(port, token, request("say ok", true), Option.none())
    const after = yield* status
    const closed = yield* call(HAND, "boxClose", { box: BOX })
    return { local: Option.getOrNull(local), opened, held, streamed, whole, aborted, refused, start, afterLocal, afterBox, after, closed }
  }))
  return { ...outcome, warnings, received: answered }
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
