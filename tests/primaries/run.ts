// One run of real OpenCode (the fork, embedded through its SDK, as
// tests/auto-title/run.ts runs it) across a restart that adds the orchestrate
// plugin, on a scripted model on a loopback port. tests/primaries.test.ts
// starts it in a child process whose HOME and XDG dirs are a scratch dir, with
// `PRIMARIES_BASE`, `PRIMARIES_FORK` and `PRIMARIES_PLUGIN`.
//
// - Without the plugin, as the owner's sessions began before it: a root on
//   build, one on plan, and one on build that an agent cycle moved to plan
//   (`tabbed`), each on a model the owner picked (the sim model at `low`), each
//   given a turn.
// - With the plugin, over the same database: each takes its next prompt, and an
//   implementor, verifier, worker and general session each take a turn.
//
// It writes the agent list's primary agents before and after, each session's
// agent and model after its next prompt, how many requests carried a plan-mode
// text in each half, and whether each of the named sessions' requests carried
// the orchestrator's section to `<base>/result.json`. It runs on the root's
// Effect and Bun's platform layer; it imports nothing of the fork's at compile
// time.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import { Array as Arr, Config, Data, Effect, FileSystem, Option, Path, Predicate, Schema, type Scope } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { orchestrator } from "../../mods/orchestrate/role.ts"
import { testHostOptions } from "../../scripts/test-host.ts"
import { externalInput } from "../read-path.ts"
import { PICKED, Result } from "./result.ts"

class RunFailed extends Data.TaggedError("RunFailed")<{ readonly message: string; readonly cause?: unknown }> {}

/** The host's plan texts (the fork's packages/core/src/plugin/plan.ts) share these words. */
const PLAN_MODE = "Plan mode"
/** The sessions the run makes before the plugin, by name, with the agent each is made on. */
const BEFORE = [
  { name: "build", agent: "build" },
  { name: "plan", agent: "plan" },
  { name: "tabbed", agent: "build" },
] as const
const KEPT = ["implementor", "verifier", "worker", "general"] as const

/** A message's content: a string or its parts; none for a message of tool calls only. */
const Content = Schema.Union([Schema.String, Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))])
type Content = typeof Content.Type
const ChatRequest = Schema.Struct({
  model: Schema.optional(Schema.String),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.OptionFromOptionalNullOr(Content) })),
})
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const textOf = (content: Option.Option<Content>): string =>
  Option.match(content, {
    onNone: () => "",
    onSome: (present) => {
      if (Predicate.isString(present)) return present
      return present.map((part) => Option.getOrElse(Option.fromUndefinedOr(part.text), () => "")).join("")
    },
  })

/** One request as the run reads it: its system prompt, all its text, and its first user message. */
interface Seen {
  readonly system: string
  readonly all: string
  readonly first: string
}

/** The answer as OpenAI-compatible stream events, with a usage. */
const events = (text: string, model: string, id: string) => {
  const chunk = (delta: { readonly role?: string; readonly content?: string }, finish: Option.Option<string>) => ({
    id,
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: Option.getOrUndefined(finish) }],
  })
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
  const list = [
    chunk({ role: "assistant", content: "" }, Option.none()),
    chunk({ content: text }, Option.none()),
    chunk({}, Option.some("stop")),
    { id, object: "chat.completion.chunk", created: 0, model, choices: [], usage },
  ]
  return [...list.map((event) => `data: ${toJson(event)}\n\n`), "data: [DONE]\n\n"].join("")
}

/** The scripted model: it records each request and answers one line. */
const model = (seen: Array<Seen>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) return HttpServerResponse.text("not found", { status: 404 })
    const body = yield* HttpServerRequest.schemaBodyJson(ChatRequest)
    const texts = body.messages.map((message) => ({ role: message.role, text: textOf(message.content) }))
    seen.push({
      system: texts.filter((message) => message.role === "system").map((message) => message.text).join("\n"),
      all: texts.map((message) => message.text).join("\n"),
      first: Option.getOrElse(Option.map(Arr.findFirst(texts, (message) => message.role === "user"), (message) => message.text), () => ""),
    })
    return HttpServerResponse.text(events("sim: ok", Option.getOrElse(Option.fromUndefinedOr(body.model), () => "sim"), `sim${seen.length}`), {
      contentType: "text/event-stream",
      headers: { "cache-control": "no-cache" },
    })
  }).pipe(Effect.orDie)

interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}
interface SessionInfo {
  readonly id: string
  readonly agent?: string
  readonly model?: ModelRef
}
/** As much of the fork's SDK as the run uses; the fork is found at run time, so it is typed here. */
interface Embedded {
  readonly sessions: {
    readonly create: (input: { readonly location: { readonly directory: string }; readonly agent: string; readonly model?: ModelRef }) => Promise<SessionInfo>
    readonly get: (input: { readonly sessionID: string }) => Promise<SessionInfo>
    readonly prompt: (input: { readonly sessionID: string; readonly text: string }) => Promise<object>
    readonly switchAgent: (input: { readonly sessionID: string; readonly agent: string }) => Promise<object>
  }
  readonly agent: {
    readonly list: (input: { readonly location: { readonly directory: string } }) => Promise<{
      readonly data: ReadonlyArray<{ readonly id: string; readonly mode: string; readonly hidden: boolean }>
    }>
  }
  readonly experimental: { readonly session: { readonly wait: (input: { readonly sessionID: string }) => Promise<void> } }
  readonly close: () => Promise<void>
}
interface CreateOptions {
  readonly events: { readonly persist: boolean }
  readonly database: { readonly path: string }
  readonly models: { readonly fetch: boolean }
  readonly config: { readonly directory: string; readonly project: boolean; readonly content: string }
}
interface Sdk {
  readonly OpenCode: { readonly create: (options: CreateOptions) => Promise<Embedded> }
}
const loadSdk = (file: string): Promise<Partial<Sdk>> => import(externalInput(file))
const isSdk = (value: Partial<Sdk>): value is Sdk => Predicate.isFunction(value.OpenCode?.create)

const call = <A>(what: string, request: () => Promise<A>) => Effect.tryPromise({ try: request, catch: (cause) => new RunFailed({ message: what, cause }) })

/** One OpenCode over the run's database and config, closed with the scope. */
const openOn = (sdk: Sdk, options: CreateOptions): Effect.Effect<Embedded, RunFailed, Scope.Scope> =>
  Effect.acquireRelease(
    call("OpenCode did not start", () => sdk.OpenCode.create(testHostOptions(options))),
    (embedded) => Effect.promise(() => embedded.close()),
  )

/** What one OpenCode does for the run: its sessions' turns, reads and the primary agents it offers. */
const sessionsOf = (opencode: Embedded, directory: string) => ({
  turn: (sessionID: string, text: string) =>
    call("the prompt was refused", () => opencode.sessions.prompt({ sessionID, text })).pipe(
      Effect.andThen(call("the turn did not end", () => opencode.experimental.session.wait({ sessionID }))),
    ),
  make: (agent: string, model: Option.Option<ModelRef>) =>
    call("the session was not made", () =>
      opencode.sessions.create(
        Option.match(model, { onNone: () => ({ location: { directory }, agent }), onSome: (ref) => ({ location: { directory }, agent, model: ref }) }),
      ),
    ),
  shown: (sessionID: string) =>
    call("the session did not read", () => opencode.sessions.get({ sessionID })).pipe(Effect.map((info) => ({ agent: info.agent, model: info.model }))),
  // Read once sessions ran: a list read the moment OpenCode opens can come before its agents are loaded.
  offered: call("the agents did not list", () => opencode.agent.list({ location: { directory } })).pipe(
    Effect.map((listed) => listed.data.filter((agent) => agent.mode !== "subagent" && !agent.hidden).map((agent) => agent.id)),
  ),
  switchAgent: (sessionID: string, agent: string) => call("the agent switch was refused", () => opencode.sessions.switchAgent({ sessionID, agent })),
})

const run = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* Config.String("PRIMARIES_BASE")
  const fork = yield* Config.String("PRIMARIES_FORK")
  const plugin = yield* Config.String("PRIMARIES_PLUGIN")
  const work = path.join(base, "work")
  const config = path.join(base, "config")
  yield* fs.makeDirectory(work, { recursive: true })
  yield* fs.makeDirectory(config, { recursive: true })

  const seen: Array<Seen> = []
  yield* HttpServer.serveEffect(model(seen))
  const server = yield* HttpServer.HttpServer
  const content = (plugins: ReadonlyArray<{ readonly package: string; readonly options: { readonly now: string } }>) => ({
    model: "sim/sim-model",
    small_model: "sim/sim-model",
    providers: {
      sim: {
        name: "Sim",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${HttpServer.formatAddress(server.address)}/v1`, apiKey: "sim-key" },
        models: {
          "sim-model": {
            name: "Sim",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 128_000, output: 16_000 },
            variants: [{ id: "low" }, { id: "high" }],
          },
        },
      },
    },
    plugins,
  })
  const options = (plugins: Parameters<typeof content>[0]): CreateOptions => ({
    events: { persist: true },
    database: { path: path.join(base, "opencode.db") },
    // The bundled model catalog only, as tests/compaction-prefix/run.ts says why.
    models: { fetch: false },
    config: { directory: config, project: false, content: toJson(content(plugins)) },
  })

  const sdk: Partial<Sdk> = yield* call("the fork's SDK did not load", () => loadSdk(path.join(fork, "packages/sdk/src/index.ts")))
  if (!isSdk(sdk)) return yield* new RunFailed({ message: "the fork's SDK has no OpenCode.create" })
  const planIn = (requests: ReadonlyArray<Seen>) => requests.filter((request) => request.all.includes(PLAN_MODE)).length

  // Before the plugin.
  const made = yield* Effect.scoped(
    Effect.gen(function* () {
      const host = sessionsOf(yield* openOn(sdk, options([])), work)
      const ids = yield* Effect.forEach(BEFORE, ({ name, agent }) =>
        host.make(agent, Option.some(PICKED)).pipe(
          Effect.tap((session) => host.turn(session.id, `primaries: ${name}`)),
          Effect.map((session) => [name, session.id] as const),
        ),
      )
      // The tabbed session moves to plan, as an agent cycle moved it, and takes a turn there.
      yield* Effect.forEach(
        ids.filter(([name]) => name === "tabbed"),
        ([, sessionID]) => host.switchAgent(sessionID, "plan").pipe(Effect.andThen(host.turn(sessionID, "primaries: tabbed, now on plan"))),
      )
      return { ids, before: yield* host.offered }
    }),
  )
  const mark = seen.length

  // With the plugin, over the same database.
  const after = yield* Effect.scoped(
    Effect.gen(function* () {
      const host = sessionsOf(yield* openOn(sdk, options([{ package: plugin, options: { now: "2026-11-04T15:00:00Z" } }])), work)
      const moved = yield* Effect.forEach(made.ids, ([name, sessionID]) =>
        host.turn(sessionID, `primaries: ${name}, after`).pipe(Effect.andThen(host.shown(sessionID)), Effect.map((shown) => [name, shown] as const)),
      )
      const kept = yield* Effect.forEach(KEPT, (agent) =>
        host.make(agent, Option.none()).pipe(
          Effect.tap((session) => host.turn(session.id, `${agent}: first`)),
          Effect.flatMap((session) => host.shown(session.id)),
          Effect.map((shown) => [agent, shown.agent] as const),
        ),
      )
      return { moved, kept, offered: yield* host.offered }
    }),
  )
  const later = seen.slice(mark)
  const ownTurns = (name: string) => later.filter((request) => request.first === `primaries: ${name}` && !request.system.includes("You name conversations"))
  const result: Result = {
    offered: { before: made.before, after: after.offered },
    moved: Object.fromEntries(after.moved),
    kept: Object.fromEntries(after.kept),
    planMode: { before: planIn(seen.slice(0, mark)), after: planIn(later) },
    sectioned: Object.fromEntries(BEFORE.map(({ name }) => [name, ownTurns(name).map((request) => request.system.includes(orchestrator.section))])),
  }
  yield* fs.writeFileString(path.join(base, "result.json"), Schema.encodeSync(Schema.fromJsonString(Result))(result))
})

BunRuntime.runMain(run.pipe(Effect.scoped, Effect.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))))
