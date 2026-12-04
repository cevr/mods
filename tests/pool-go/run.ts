// Child process: the real SDK host and the real pool plugin on a scratch database, a fake OpenCode Go usage endpoint
// and a fake Go model endpoint on one loopback port (nothing reaches opencode.ai). A subagent on
// opencode-go/deepseek-v4.1-flash meets the key's rolling window rate-limited: the pool holds its turn, and the turn
// goes out by itself once the window resets. It writes what it saw to POOL_FIXTURE_RESULT.
import { testHostOptions } from "../../scripts/test-host.ts"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Clock, Config, Data, Effect, FileSystem, Match, Option, Path, Predicate, Result, Schema, Scope, Stream } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { OpenCode as sdk } from "pool-fixture-sdk"
import { hangGuard } from "../hang-guard.ts"
import { make as fakeGo, meter, SYNTHETIC_KEY, USAGE_PATH } from "../fake-go.ts"

const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const POOL = "dotfiles-opencode.pool"
const KEY = SYNTHETIC_KEY
/** How long the rolling window stays rate-limited from the fixture's start. */
const LIMITED_MS = 6_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
const serialize = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
class FixtureFailure extends Data.TaggedError("FixtureFailure")<{ readonly message: string }> {}

const LogEvent = Schema.Struct({ type: Schema.String, data: Schema.optionalKey(Schema.Struct({
  at: Schema.optionalKey(Schema.Finite),
  error: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
})) })
const Frame = Schema.Union([Schema.Struct({ event: LogEvent }), LogEvent])
const frameOf = Schema.decodeUnknownOption(Frame)
const RpcOutput = Schema.Struct({ output: Schema.optionalKey(Schema.Json), data: Schema.optionalKey(Schema.Json) })

interface Client {
  readonly session: {
    readonly create: (input: Schema.JsonObject) => Effect.Effect<{ readonly id: string }, Error>
    readonly prompt: (input: Schema.JsonObject) => Effect.Effect<unknown, Error>
  }
  readonly credential: { readonly create: (input: Schema.JsonObject) => Effect.Effect<{ readonly id: string }, Error> }
  readonly rpc: { readonly call: (input: Schema.JsonObject) => Effect.Effect<typeof RpcOutput.Type, Error> }
  readonly experimental: { readonly session: { readonly log: (input: Schema.JsonObject) => Stream.Stream<Schema.Json, Error> } }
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

const chunk = (delta: Schema.JsonObject, suffix: Schema.JsonObject) => ({
  id: "chatcmpl_go", object: "chat.completion.chunk", created: 1, model: MODEL.id, choices: [{ index: 0, delta, ...suffix }],
})
const closeOf = (type: string) => type === "session.execution.failed" || type === "session.execution.succeeded"

const run = (base: string, pool: string, host: Sdk) => Effect.gen(function* () {
  const path = yield* Path.Path
  const directory = path.join(base, "project")
  yield* (yield* FileSystem.FileSystem).makeDirectory(directory)
  const began = yield* Clock.currentTimeMillis
  const reopenAt = began + LIMITED_MS
  const go = fakeGo()
  /** The key's meters at `now`: the rolling window rate-limited until it reopens, then barely used. */
  const meters = (now: number) => ({
    rolling: Match.value(now >= reopenAt).pipe(
      Match.when(true, () => meter(1, now + 5 * HOUR)),
      Match.orElse(() => ({ status: "rate-limited" as const, percent: 100, resetsAt: reopenAt })),
    ),
    weekly: meter(10, began + 3 * DAY),
    monthly: meter(5, began + 20 * DAY),
  })
  const sent: Array<number> = []
  const answer = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const now = yield* Clock.currentTimeMillis
    if (request.url.startsWith(USAGE_PATH)) {
      go.accounts.set(KEY, meters(now))
      const authorization = Option.getOrElse(Option.fromUndefinedOr(request.headers["authorization"]), () => "")
      return HttpServerResponse.fromWeb(yield* go.serve({ path: USAGE_PATH, method: request.method, authorization }, now))
    }
    if (!request.url.endsWith("/chat/completions")) return HttpServerResponse.text("not found", { status: 404 })
    sent.push(now)
    // The provider refuses past a limit, as Go does with Extra Usage off.
    if (now < reopenAt) return yield* HttpServerResponse.json({ error: { type: "rate_limit_error", message: "synthetic Go limit" } }, { status: 429 })
    const events = [chunk({ role: "assistant", content: "go answer" }, {}), chunk({}, { finish_reason: "stop" })]
    return HttpServerResponse.text(`${events.map((event) => `data: ${serialize(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  })
  yield* HttpServer.serveEffect(answer)
  const origin = HttpServer.formatAddress((yield* HttpServer.HttpServer).address)
  const warnings: Array<string> = []
  const client = yield* host.create(testHostOptions({
    database: { path: path.join(directory, "fixture.db") }, models: { fetch: false }, events: { persist: true },
    log: { level: "warn", emit: (entry: { readonly message: string }) => { warnings.push(entry.message) } },
    plugins: [],
    config: { directory, project: false, content: serialize({
      model: `${MODEL.providerID}/${MODEL.id}`,
      providers: { "opencode-go": {
        package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: origin, transport: "http" },
        models: { [MODEL.id]: { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } } },
      } },
      enabled_providers: ["opencode-go"],
      plugins: [{ package: pool, options: {
        providers: {}, paced: { "opencode-go": "opencode-go" }, sweepMinutes: 0, resets: false,
        usageURLs: { "opencode-go": `${origin}${USAGE_PATH}` },
        limitsFile: path.join(base, "limits.json"),
      } }],
    }) },
  }))
  yield* client.credential.create({ integrationID: "opencode-go", activate: true, value: { type: "key", key: KEY } })
  const parent = yield* client.session.create({ location: { directory }, model: MODEL, title: "Orchestrator" })
  const child = yield* client.session.create({ location: { directory }, model: MODEL, title: "Flash worker", parentID: parent.id })
  const call = (method: string, input: Schema.JsonObject) => client.rpc.call({ rpcID: POOL, method, input, location: { directory } }).pipe(
    Effect.map((reply) => Option.getOrNull(Option.orElse(Option.fromUndefinedOr(reply.output), () => Option.fromUndefinedOr(reply.data)))),
  )
  yield* client.session.prompt({ sessionID: child.id, text: "do the flash work" })
  const deferred: Array<{ readonly at: number; readonly message: string }> = []
  let during = Option.none<Schema.Json>()
  const final = yield* client.experimental.session.log({ sessionID: child.id, follow: true }).pipe(
    Stream.filterMap((value) => Result.fromOption(Option.map(frameOf(value), (frame) => {
      if ("event" in frame) return frame.event
      return frame
    }), () => "not an event")),
    Stream.tap((event) => Effect.gen(function* () {
      const at = Option.fromUndefinedOr(event.data?.at)
      if (event.type !== "session.retry.scheduled" || event.data?.error?.type !== "route.deferred" || Option.isNone(at)) return
      deferred.push({ at: at.value, message: event.data.error.message })
      if (deferred.length === 1) during = Option.some(yield* call("heldSend", { sessionID: child.id }))
    })),
    Stream.filter((event) => closeOf(event.type)),
    Stream.runHead,
    Effect.timeout(hangGuard("local-fixture")),
  )
  if (Option.isNone(final)) return yield* new FixtureFailure({ message: "the child's log ended without its outcome" })
  const status = yield* call("status", {})
  const after = yield* call("heldSend", { sessionID: child.id })
  return {
    began, reopenAt, sent, reads: go.reads, deferred, during: Option.getOrNull(during), after, status, warnings,
    outcome: final.value.type, message: final.value.data?.error?.message ?? "",
  }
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
