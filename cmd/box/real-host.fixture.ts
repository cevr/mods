// The real host a boxed child runs on (cmd/box/real-host.test.ts starts it; bun cmd/box/prove.ts runs it over real
// boxes): the fork embedded through its SDK with EVERY server plugin daily installs, in daily's order and with daily's
// options for a host outside the fleet (scripts/daily.ts serverEntries), on a scratch database, on a scripted model on
// a loopback port. instabox and ssh are whatever the PATH it was started with names: the fake over scratch directories
// (fixtures/fake-cli.ts) for the law, the real CLI behind the mods-fix- naming wrapper for the prove.
//
// The model is scripted by the prompt: a session whose first user message is `script:{"name":...,"steps":[...]}` gets
// step i after i tool results: a tool call ({ tool, input }) or a text ({ text }); a step with "hold" answers only once
// the run releases that hold. A root session's kernel cell starts the children (tools.subagent, with box), each with its
// own script. The run waits for every child's last step, then for every box to be gone, restarting the home once at a
// child's "restart" hold. It writes what each child's last request carried (its tool results, in order), when each
// child's last step was served, and the home's git log to <base>/result.json.
//
// Env: REAL_HOST_BASE (scratch), REAL_HOST_FORK, REAL_HOST_PLAN (a file of the JSON Plan: the children and their scripts),
// REAL_HOST_BOXES (the directory whose calls.log the instabox on PATH writes: every create and rm, one JSON line each).
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import { Clock, Config, Data, Deferred, Effect, FileSystem, Option, Path, Predicate, Schedule, Schema, type Scope } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { pluginDirIn, serverEntries } from "../../scripts/daily.ts"
import { testHostOptions } from "../../scripts/test-host.ts"
import { settingsFor } from "../../mods/update/process/install.ts"
import { loadKernelSdk } from "../../tests/kernel/run.ts"
import { checkoutRoot } from "../../tests/read-path.ts"

class RunFailed extends Data.TaggedError("RunFailed")<{ readonly message: string; readonly cause?: unknown }> {}

/** One scripted step: a tool call or a text; a hold makes the model wait for the run to release it. */
export const Step = Schema.Struct({
  tool: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  text: Schema.optionalKey(Schema.String),
  hold: Schema.optionalKey(Schema.String),
})
export type Step = typeof Step.Type
export const Script = Schema.Struct({ name: Schema.String, steps: Schema.Array(Step) })
export type Script = typeof Script.Type

/** A child the root's cell starts: its agent, its box (none: unboxed), its script. */
export const Child = Schema.Struct({
  agent: Schema.String,
  box: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  script: Script,
})
export type Child = typeof Child.Type

/** What the run does: the children, the hold at which the home restarts (none: no restart), and extra agents. */
export const Plan = Schema.Struct({
  children: Schema.Array(Child),
  restartAt: Schema.optionalKey(Schema.String),
  agents: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /** How long the run may take, ms. */
  limitMs: Schema.Number,
})
export type Plan = typeof Plan.Type

/** What the run saw. */
export const Result = Schema.Struct({
  /** Each script's tool results, in order, as its last request carried them. */
  results: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** When each script's last step was served (epoch ms). */
  doneAt: Schema.Record(Schema.String, Schema.Number),
  /** When the boxes were all gone (epoch ms), if they went. */
  goneAt: Schema.optionalKey(Schema.Number),
  restarted: Schema.Boolean,
  /** The run's own words when it stopped short. */
  problems: Schema.Array(Schema.String),
})
export type Result = typeof Result.Type

const SCRIPT = "script:"
const CallLine = Schema.fromJsonString(Schema.Struct({ at: Schema.Number, argv: Schema.Array(Schema.String), exit: Schema.Number }))
const decodeCall = Schema.decodeUnknownOption(CallLine)

/** Whether every box the calls log shows created was removed after (an rm that answered 0). */
export const goneIn = (log: string) => {
  const calls = log.split("\n").flatMap((line) => Option.toArray(decodeCall(line)))
  const nameAfter = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1] ?? ""
  const made = new Set(calls.filter((each) => each.argv[0] === "create" && each.exit === 0).map((each) => nameAfter(each.argv, "--name")))
  const removed = new Set(calls.filter((each) => each.argv[0] === "rm" && each.exit === 0).map((each) => each.argv[1] ?? ""))
  return made.size > 0 && [...made].every((name) => removed.has(name))
}
const MODEL = "sim/sim-model"
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeScript = Schema.decodeUnknownOption(Schema.fromJsonString(Script))

const Content = Schema.Union([Schema.String, Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))])
type Content = typeof Content.Type
const ChatRequest = Schema.Struct({
  model: Schema.optional(Schema.String),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.OptionFromOptionalNullOr(Content) })),
})
const textOf = (content: Option.Option<Content>): string =>
  Option.match(content, {
    onNone: () => "",
    onSome: (present) => (Predicate.isString(present) ? present : present.map((part) => Option.getOrElse(Option.fromUndefinedOr(part.text), () => "")).join("")),
  })

/** The OpenAI-compatible stream of one reply: a text, or one tool call. */
const events = (step: Step, model: string, id: string) => {
  const chunk = (delta: Readonly<Record<string, unknown>>, finish: Option.Option<string>) => ({
    id,
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: Option.getOrUndefined(finish) }],
  })
  const reply = Option.match(Option.fromUndefinedOr(step.tool), {
    onNone: () => [chunk({ content: Option.getOrElse(Option.fromUndefinedOr(step.text), () => "ok") }, Option.none()), chunk({}, Option.some("stop"))],
    onSome: (tool) => [
      chunk({ tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: tool, arguments: toJson(Option.getOrElse(Option.fromUndefinedOr(step.input), () => ({}))) } }] }, Option.none()),
      chunk({}, Option.some("tool_calls")),
    ],
  })
  const usage = { id, object: "chat.completion.chunk", created: 0, model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
  return [...[chunk({ role: "assistant", content: "" }, Option.none()), ...reply, usage].map((event) => `data: ${toJson(event)}\n\n`), "data: [DONE]\n\n"].join("")
}

/** The model's memory: each script's tool results, its served last steps, the holds reached and released. */
interface Seen {
  readonly results: Map<string, ReadonlyArray<string>>
  readonly doneAt: Map<string, number>
  readonly holds: Map<string, { readonly reached: Deferred.Deferred<void>; readonly released: Deferred.Deferred<void> }>
  count: number
}

const holdOf = (seen: Seen, key: string) =>
  Effect.gen(function* () {
    const found = Option.fromUndefinedOr(seen.holds.get(key))
    if (Option.isSome(found)) return found.value
    const made = { reached: yield* Deferred.make<void>(), released: yield* Deferred.make<void>() }
    seen.holds.set(key, made)
    return made
  })

/** The scripted model: each request answered by the script its session's first scripted user message carries. */
const model = (seen: Seen) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) return HttpServerResponse.text("not found", { status: 404 })
    const body = yield* HttpServerRequest.schemaBodyJson(ChatRequest)
    seen.count += 1
    const id = `rh${seen.count}`
    const name = Option.getOrElse(Option.fromUndefinedOr(body.model), () => "sim")
    const texts = body.messages.map((message) => ({ role: message.role, text: textOf(message.content) }))
    const system = texts.filter((message) => message.role === "system").map((message) => message.text).join("\n")
    const send = (step: Step) => HttpServerResponse.text(events(step, name, id), { contentType: "text/event-stream", headers: { "cache-control": "no-cache" } })
    if (system.includes("You name conversations") || system.includes("Generate a title")) return send({ text: "scratch title" })
    const at = texts.findIndex((message) => message.role === "user" && message.text.includes(SCRIPT))
    const script = Option.flatMap(Option.liftPredicate(at, (index) => index >= 0), (index) => {
      const said = texts[index]?.text ?? ""
      return decodeScript(said.slice(said.indexOf(SCRIPT) + SCRIPT.length).trim())
    })
    if (Option.isNone(script)) return send({ text: "ok" })
    const results = texts.slice(at + 1).filter((message) => message.role === "tool").map((message) => message.text)
    seen.results.set(script.value.name, results)
    const steps = script.value.steps
    const step = Option.getOrElse(Option.fromUndefinedOr(steps[results.length]), (): Step => ({ text: `${script.value.name}: done` }))
    for (const key of Option.toArray(Option.fromUndefinedOr(step.hold))) {
      const hold = yield* holdOf(seen, key)
      yield* Deferred.succeed(hold.reached, void 0)
      yield* Deferred.await(hold.released)
    }
    if (results.length >= steps.length - 1) seen.doneAt.set(script.value.name, yield* Clock.currentTimeMillis)
    return send(step)
  }).pipe(Effect.orDie)

interface Embedded {
  readonly sessions: {
    readonly create: (input: { readonly location: { readonly directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { readonly sessionID: string; readonly text: string }) => Promise<object>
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
const SdkContract = Schema.declare((input): input is Sdk => Predicate.isObject(input) && Predicate.isObject(input.OpenCode) && Predicate.isFunction(input.OpenCode.create))
const call = <A>(what: string, request: () => Promise<A>) => Effect.tryPromise({ try: request, catch: (cause) => new RunFailed({ message: what, cause }) })

/** One OpenCode over the run's database and config, closed with the scope. */
const openOn = (sdk: Sdk, options: CreateOptions): Effect.Effect<Embedded, RunFailed, Scope.Scope> =>
  Effect.acquireRelease(call("OpenCode did not start", () => sdk.OpenCode.create(testHostOptions(options))), (embedded) => Effect.promise(() => embedded.close()))

/** The root's cell: every child started, each with its script, its box when it has one. */
export const rootCell = (children: ReadonlyArray<Child>) =>
  [
    "const started = []",
    ...children.map(
      (child) =>
        `started.push(String(await tools.subagent(${toJson({
          agent: child.agent,
          model: MODEL,
          description: child.script.name,
          prompt: SCRIPT + toJson(child.script),
          ...Option.match(Option.fromUndefinedOr(child.box), { onNone: () => ({}), onSome: (box) => ({ box }) }),
        })})).slice(0, 300))`,
    ),
    "started.join('\\n')",
  ].join(";\n")

const run = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* Config.String("REAL_HOST_BASE")
  const fork = yield* Config.String("REAL_HOST_FORK")
  const plan = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Plan))(yield* fs.readFileString(yield* Config.String("REAL_HOST_PLAN")))
  const boxRoot = yield* Config.String("REAL_HOST_BOXES")
  const home = yield* Config.String("HOME")
  const state = yield* Config.String("XDG_STATE_HOME")
  const work = path.join(base, "work")
  const config = path.join(base, "config")
  yield* fs.makeDirectory(work, { recursive: true })
  yield* fs.makeDirectory(config, { recursive: true })
  yield* fs.makeDirectory(path.join(base, "update-checkout"), { recursive: true })
  const seen: Seen = { results: new Map(), doneAt: new Map(), holds: new Map(), count: 0 }
  yield* HttpServer.serveEffect(model(seen))
  const server = yield* HttpServer.HttpServer
  // daily's plugins for a host outside the fleet; the update plugin's checkout and fork are scratch (it installs nothing).
  const facts = {
    host: "scratch-host",
    tailscale: Option.none<string>(),
    fleet: { dotfiles: checkoutRoot, fork },
    catalog: {},
    store: Option.none<string>(),
    settings: settingsFor({ host: "scratch-host", home, state, checkout: path.join(base, "update-checkout"), fork: path.join(base, "update-checkout"), bun: "bun", resident: path.join(base, "resident"), launcher: path.join(base, "launcher") }),
  }
  const plugins = serverEntries(facts, (name) => pluginDirIn(name, checkoutRoot))
  const content = {
    model: MODEL,
    small_model: MODEL,
    providers: {
      sim: {
        name: "Sim",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${HttpServer.formatAddress(server.address)}/v1`, apiKey: "sim-key" },
        models: { "sim-model": { name: "Sim", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } } },
      },
    },
    ...Option.match(Option.fromUndefinedOr(plan.agents), { onNone: () => ({}), onSome: (agents) => ({ agents }) }),
    plugins,
  }
  const options: CreateOptions = {
    events: { persist: true },
    database: { path: path.join(base, "opencode.db") },
    models: { fetch: false },
    config: { directory: config, project: false, content: toJson(content) },
  }
  const sdk = yield* loadKernelSdk(fork, SdkContract).pipe(Effect.mapError((cause) => new RunFailed({ message: "the fork's SDK did not load", cause })))
  const problems: Array<string> = []
  const started = yield* Clock.currentTimeMillis
  const left = Effect.map(Clock.currentTimeMillis, (now) => Math.max(1, plan.limitMs - (now - started)))
  const boxesGone = fs.readFileString(path.join(boxRoot, "calls.log")).pipe(Effect.map(goneIn), Effect.orElseSucceed(() => false))
  const allDone = Effect.suspend(() => Effect.succeed(plan.children.every((child) => seen.doneAt.has(child.script.name))))
  const until = (what: string, holds: Effect.Effect<boolean>) =>
    Effect.flatMap(left, (ms) =>
      holds.pipe(
        Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("250 millis") }),
        Effect.timeoutOption(`${ms} millis`),
        Effect.map((done) => (Option.isNone(done) ? void problems.push(`timed out waiting for ${what}`) : void 0)),
      ),
    )
  // First host: the root starts the children; the home restarts at the plan's hold.
  let restarted = false
  let goneAt = Option.none<number>()
  yield* Effect.scoped(
    Effect.gen(function* () {
      const opencode = yield* openOn(sdk, options)
      const root = yield* call("the root was not made", () => opencode.sessions.create({ location: { directory: work } }))
      const rootScript: Script = { name: "root", steps: [{ tool: "kernel", input: { code: rootCell(plan.children) } }, { text: "root: done" }] }
      yield* call("the root's prompt was refused", () => opencode.sessions.prompt({ sessionID: root.id, text: SCRIPT + toJson(rootScript) }))
      for (const key of Option.toArray(Option.fromUndefinedOr(plan.restartAt))) {
        const hold = yield* holdOf(seen, key)
        const reached = yield* Effect.flatMap(left, (ms) => Deferred.await(hold.reached).pipe(Effect.timeoutOption(`${ms} millis`)))
        if (Option.isNone(reached)) problems.push(`the hold ${key} was never reached`)
      }
      if (Option.isNone(Option.fromUndefinedOr(plan.restartAt))) {
        yield* until("every child's last step", allDone)
        yield* until("every box gone", boxesGone)
        goneAt = Option.some(yield* Clock.currentTimeMillis)
      }
    }),
  )
  for (const key of Option.toArray(Option.fromUndefinedOr(plan.restartAt))) {
    // The home restarts over the same database: a new host, then the hold is released.
    restarted = true
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* openOn(sdk, options)
        yield* Deferred.succeed((yield* holdOf(seen, key)).released, void 0)
        yield* until("every child's last step after the restart", allDone)
        yield* until("every box gone", boxesGone)
        goneAt = Option.some(yield* Clock.currentTimeMillis)
      }),
    )
  }
  const result: Result = {
    results: Object.fromEntries(seen.results),
    doneAt: Object.fromEntries(seen.doneAt),
    ...Option.match(goneAt, { onNone: () => ({}), onSome: (at) => ({ goneAt: at }) }),
    restarted,
    problems,
  }
  yield* fs.writeFileString(path.join(base, "result.json"), Schema.encodeSync(Schema.fromJsonString(Result))(result))
})

if (import.meta.main) BunRuntime.runMain(run.pipe(Effect.scoped, Effect.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))))
