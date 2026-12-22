// Child process: the real SDK host and the real pool plugin on a scratch database, its spends kept in a scratch
// spends.db, and a fake OpenCode Go (usage meters and the chat endpoint) on one loopback port; nothing reaches
// opencode.ai. A box grant is opened through the pool's own RPC over the endpoint's real ssh seams, with the fake
// `ssh` and `instabox` of tests/pool-box/ on PATH (the "box" is a scratch HOME on this machine). Then requests go
// to the grant's home port, where the box's forward lands, with the token the box holds, as a box's opencode sends them.
// The box's home session is not the local turn's: its steps are the only ones it has, as on a server where a box works
// for a session that never ran a turn here. The key's rolling window is rate-limited from the start until the box's first request
// was answered (the clock is stopped till then): a local session's turn is held, and so is the box's first
// request (the pool's 429 with a Retry-After, nothing sent). The local turn goes out by itself once the window resets
// and ends (its step is the count a box's must equal). Then the box's: a streamed and a non-streamed completion each
// with a usage block, a stream the box aborts before its usage, and one the provider refuses (its 429 passed through).
// It writes what it saw to POOL_FIXTURE_RESULT; the test reads spends.db once the host has stopped.
import { testHostOptions } from "../../scripts/test-host.ts"
import { setSystemTime } from "bun:test"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Clock, Config, Data, Duration, Effect, FileSystem, Match, Option, Path, Predicate, Result, Schema, Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { OpenCode as sdk } from "pool-fixture-sdk"
import { hangGuard } from "../hang-guard.ts"
import { make as fakeGo, meter, SYNTHETIC_KEY, USAGE_PATH } from "../fake-go.ts"

const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const POOL = "dotfiles-opencode.pool"
const HAND = "dotfiles-opencode.pool-hand"
const BOX = "fixture-box"
const KEY = SYNTHETIC_KEY
/**
 * How far behind the real time this process's clock stands (`setSystemTime`) until the box's first request was answered:
 * the limited window resets at the real start, which the stopped clock never reaches, so no reader of it (the pool, the
 * host, the fake provider) sees the reset however slow the machine is. Setting the clock right is the reset. Timers keep
 * real time: a held turn's ends this long after it was held, asks again, and is held again while the clock stands.
 */
const LIMITED_MS = 4_000
const HOUR = 3_600_000
const Loads = Schema.Struct({ "opencode-go": Schema.Struct({ accounts: Schema.Array(Schema.Struct({ load: Schema.Finite })) }) })
/** The accounts' load a status shows, or NaN of an answer that is no status. */
const load = (status: Schema.Json) => Option.match(Schema.decodeUnknownOption(Loads)(status), {
  onNone: () => Number.NaN,
  onSome: (read) => read["opencode-go"].accounts.reduce((total, each) => total + each.load, 0),
})
const DAY = 24 * HOUR
/** What the fake provider reports for each completion: 120 prompt tokens, 20 of them read from its cache, 30 out. */
export const USAGE = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } }
/**
 * The pricings a step of the model can have, each the same for a local turn and the box's:
 * - catalog-zero: the catalog prices the model at 0 and the endpoint reports no charge;
 * - reported-zero: the catalog prices it (the built-in catalog's opencode-go deepseek-v4.1-flash row: input 0.15,
 *   cache read 0.003, output 0.6 USD per million) and the endpoint reports it charged 0, as a gateway billing a
 *   subscription may (OpenCode takes a reported charge over the catalog, a 0 included);
 * - priced: that catalog row, and no charge reported.
 */
const GO_FLASH = { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }
const PRICINGS = {
  "catalog-zero": { cost: { input: 0, output: 0, cache: { read: 0, write: 0 } }, charge: {} },
  "reported-zero": { cost: GO_FLASH, charge: { cost: 0 } },
  priced: { cost: GO_FLASH, charge: {} },
}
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
  readonly events: { readonly subscribe: (input: Schema.JsonObject) => Stream.Stream<Schema.Json, Error> }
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
  const pricingName = yield* Config.Literals(["catalog-zero", "reported-zero", "priced"], "POOL_BOX_PRICING")
  const pricing = PRICINGS[pricingName]
  const late = yield* Config.Finite("POOL_BOX_LATE_MS")
  // The usage every completion reports: the same for a local turn and the box's, with the pricing's charge if it reports one.
  const usage = { ...USAGE, ...pricing.charge }
  const directory = path.join(base, "project")
  yield* fs.makeDirectory(directory)
  // Another location on the same server, as the operator's status read goes to the installed service's resident one.
  const resident = path.join(base, "resident")
  yield* fs.makeDirectory(resident)
  const reopenAt = yield* Clock.currentTimeMillis
  const began = reopenAt - LIMITED_MS
  yield* Effect.acquireRelease(Effect.sync(() => setSystemTime(began)), () => Effect.sync(() => setSystemTime()))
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
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage,
    }), { contentType: "application/json" })
    const line = (event: Schema.Json) => new TextEncoder().encode(`data: ${serialize(event)}\n\n`)
    const opening = [chunk(id, { role: "assistant", content: "" }, {}), chunk(id, { content: "ok " }, {})]
    // A slow answer sends its opening and then nothing more until the box goes: its usage never arrives.
    const rest = Match.value(asked.messages.some((message) => message.content === "slow")).pipe(
      Match.when(true, () => Stream.never),
      Match.orElse(() => Stream.make(line({ ...chunk(id, {}, { finish_reason: "stop" }), usage }), new TextEncoder().encode("data: [DONE]\n\n"))),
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
          models: { [MODEL.id]: { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 }, cost: pricing.cost } },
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
    // The box's home session is another, which never runs a local turn: the box's steps are its only ones.
    const boxSession = yield* client.session.create({ location: { directory }, model: MODEL, title: "Box home" })
    // A turn at the resident location, which loads the pool's copy there (the installed service's resident location).
    const residentSession = yield* client.session.create({ location: { directory: resident }, model: MODEL, title: "Resident" })
    const callAt = (at: string) => (rpcID: string, method: string, input: Schema.JsonObject) => client.rpc.call({ rpcID, method, input, location: { directory: at } }).pipe(
      Effect.map((reply) => Option.getOrNull(Option.orElse(Option.fromUndefinedOr(reply.output), () => Option.fromUndefinedOr(reply.data)))),
    )
    const call = callAt(directory)
    /** The status line at both locations: where the work ran, and the resident one. */
    const statuses = Effect.all({ here: call(POOL, "status", {}), resident: callAt(resident)(POOL, "status", {}) })
    const ended = (sessionID: string) => client.experimental.session.log({ sessionID, follow: true }).pipe(
      Stream.filterMap((value) => Result.fromOption(typeOf(value), () => "not an event")),
      Stream.filter(closeOf),
      Stream.runHead,
      Effect.timeout(hangGuard("local-fixture")),
    )
    /**
     * `statuses` now and again on each change it can see, until `counted` holds of them: each event of the host and each
     * file written under the scratch base (the pool's records, kept as it counts a step). No timer reads them. The host
     * tells the pool of a local step's end by its event, after the turn ends, so a step counted late is not read as a
     * later one's. A step that costs 0 moves no load: nothing to wait for.
     */
    const statusesOnce = (counted: (now: { readonly here: Schema.Json; readonly resident: Schema.Json }) => boolean, what: string) =>
      Stream.mergeAll([Stream.make("now"), Stream.map(client.events.subscribe({}), () => "event"), Stream.map(fs.watch(base, { recursive: true }), () => "file")], { concurrency: 3 }).pipe(
        Stream.mapEffect(() => Effect.option(statuses)),
        Stream.filterMap((answer) => Result.fromOption(Option.filter(answer, (now) => pricingName !== "priced" || counted(now)), () => "not yet")),
        Stream.runHead,
        Effect.flatMap((answer) => Effect.mapError(Effect.fromOption(answer), () => new FixtureFailure({ message: `${what}: the changes ended first` }))),
        Effect.timeout(hangGuard("local-fixture")),
      )
    // The resident turn, held while the window is spent.
    yield* client.session.prompt({ sessionID: residentSession.id, text: "say ok" })
    const opened = yield* call(HAND, "boxOpen", { box: BOX, session: boxSession.id })
    const port = yield* Schema.decodeUnknownEffect(Schema.Struct({ homePort: Schema.Finite }))(opened).pipe(
      Effect.mapError(() => new FixtureFailure({ message: `the box was not opened: ${serialize(opened)}` })),
      Effect.map((read) => read.homePort),
    )
    const token = (yield* fs.readFileString(path.join(boxHome, ".config/opencode-box/token"))).trim()
    const message = (content: string, stream: boolean): Schema.JsonObject => ({ model: MODEL.id, stream, messages: [{ role: "user", content }] })
    // A slow host's box sends its first request late: `late` ms on, or when the held turn went out, were the window to reset.
    yield* Effect.timeoutOption(ended(residentSession.id), Duration.millis(late))
    const sentBeforeHeld = upstream.length
    const held = yield* ask(port, token, message("say ok", true), Option.none())
    const sentAfterHeld = upstream.length
    // The box's request was answered: only now does the window reset. The resident turn goes out then, and ends.
    yield* Effect.sync(() => setSystemTime())
    const residentTurn = yield* ended(residentSession.id)
    // The operator's status line, read as the verifier reads it (the pool's status RPC, the account's load), at the
    // resident location and where the work runs; then one local turn, and one box completion, of the same model.
    const start = yield* statusesOnce((now) => load(now.resident) > 0, "the resident step's count")
    yield* client.session.prompt({ sessionID: session.id, text: "say ok" })
    const local = yield* ended(session.id)
    const afterLocal = yield* statusesOnce((now) => load(now.here) > load(start.here), "the local step's count")
    const streamed = yield* ask(port, token, message("say ok", true), Option.none())
    const afterBox = yield* statuses
    const whole = yield* ask(port, token, message("say ok", false), Option.none())
    const aborted = yield* ask(port, token, message("slow", true), Option.some(1))
    const after = yield* call(POOL, "status", {})
    // The provider refuses one (a limit the pool's reading had not seen): its 429 reaches the box, and no spend is kept.
    provider.refusing = true
    const refused = yield* ask(port, token, message("say ok", true), Option.none())
    const closed = yield* call(HAND, "boxClose", { box: BOX })
    return { residentTurn: Option.getOrNull(residentTurn), local: Option.getOrNull(local), opened, held, sentBeforeHeld, sentAfterHeld, streamed, whole, aborted, refused, start, afterLocal, afterBox, after, closed }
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
