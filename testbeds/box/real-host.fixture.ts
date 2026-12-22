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
import { Clock, Config, Data, Deferred, Effect, FileSystem, Match, Option, Path, Predicate, Schedule, Schema, type Scope } from "effect"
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

/**
 * A child the root's cell starts: its agent, its box (none: unboxed), its script. A child whose agent runs its own loop
 * (agy) has no script: its model and prompt are given, and the run waits for its turn to end and keeps its context.
 */
export const Child = Schema.Struct({
  agent: Schema.String,
  box: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  script: Script,
  model: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
  /** A start the host refuses (an out-of-range box option): the run does not wait for it; the root's result says why. */
  refused: Schema.optionalKey(Schema.Boolean),
})
export type Child = typeof Child.Type

/** What the run does: the children, the hold at which the home restarts (none: no restart), and extra agents. */
export const Plan = Schema.Struct({
  children: Schema.Array(Child),
  restartAt: Schema.optionalKey(Schema.String),
  /** The scripts whose last step is served before the home restarts. */
  restartAfter: Schema.optionalKey(Schema.Array(Schema.String)),
  /** How many boxes are removed before the home restarts (a child that ended is handed back first). */
  restartAfterRemoves: Schema.optionalKey(Schema.Number),
  agents: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /**
   * A home killed while a box is being made: the first phase (REAL_HOST_PHASE=first) ends its own process (SIGKILL, so
   * a create in flight goes on without it, as instabox's does) this long after a box is listed "creating"; the second
   * (REAL_HOST_PHASE=second) is the home started again over the same database.
   */
  stopWhenCreatingMs: Schema.optionalKey(Schema.Number),
  /** At each hold, the script whose session is deleted (then the hold is released). */
  deleteAtHold: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The scripts whose sessions are deleted once every child's last step was served (a hand-back may be under way). */
  deleteAfterDone: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The scripts whose sessions are deleted while the home is down (a host without the plugins), before the second phase. */
  deleteWhileDown: Schema.optionalKey(Schema.Array(Schema.String)),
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

/** How many boxes the calls log shows removed (an rm that answered 0). */
export const removedIn = (log: string) =>
  new Set(log.split("\n").flatMap((line) => Option.toArray(decodeCall(line))).filter((each) => each.argv[0] === "rm" && each.exit === 0).map((each) => each.argv[1] ?? "")).size

/** Whether every box the calls log shows created was removed after (an rm that answered 0). */
export const goneIn = (log: string) => {
  const calls = log.split("\n").flatMap((line) => Option.toArray(decodeCall(line)))
  const nameAfter = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1] ?? ""
  const made = new Set(calls.filter((each) => each.argv[0] === "create" && each.exit === 0).map((each) => nameAfter(each.argv, "--name")))
  const removed = new Set(calls.filter((each) => each.argv[0] === "rm" && each.exit === 0).map((each) => each.argv[1] ?? ""))
  return [...made].every((name) => removed.has(name))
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
    onSome: (present) =>
      Match.value(present).pipe(
        Match.when(Predicate.isString, (text) => text),
        Match.orElse((parts) => parts.map((part) => Option.getOrElse(Option.fromUndefinedOr(part.text), () => "")).join("")),
      ),
  })

/** The OpenAI-compatible stream of one reply: a text, or one tool call. */
const events = (step: Step, model: string, id: string) => {
  const chunk = (delta: Readonly<Record<string, Schema.Json>>, finish: Option.Option<string>) => ({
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
    // The first time its last step is served (a notice may ask the model again after).
    if (results.length >= steps.length - 1 && !seen.doneAt.has(script.value.name)) seen.doneAt.set(script.value.name, yield* Clock.currentTimeMillis)
    return send(step)
  }).pipe(Effect.orDie)

interface Embedded {
  readonly sessions: {
    readonly create: (input: { readonly location: { readonly directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { readonly sessionID: string; readonly text: string }) => Promise<object>
    readonly context: (input: { readonly sessionID: string }) => Promise<object>
    readonly remove: (input: { readonly sessionID: string }) => Promise<object>
    readonly list: (input: { readonly parentID: string }) => Promise<{ readonly data: ReadonlyArray<{ readonly id: string }> }>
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

/** The root's cell: every child started, each with its script, its box when it has one; a refused start says so. */
export const rootCell = (children: ReadonlyArray<Child>) =>
  [
    "const started = []",
    ...children.map(
      (child) =>
        `try { const t0 = Date.now(); started.push(JSON.stringify(await tools.subagent(${toJson({
          agent: child.agent,
          model: Option.getOrElse(Option.fromUndefinedOr(child.model), () => MODEL),
          description: child.script.name,
          prompt: Option.getOrElse(Option.fromUndefinedOr(child.prompt), () => SCRIPT + toJson(child.script)),
          ...Option.match(Option.fromUndefinedOr(child.box), { onNone: () => ({}), onSome: (box) => ({ box }) }),
        })}).then((said) => ({ ...said, startMs: Date.now() - t0 })))) } catch (error) { started.push(${toJson(`refused ${child.script.name}: `)} + String(error?.message ?? error)) }`,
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
    user: "scratch-user",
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
  const callsLog = fs.readFileString(path.join(boxRoot, "calls.log")).pipe(Effect.orElseSucceed(() => ""))
  const boxesGone = Effect.map(callsLog, goneIn)
  const removed = Effect.map(callsLog, removedIn)
  const runs = plan.children.filter((child) => child.refused !== true)
  const scripted = runs.filter((child) => Option.isNone(Option.fromUndefinedOr(child.prompt)))
  const external = runs.filter((child) => Option.isSome(Option.fromUndefinedOr(child.prompt)))
  // A child whose session the run deletes has no last step to wait for.
  const deleted = new Set([...Object.values(Option.getOrElse(Option.fromUndefinedOr(plan.deleteAtHold), () => ({}))), ...Option.getOrElse(Option.fromUndefinedOr(plan.deleteWhileDown), (): ReadonlyArray<string> => [])])
  const allDone = Effect.suspend(() => Effect.succeed(scripted.filter((child) => !deleted.has(child.script.name)).every((child) => seen.doneAt.has(child.script.name))))
  /** The session the root's cell started for each external child, by its description (the root's result says). */
  const Started = Schema.fromJsonString(Schema.Struct({ id: Schema.String, description: Schema.String }))
  const startedIds = Effect.sync(() =>
    new Map(
      Option.getOrElse(Option.fromUndefinedOr(seen.results.get("root")), (): ReadonlyArray<string> => [])
        .flatMap((said) => said.split("\n"))
        .flatMap((line) => Option.toArray(Schema.decodeUnknownOption(Started)(line.slice(line.indexOf("{")))))
        .map((started) => [started.description, started.id] as const),
    ),
  )
  /** Each external child's turn waited for on this host, then its context kept as its result. */
  const externalsOn = (opencode: Embedded) =>
    Effect.gen(function* () {
      if (external.length === 0) return
      yield* until("the root's cell to start the children", Effect.sync(() => (seen.results.get("root") ?? []).length > 0))
      const ids = yield* startedIds
      for (const child of external) {
        const name = child.script.name
        const id = Option.fromUndefinedOr(ids.get(name))
        if (Option.isNone(id)) {
          problems.push(`the root did not start ${name}`)
          continue
        }
        const ms = yield* left
        const waited = yield* call(`${name}'s turn did not end`, () => opencode.experimental.session.wait({ sessionID: id.value })).pipe(Effect.timeoutOption(`${ms} millis`), Effect.option)
        if (Option.isNone(Option.flatten(waited))) problems.push(`timed out waiting for ${name}'s turn`)
        const context = yield* call(`${name}'s context did not read`, () => opencode.sessions.context({ sessionID: id.value })).pipe(Effect.option)
        const said = Option.match(context, { onNone: () => "no context", onSome: (read) => toJson(read) })
        seen.results.set(name, [said.slice(-20_000)])
        // Its turn ended when its first reply completed (the context says), not when this wait saw it; a notice after
        // its hand-back may start another turn.
        const completed = [...said.matchAll(/"completed":(\d+)/g)].map((found) => Number(found[1]))
        const now = yield* Clock.currentTimeMillis
        const ended = Option.getOrElse(Option.map(Option.liftPredicate(completed, (all) => all.length > 0), (all) => Math.min(...all)), () => now)
        if (!seen.doneAt.has(name)) seen.doneAt.set(name, ended)
      }
    })
  const until = (what: string, holds: Effect.Effect<boolean>) =>
    Effect.flatMap(left, (ms) =>
      holds.pipe(
        Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("250 millis") }),
        Effect.timeoutOption(`${ms} millis`),
        Effect.map(Option.match({ onNone: () => void problems.push(`timed out waiting for ${what}`), onSome: () => void 0 })),
      ),
    )
  const phase = Option.getOrElse(yield* Config.option(Config.String("REAL_HOST_PHASE")), () => "both")
  const firstFile = path.join(base, "first.json")
  const Seeded = Schema.fromJsonString(Schema.Struct({ results: Result.fields.results, doneAt: Result.fields.doneAt, root: Schema.String }))
  let rootId = ""
  /** A box listed "creating" (the fake's meta.json says so). */
  const creating = Effect.gen(function* () {
    const dir = path.join(boxRoot, "boxes")
    const names = yield* fs.readDirectory(dir)
    const states = yield* Effect.forEach(names, (name) => fs.readFileString(path.join(dir, name, "meta.json")).pipe(Effect.orElseSucceed(() => "")))
    return states.some((meta) => meta.includes('"creating"'))
  }).pipe(Effect.orElseSucceed(() => false))
  /** The root's child whose script is `name`'s (its context carries it), as the host lists them: its start need not have answered. */
  const idOf = (opencode: Embedded, name: string) =>
    Effect.gen(function* () {
      const children = yield* call("the root's children were not listed", () => opencode.sessions.list({ parentID: rootId }))
      for (const child of children.data) {
        const said = toJson(yield* call("a child's context was not read", () => opencode.sessions.context({ sessionID: child.id })))
        if (said.includes(toJson(`"name":${toJson(name)}`).slice(1, -1))) return Option.some(child.id)
      }
      return Option.none<string>()
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  const remove = (opencode: Embedded, name: string) =>
    Effect.flatMap(idOf(opencode, name), (id) =>
      Option.match(id, {
        onNone: () => Effect.sync(() => void problems.push(`no session started for ${name}, so none deleted`)),
        onSome: (sessionID) => call(`${name}'s session was not deleted`, () => opencode.sessions.remove({ sessionID })).pipe(Effect.asVoid),
      }),
    )
  if (phase === "second") {
    const first = yield* fs.readFileString(firstFile).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Seeded)))
    for (const [name, results] of Object.entries(first.results)) seen.results.set(name, results)
    for (const [name, at] of Object.entries(first.doneAt)) seen.doneAt.set(name, at)
    rootId = first.root
    // Deleted while the home is down: a host over the same database without the plugins deletes them.
    const down = Option.getOrElse(Option.fromUndefinedOr(plan.deleteWhileDown), (): ReadonlyArray<string> => [])
    if (down.length > 0)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const bare = yield* openOn(sdk, { ...options, config: { ...options.config, content: toJson({ ...content, plugins: [] }) } })
          for (const name of down) yield* remove(bare, name)
        }),
      )
  }
  // First host: the root starts the children; the home restarts at the plan's hold.
  let restarted = phase === "second"
  let goneAt = Option.none<number>()
  yield* Effect.scoped(
    Effect.gen(function* () {
      if (phase === "second") return
      const opencode = yield* openOn(sdk, options)
      const root = yield* call("the root was not made", () => opencode.sessions.create({ location: { directory: work } }))
      rootId = root.id
      const rootScript: Script = { name: "root", steps: [{ tool: "kernel", input: { code: rootCell(plan.children) } }, { text: "root: done" }] }
      yield* call("the root's prompt was refused", () => opencode.sessions.prompt({ sessionID: root.id, text: SCRIPT + toJson(rootScript) }))
      for (const ms of Option.toArray(Option.fromUndefinedOr(plan.stopWhenCreatingMs)).filter(() => phase === "first")) {
        yield* until("a box being made", creating)
        yield* Effect.sleep(`${ms} millis`)
        yield* fs.writeFileString(firstFile, Schema.encodeSync(Seeded)({ results: Object.fromEntries(seen.results), doneAt: Object.fromEntries(seen.doneAt), root: rootId }))
        // Killed, not closed: nothing of this home ends its work (a create in flight goes on, as instabox's does).
        yield* Effect.sync(() => process.kill(process.pid, "SIGKILL"))
        return yield* Effect.never
      }
      for (const [key, name] of Object.entries(Option.getOrElse(Option.fromUndefinedOr(plan.deleteAtHold), () => ({})))) {
        const hold = yield* holdOf(seen, key)
        const reached = yield* Effect.flatMap(left, (ms) => Deferred.await(hold.reached).pipe(Effect.timeoutOption(`${ms} millis`)))
        if (Option.isNone(reached)) problems.push(`the hold ${key} was never reached`)
        yield* remove(opencode, name)
        yield* Deferred.succeed(hold.released, void 0)
      }
      for (const key of Option.toArray(Option.fromUndefinedOr(plan.restartAt))) {
        const hold = yield* holdOf(seen, key)
        const reached = yield* Effect.flatMap(left, (ms) => Deferred.await(hold.reached).pipe(Effect.timeoutOption(`${ms} millis`)))
        if (Option.isNone(reached)) problems.push(`the hold ${key} was never reached`)
        const after = Option.getOrElse(Option.fromUndefinedOr(plan.restartAfter), (): ReadonlyArray<string> => [])
        yield* until(`${after.join(", ")} before the restart`, Effect.sync(() => after.every((name) => seen.doneAt.has(name))))
        const removes = Option.getOrElse(Option.fromUndefinedOr(plan.restartAfterRemoves), () => 0)
        yield* until(`${removes} removed boxes before the restart`, removed.pipe(Effect.map((count) => count >= removes)))
      }
      if (Option.isNone(Option.fromUndefinedOr(plan.restartAt))) {
        yield* until("every child's last step", allDone)
        for (const name of Option.getOrElse(Option.fromUndefinedOr(plan.deleteAfterDone), (): ReadonlyArray<string> => [])) yield* remove(opencode, name)
        yield* externalsOn(opencode)
        yield* until("every box gone", boxesGone)
        goneAt = Option.some(yield* Clock.currentTimeMillis)
      }
    }),
  )
  for (const key of [...Option.toArray(Option.fromUndefinedOr(plan.restartAt)), ...Option.toArray(Option.fromUndefinedOr(plan.stopWhenCreatingMs)).filter(() => phase === "second").map(() => "home killed")]) {
    // The home restarts over the same database: a new host, then the hold is released.
    restarted = true
    yield* Effect.scoped(
      Effect.gen(function* () {
        const again = yield* openOn(sdk, options)
        yield* Deferred.succeed((yield* holdOf(seen, key)).released, void 0)
        yield* until("every child's last step after the restart", allDone)
        yield* externalsOn(again)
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
