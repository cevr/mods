// The live prove's home (cmd/pool/box-endpoint/prove.ts runs it, once per wire, with scratch HOME and XDG dirs): the
// fork's SDK host with the real pool plugin (and, for Anthropic, the real Anthropic auth plugin) on a scratch database,
// one fake login whose tokens carry the prove's marker, and upstream stubs on one loopback port the launcher chose
// (PROVE_STUB_PORT, where ANTHROPIC_BASE_URL points): the Codex Responses backend and its usage meter (as
// tests/pool-box/run-codex.ts serves them), and every other path forwarded to the sims' fake Anthropic
// (tests/fake-anthropic.ts). Nothing reaches a provider. The pool's own RPC opens grants for two real boxes over the
// endpoint's real ssh seams (instabox and OpenSSH), and every request is made INSIDE a box by curl through its real
// reverse forward. It prints one JSON line per checked item.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Config, Console, Data, Effect, FileSystem, Layer, Match, Option, Path, Predicate, Result, Schema, type Scope, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { OpenCode as sdk } from "pool-fixture-sdk"
import { CONFIG_FILE, TOKEN_FILE } from "@dotfiles/opencode-box/endpoint"
import { testHostOptions } from "../../../scripts/test-host.ts"
import { randomToken, startFakeAnthropic, type FakeAnthropic } from "../../../tests/fake-anthropic.ts"
import { bodyOf, boxAsk, type Checked, headerOf, type Key, leakScan, leaksOf, MARKER, readSeen, type Seen, shownOf, statusOf } from "./prove-read.ts"
import { sshSeams, type SshSeams } from "./ssh.ts"

const POOL = "dotfiles-opencode.pool"
const HAND = "dotfiles-opencode.pool-hand"
const HOUR = 3_600_000
const REFUSE = "prove: refuse"
const CODEX_ACCOUNT = "prove-chatgpt-account"
const BOX_TOKEN = /^bxt_[0-9a-f]{48}$/
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const asText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

class ProveFailed extends Data.TaggedError("ProveFailed")<{ readonly message: string }> {}

interface Client {
  readonly session: { readonly create: (input: Schema.JsonObject) => Effect.Effect<{ readonly id: string }, Error> }
  readonly events: { readonly subscribe: (input: Schema.JsonObject) => Stream.Stream<unknown, Error> }
  readonly credential: { readonly create: (input: Schema.JsonObject) => Effect.Effect<{ readonly id: string }, Error> }
  readonly rpc: { readonly call: (input: Schema.JsonObject) => Effect.Effect<{ readonly output?: Schema.Json; readonly data?: Schema.Json }, Error> }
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
const Opened = Schema.Struct({ ok: Schema.Literal(true), homePort: Schema.Finite, boxPort: Schema.Finite, baseURL: Schema.String })
type Opened = typeof Opened.Type
const Loads = Schema.Record(Schema.String, Schema.Struct({ accounts: Schema.Array(Schema.Struct({ load: Schema.Finite })) }))
const BoxConfig = Schema.fromJsonString(Schema.Struct({
  provider: Schema.Record(Schema.String, Schema.Struct({
    options: Schema.Struct({ baseURL: Schema.String, apiKey: Schema.String }),
    models: Schema.Record(Schema.String, Schema.Struct({ name: Schema.String })),
  })),
}))
type BoxConfig = typeof BoxConfig.Type

/** What a wire's host is configured with: the stubs' URLs, the scratch base. */
interface Stubs {
  readonly origin: string
  readonly base: string
  readonly pool: string
  readonly auth: string
}

/** The wire a run proves: its provider, its request as a stock box client sends it, the end its stream marks, its home. */
interface Wire {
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

const ANTHROPIC: Wire = {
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
const CODEX: Wire = {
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
const codexStream = (index: number) => {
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
const codexRefusal = () =>
  HttpServerResponse.text(serialize({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }), { status: 429, contentType: "application/json", headers: { "retry-after": "3600" } })

const HOP = new Set(["host", "content-length", "transfer-encoding", "connection", "content-encoding"])
const kept = (headers: Readonly<Record<string, string>>) => Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP.has(name.toLowerCase())))

/** The stubs on the launcher's port: Codex's backend and meter for the one login, and Anthropic's fake behind a forward. */
const serveStubs = (anthropic: FakeAnthropic, access: string, codexSeen: Array<number>, began: number) => {
  const window = (length: number, at: number) => ({ used_percent: 10, limit_window_seconds: length, reset_at: Math.round(at / 1000) })
  const codex = (request: HttpServerRequest.HttpServerRequest) => Effect.gen(function* () {
    const header = (name: string) => Option.getOrElse(Option.fromUndefinedOr(request.headers[name]), () => "")
    if (header("authorization") !== `Bearer ${access}` || header("chatgpt-account-id") !== CODEX_ACCOUNT) return HttpServerResponse.text("unauthorized", { status: 401 })
    if (request.url.startsWith("/backend-api/wham/usage"))
      return HttpServerResponse.text(serialize({ plan_type: "pro", rate_limit: { allowed: true, limit_reached: false, primary_window: window(18_000, began + 3 * HOUR), secondary_window: window(604_800, began + 72 * HOUR) }, rate_limit_reset_credits: { available_count: 0 } }), { contentType: "application/json" })
    if (!request.url.startsWith("/backend-api/codex/responses")) return HttpServerResponse.text("not found", { status: 404 })
    codexSeen.push(codexSeen.length + 1)
    const text = yield* request.text
    return Match.value(text.includes(REFUSE)).pipe(Match.when(true, codexRefusal), Match.orElse(() => codexStream(codexSeen.length)))
  })
  const forward = (request: HttpServerRequest.HttpServerRequest) => Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const body = new Uint8Array(yield* request.arrayBuffer)
    const target = `${anthropic.url}${request.url}`
    const outgoing = Match.value(request.method).pipe(
      Match.when("GET", () => HttpClientRequest.get(target)),
      Match.orElse(() => HttpClientRequest.post(target).pipe(
        HttpClientRequest.bodyUint8Array(body, Option.getOrElse(Option.fromUndefinedOr(request.headers["content-type"]), () => "application/json")),
      )),
    )
    const answered = yield* client.execute(HttpClientRequest.setHeaders(outgoing, kept(request.headers)))
    return HttpServerResponse.stream(answered.stream, { status: answered.status, headers: kept(answered.headers) })
  })
  return HttpServer.serveEffect(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    return yield* Match.value(request.url.startsWith("/backend-api/")).pipe(Match.when(true, () => codex(request)), Match.orElse(() => forward(request)))
  }).pipe(Effect.orDie))
}

/** One run's home: its host, its boxes' seams, the upstream count, and the checks so far. */
interface Bench {
  readonly wire: Wire
  readonly seams: SshSeams
  readonly client: Client
  readonly directory: string
  readonly boxA: string
  readonly boxB: string
  readonly upstream: () => number
  readonly checked: Array<Checked>
}

const check = (bench: Bench, item: string, pass: boolean, detail: string) => Effect.gen(function* () {
  bench.checked.push({ item, pass, detail })
  yield* Console.log(serialize({ item: `${item} [${bench.wire.name}]`, pass, detail }))
})
/** Runs `script` in `box` (sh -c over the box's ssh), `stdin` its input. */
const inBox = (bench: Bench, box: string, script: string, stdin?: string) =>
  bench.seams.instabox.exec(box, ["sh", "-c", script], stdin).pipe(Effect.mapError((error) => new ProveFailed({ message: `in ${box}: ${error.kind} ${error.message}` })))
const tokenIn = (bench: Bench, box: string) => Effect.map(inBox(bench, box, `cat ${TOKEN_FILE}`), (read) => read.stdout.trim())
/** One request made in `box`: the key from the box's own token file, or the header lines `given` on stdin. */
const ask = (bench: Bench, box: string, url: string, key: Key, given: string, text = "say ok") =>
  Effect.map(inBox(bench, box, boxAsk({ url, key, body: bench.wire.body(text), headers: bench.wire.headers }), given), (result): Seen => readSeen(result.exitCode, result.stdout))
const own = (wire: Wire): Key => ({ kind: "own", header: wire.keyHeader, file: TOKEN_FILE, scheme: wire.scheme })
const STDIN: Key = { kind: "stdin" }
const keyLine = (wire: Wire, token: string) => `${wire.keyHeader}: ${wire.scheme}${token}\n`
const call = (bench: Bench, rpcID: string, method: string, input: Schema.JsonObject) =>
  bench.client.rpc.call({ rpcID, method, input, location: { directory: bench.directory } }).pipe(
    Effect.map((reply) => Option.getOrNull(Option.orElse(Option.fromUndefinedOr(reply.output), () => Option.fromUndefinedOr(reply.data)))),
  )
/** The pool's load on the wire's logins, as its status shows it; NaN before it shows one. */
const loadOf = (bench: Bench) => Effect.map(call(bench, POOL, "status", {}), (now) =>
  Option.getOrElse(Option.flatMap(Schema.decodeUnknownOption(Loads)(now), (read) => Option.map(Option.fromUndefinedOr(read[bench.wire.model.providerID]), (side) => side.accounts.reduce((total, each) => total + each.load, 0))), () => Number.NaN))
/** Reads `read` now and on each host event until `ok` holds; none when it does not within 30 s. */
const until = <A,>(bench: Bench, read: Effect.Effect<A, Error>, ok: (value: A) => boolean) =>
  Stream.merge(Stream.make("now"), Stream.map(bench.client.events.subscribe({}), () => "event")).pipe(
    Stream.mapEffect(() => Effect.option(read)),
    Stream.filterMap((answer) => Result.fromOption(Option.filter(answer, ok), () => "not yet")),
    Stream.runHead,
    Effect.timeoutOption("30 seconds"),
    Effect.map(Option.flatten),
  )
const open = (bench: Bench, box: string, session: string) => Effect.gen(function* () {
  const opened = yield* call(bench, HAND, "boxOpen", { box, session, providers: [bench.wire.model.providerID] })
  return yield* Schema.decodeUnknownEffect(Opened)(opened).pipe(Effect.mapError(() => new ProveFailed({ message: `boxOpen ${box}: ${serialize(opened)}` })))
})

/** (1)/(3) A stock streaming request with the box's own token: answered through the pool, seen by the stub, counted. */
const streams = (bench: Bench, url: string, start: number) => Effect.gen(function* () {
  const before = bench.upstream()
  const streamed = yield* ask(bench, bench.boxA, url, own(bench.wire), "")
  const counted = yield* until(bench, loadOf(bench), (now) => now > start)
  const seen = bench.upstream() - before
  const ended = bodyOf(streamed).includes(bench.wire.ended)
  yield* check(bench, `${bench.wire.item} stream`,
    statusOf(streamed) === 200 && headerOf(streamed, "content-type").includes("text/event-stream") && ended && seen === 1 && Option.isSome(counted),
    `box saw ${statusOf(streamed)} ${headerOf(streamed, "content-type")}, its stream's end ${ended}; stub saw ${seen}; pool load on the fake login ${start} -> ${Option.getOrElse(counted, () => start)}`)
})

/** (2) No token, a wrong one, another box's live one, and a superseded one: refused, nothing upstream. */
const refuses = (bench: Bench, url: string, sessionB: string) => Effect.gen(function* () {
  const item = Match.value(bench.wire.item).pipe(Match.when("1", () => "2"), Match.orElse(() => "3"))
  const tokenB = yield* tokenIn(bench, bench.boxB)
  const wrong = `bxt_${hex(SecureRandom.randomBytesUnsafe(24))}`
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["no token", "x-none: 1\n", "no-token"],
    ["wrong token", keyLine(bench.wire, wrong), "wrong-token"],
    ["another box's live token", keyLine(bench.wire, tokenB), "wrong-token"],
  ]
  for (const [what, given, reason] of cases) {
    const was = bench.upstream()
    const seen = yield* ask(bench, bench.boxA, url, STDIN, given)
    yield* check(bench, `${item} ${what}`, statusOf(seen) === 401 && bodyOf(seen).includes(reason) && bench.upstream() === was, `box saw ${shownOf(seen)}; stub saw ${bench.upstream() - was}`)
  }
  const reopened = yield* open(bench, bench.boxB, sessionB)
  const tokenB2 = yield* tokenIn(bench, bench.boxB)
  const was = bench.upstream()
  const superseded = yield* ask(bench, bench.boxB, `${reopened.baseURL}${bench.wire.path}`, STDIN, keyLine(bench.wire, tokenB))
  yield* check(bench, `${item} superseded token`, tokenB2 !== tokenB && statusOf(superseded) === 401 && bench.upstream() === was,
    `box B's earlier token on its new grant: ${shownOf(superseded)}; stub saw ${bench.upstream() - was}`)
})

/** (4) The fake login held: the provider's own refusal passes, and the next request is the pool's 429 with its reason. */
const holds = (bench: Bench, url: string) => Effect.gen(function* () {
  const refused = yield* ask(bench, bench.boxA, url, own(bench.wire), "", REFUSE)
  const was = bench.upstream()
  const held = yield* ask(bench, bench.boxA, url, own(bench.wire), "")
  const retry = Number(headerOf(held, "retry-after"))
  yield* check(bench, "4 held", statusOf(refused) === 429 && statusOf(held) === 429 && retry > 0 && bodyOf(held).includes("held") && bench.upstream() === was,
    `provider refusal ${statusOf(refused)}; then box saw ${shownOf(held)} retry-after ${retry}; stub saw ${bench.upstream() - was}`)
})

/** (C) The stock OpenCode config the grant wrote parses in the box's own opencode; no model is run. */
const configures = (bench: Bench, opened: Opened) => Effect.gen(function* () {
  const config = Schema.decodeUnknownOption(BoxConfig)((yield* inBox(bench, bench.boxA, `cat ${CONFIG_FILE}`)).stdout)
  const entry = Option.flatMap(config, (read: BoxConfig) => Option.fromUndefinedOr(Object.values(read.provider)[0]))
  const parsed = yield* inBox(bench, bench.boxA, `OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_CONFIG=${CONFIG_FILE} opencode debug config 2>&1`)
  const token = yield* tokenIn(bench, bench.boxA)
  const models = Option.match(entry, { onNone: () => [], onSome: (each) => Object.keys(each.models) })
  const named = Option.exists(entry, (each) => each.options.baseURL === opened.baseURL && each.options.apiKey === `{file:${TOKEN_FILE}}`)
  yield* check(bench, "C config", parsed.exitCode === 0 && named && models.length > 0 && parsed.stdout.includes(opened.baseURL) && BOX_TOKEN.test(token),
    `provider ${Option.match(entry, { onNone: () => "none", onSome: (each) => `baseURL ${each.options.baseURL} key ${each.options.apiKey}` })} models ${models.join(",")}; opencode debug config exit ${parsed.exitCode}, names the baseURL ${parsed.stdout.includes(opened.baseURL)}; the key file holds a BoxToken ${BOX_TOKEN.test(token)}`)
})

/** (6) No account credential in either box: env, files under ~, the process list. */
const leaksNothing = (bench: Bench) => Effect.forEach([["A", bench.boxA], ["B", bench.boxB]] as const, ([name, box]) => Effect.gen(function* () {
  const leaks = leaksOf((yield* inBox(bench, box, leakScan(MARKER))).stdout)
  yield* check(bench, `6 no credential in box ${name}`, leaks.env === 0 && leaks.home === 0 && leaks.ps === 0, `env ${leaks.env}, files under ~ ${leaks.home}, processes ${leaks.ps}`)
}), { discard: true })

/** (5) boxClose: the box's port answers nothing, its token file is gone, and the token is dead at home too. */
const closes = (bench: Bench, url: string, opened: Opened) => Effect.gen(function* () {
  const token = yield* tokenIn(bench, bench.boxA)
  const closed = yield* call(bench, HAND, "boxClose", { box: bench.boxA })
  yield* call(bench, HAND, "boxClose", { box: bench.boxB })
  const after = yield* ask(bench, bench.boxA, url, STDIN, keyLine(bench.wire, token))
  const file = yield* inBox(bench, bench.boxA, `test -e ${TOKEN_FILE}`)
  const home = yield* HttpClient.execute(HttpClientRequest.post(`http://127.0.0.1:${opened.homePort}/v1${bench.wire.path}`).pipe(
    HttpClientRequest.setHeaders({ [bench.wire.keyHeader]: `${bench.wire.scheme}${token}` }),
    HttpClientRequest.bodyText(bench.wire.body("say ok"), "application/json"),
  )).pipe(Effect.match({ onFailure: () => "nothing", onSuccess: (response) => `answered ${response.status}` }))
  const listed = serialize(yield* call(bench, HAND, "boxList", {}))
  yield* check(bench, "5 closed", after.kind === "nothing" && file.exitCode !== 0 && home === "nothing" && !listed.includes(bench.boxA),
    `closed ${serialize(closed)}; box port: ${shownOf(after)}; token file left ${file.exitCode === 0}; the home port with its token: ${home}; still listed ${listed.includes(bench.boxA)}`)
})

const prove = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const wire = yield* Effect.map(Config.Literals(["anthropic", "codex"], "PROVE_WIRE"), (name) => Match.value(name).pipe(Match.when("anthropic", () => ANTHROPIC), Match.orElse(() => CODEX)))
  const base = yield* Config.String("PROVE_BASE")
  const host = yield* Schema.decodeUnknownEffect(Sdk)(sdk)
  const login = { access: randomToken(`${MARKER}-access`), refresh: randomToken(`${MARKER}-refresh`) }
  const began = yield* Clock.currentTimeMillis
  const anthropic = yield* Effect.acquireRelease(
    Effect.sync(() => startFakeAnthropic({
      accounts: { first: login },
      script: (request) => Match.value(asText(request.body).includes(REFUSE)).pipe(
        Match.when(true, () => ({ kind: "usage-429" as const, claim: "five_hour" as const, resetAt: began + 3 * HOUR })),
        Match.orElse(() => ({ kind: "ok" as const, text: "ok", usage: { input: 100, read: 20, write: 40 } })),
      ),
    })),
    (started) => Effect.promise(() => started.stop()),
  )
  const codexSeen: Array<number> = []
  yield* serveStubs(anthropic, login.access, codexSeen, began)
  const stubs: Stubs = { origin: HttpServer.formatAddress((yield* HttpServer.HttpServer).address), base, pool: yield* Config.String("PROVE_PLUGIN"), auth: yield* Config.String("PROVE_AUTH") }
  const directory = path.join(base, `project-${wire.name}`)
  yield* fs.makeDirectory(directory, { recursive: true })
  const warnings: Array<string> = []
  const client = yield* host.create(testHostOptions({
    database: { path: path.join(directory, "prove.db") }, models: { fetch: false }, events: { persist: true },
    log: { level: "warn", emit: (entry: { readonly message: string }) => { warnings.push(entry.message) } },
    plugins: [], config: { directory, project: false, content: serialize(wire.content(stubs)) },
  }))
  yield* client.credential.create({ integrationID: wire.model.providerID, activate: true, value: wire.login(login.access, login.refresh, began + 8 * HOUR) })
  const sessionA = yield* client.session.create({ location: { directory }, model: wire.model, title: "Box A home" })
  const sessionB = yield* client.session.create({ location: { directory }, model: wire.model, title: "Box B home" })
  const bench: Bench = {
    wire, seams: yield* sshSeams, client, directory, boxA: yield* Config.String("PROVE_BOX_A"), boxB: yield* Config.String("PROVE_BOX_B"), checked: [],
    upstream: () => Match.value(wire.name).pipe(Match.when("anthropic", () => anthropic.received.filter((each) => each.path === "/v1/messages").length), Match.orElse(() => codexSeen.length)),
  }
  const start = Option.getOrElse(yield* until(bench, loadOf(bench), (now) => !Number.isNaN(now)), () => Number.NaN)
  const a = yield* open(bench, bench.boxA, sessionA.id)
  yield* open(bench, bench.boxB, sessionB.id)
  const url = `${a.baseURL}${wire.path}`
  yield* streams(bench, url, start)
  yield* refuses(bench, url, sessionB.id)
  if (wire.name === "anthropic") {
    yield* holds(bench, url)
    yield* configures(bench, a)
  }
  yield* leaksNothing(bench)
  yield* closes(bench, url, a)
  for (const line of warnings.filter((each) => each.includes("box"))) yield* Console.error(`warning: ${line}`)
  return bench.checked
})

const main = Effect.gen(function* () {
  const checked = yield* Effect.scoped(prove)
  // A failed check is its own FAIL line already: the exit code says so, no line more.
  yield* Effect.sync(() => void (process.exitCode = Match.value(checked.every((each) => each.pass)).pipe(Match.when(true, () => 0), Match.orElse(() => 1))))
}).pipe(Effect.tapError((error) => Console.log(serialize({ item: "run", pass: false, detail: String(error) }))))

/** The stubs' server, on the loopback port the launcher chose (ANTHROPIC_BASE_URL names it). */
const stubServer = Layer.unwrap(Effect.map(Config.Port("PROVE_STUB_PORT"), (port) => BunHttpServer.layer({ hostname: "127.0.0.1", port })))

BunRuntime.runMain(main.pipe(Effect.provide(stubServer), Effect.provide(FetchHttpClient.layer), Effect.provide(BunServices.layer)))
