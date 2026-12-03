// Child process: the real SDK host and the real pool plugin on a scratch database, a fake OpenCode Go usage endpoint
// and a fake Go model endpoint on one loopback port (nothing reaches opencode.ai). A subagent on
// opencode-go/deepseek-v4.1-flash meets the key's rolling window rate-limited: the pool holds its turn, and the turn
// goes out by itself once the window resets. It writes what it saw to POOL_FIXTURE_RESULT.
import { testHostOptions } from "../../scripts/test-host.ts"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Data, Effect, FileSystem, Option, Path, Predicate, Result, Schema, Scope, Stream } from "effect"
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
interface Sdk { readonly create: (options: object) => Effect.Effect<Client, Error, Scope.Scope> }
const Sdk = Schema.declare((value): value is Sdk => Predicate.hasProperty(value, "create") && Predicate.isFunction(value.create))

const chunk = (delta: Schema.JsonObject, suffix: Schema.JsonObject) => ({
  id: "chatcmpl_go", object: "chat.completion.chunk", created: 1, model: MODEL.id, choices: [{ index: 0, delta, ...suffix }],
})
const closeOf = (type: string) => type === "session.execution.failed" || type === "session.execution.succeeded"

const run = (base: string, pool: string, host: Sdk) => Effect.gen(function* () {
  const path = yield* Path.Path
  const directory = path.join(base, "project")
  yield* (yield* FileSystem.FileSystem).makeDirectory(directory)
  const began = Date.now()
  const reopenAt = began + LIMITED_MS
  const go = fakeGo()
  const meters = () => Date.now() >= reopenAt
    ? { rolling: meter(1, Date.now() + 5 * HOUR), weekly: meter(10, began + 3 * DAY), monthly: meter(5, began + 20 * DAY) }
    : { rolling: { status: "rate-limited" as const, percent: 100, resetsAt: reopenAt }, weekly: meter(10, began + 3 * DAY), monthly: meter(5, began + 20 * DAY) }
  const sent: Array<number> = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname === USAGE_PATH) {
      go.accounts.set(KEY, meters())
      return go.handle(request, Date.now())
    }
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
    sent.push(Date.now())
    // The provider refuses past a limit, as Go does with Extra Usage off.
    if (Date.now() < reopenAt) return Response.json({ error: { type: "rate_limit_error", message: "synthetic Go limit" } }, { status: 429 })
    const events = [chunk({ role: "assistant", content: "go answer" }, {}), chunk({}, { finish_reason: "stop" })]
    return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  } })
  yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
  const origin = `http://127.0.0.1:${server.port}`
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
  let during: Schema.Json = null
  const final = yield* client.experimental.session.log({ sessionID: child.id, follow: true }).pipe(
    Stream.filterMap((value) => Result.fromOption(Option.map(frameOf(value), (frame) => ("event" in frame ? frame.event : frame)), () => "not an event")),
    Stream.tap((event) => Effect.gen(function* () {
      const at = Option.fromUndefinedOr(event.data?.at)
      if (event.type !== "session.retry.scheduled" || event.data?.error?.type !== "route.deferred" || Option.isNone(at)) return
      deferred.push({ at: at.value, message: event.data.error.message })
      if (deferred.length === 1) during = yield* call("heldSend", { sessionID: child.id })
    })),
    Stream.filter((event) => closeOf(event.type)),
    Stream.runHead,
    Effect.timeout(hangGuard("local-fixture")),
  )
  if (Option.isNone(final)) return yield* new FixtureFailure({ message: "the child's log ended without its outcome" })
  const status = yield* call("status", {})
  const after = yield* call("heldSend", { sessionID: child.id })
  return {
    began, reopenAt, sent, reads: go.reads, deferred, during, after, status, warnings,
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
BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)))
