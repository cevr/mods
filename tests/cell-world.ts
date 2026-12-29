// The world a cell's tests run in: the fork from source in a scratch HOME on a scripted model, with the kernel and the
// wakes; the service is started through the CLI as the daily install does.
import { Clock, Deferred, Effect, FileSystem, Option, Schema, Stream } from "effect"
import { expect } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { HttpClient, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { HANDLES } from "../mods/wake/handle.ts"
import { WAKES } from "../mods/wake/wake.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { ENV, listen, runForkService } from "./reconnect/host.ts"
import { freePort, ready, type Service } from "./service.ts"

export const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** One request the scripted model took: when, and its body as text. */
export interface Taken {
  readonly at: number
  readonly body: string
}

const EVENT_STREAM = { contentType: "text/event-stream", headers: { "cache-control": "no-cache" } }
const USAGE = { id: "sim", object: "chat.completion.chunk", created: 0, model: "sim", choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
/** What a chunk adds to the answer: its text, or a tool call. */
interface Delta {
  readonly role?: "assistant"
  readonly content?: string
  readonly tool_calls?: ReadonlyArray<{ readonly index: number; readonly id: string; readonly type: "function"; readonly function: { readonly name: string; readonly arguments: string } }>
}
const chunk = (delta: Delta, finish: Option.Option<string>) => ({ id: "sim", object: "chat.completion.chunk", created: 0, model: "sim", choices: [{ index: 0, delta, finish_reason: Option.getOrNull(finish) }] })
const stream = (chunks: ReadonlyArray<ReturnType<typeof chunk>>) => HttpServerResponse.text([...chunks, USAGE].map((each) => `data: ${toJson(each)}\n\n`).join("") + "data: [DONE]\n\n", EVENT_STREAM)
export const say = (text: string) => stream([chunk({ role: "assistant", content: text }, Option.none()), chunk({}, Option.some("stop"))])
export const kernel = (id: string, code: string) =>
  stream([
    chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "kernel", arguments: toJson({ code }) } }] }, Option.none()),
    chunk({}, Option.some("tool_calls")),
  ])

/** A request body as the model reads its strings. */
export const readable = (body: string) => body.replaceAll("\\n", "\n").replaceAll('\\"', '"')

/** The scripted model's server and every request it took; each is answered once `waits` of its body is over. */
const simModel = (answer: (body: string) => HttpServerResponse.HttpServerResponse, waits: (body: string) => Effect.Effect<unknown>) => Effect.gen(function* () {
  const taken: Array<Taken> = []
  const answers = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) return HttpServerResponse.text("not found", { status: 404 })
    const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
    taken.push({ at: yield* Clock.currentTimeMillis, body })
    yield* changed
    yield* waits(body)
    return answer(body)
  })
  const server = yield* Effect.acquireRelease(listen(0, answers), (listener) => listener.stop)
  return { port: server.port, taken }
})

/** As much of the fork's client as the law uses; the fork is found at run time, so it is typed here. */
interface Client {
  readonly session: {
    readonly create: (input: { location: { directory: string }; title: string }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<object>
    /** A message no user wrote, as a fired watch sends it. */
    readonly synthetic: (input: { sessionID: string; text: string }) => Promise<object>
    readonly context: (input: { sessionID: string }) => Promise<ReadonlyArray<object>>
  }
  readonly experimental: {
    readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> }
    /** The host's timed rows, a wake's among them; `run` runs one now, to its end. */
    readonly automation: { readonly list: (input: { sessionID: string }) => Promise<ReadonlyArray<{ readonly id: string }>>; readonly run: (input: { automationID: string }) => Promise<object> }
  }
  readonly event: { readonly subscribe: () => AsyncIterable<unknown> }
  /** Reloads every open location's plugins, as a save of the config does. */
  readonly location: { readonly reload: () => Promise<void> }
  readonly rpc: {
    (rpc: typeof HANDLES): Readonly<Record<"list" | "stopped", (input: { sessionID: string }, options: { location: { directory: string } }) => Promise<Schema.Json>>>
    (rpc: typeof WAKES): { readonly set: (input: Schema.JsonObject, options: { location: { directory: string } }) => Promise<Schema.Json> }
  }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}
const authorization = (service: Service) => ({ authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` })

/** The reads that wait for the next change of a world: a request its model took, or an event of its server. */
const waiting = new Set<Deferred.Deferred<void>>()
const changed = Effect.suspend(() => {
  const woken = [...waiting]
  waiting.clear()
  return Effect.forEach(woken, (each) => Deferred.succeed(each, void 0), { discard: true })
})

/** Reads `read` now and on each change of the world until `done` holds; `ms` only bounds the wait: past it one last read decides, and it dies with `label`. */
export const until = <A, R>(read: Effect.Effect<A, never, R>, done: (value: A) => boolean, label: string, ms: number): Effect.Effect<A, never, R> => {
  // Listening before it reads, so a change while it reads wakes the next read.
  const loop: Effect.Effect<A, never, R> = Effect.gen(function* () {
    const next = yield* Deferred.make<void>()
    waiting.add(next)
    const value = yield* read.pipe(Effect.onInterrupt(() => Effect.sync(() => waiting.delete(next))))
    if (done(value)) {
      waiting.delete(next)
      return value
    }
    yield* Deferred.await(next).pipe(Effect.onInterrupt(() => Effect.sync(() => waiting.delete(next))))
    return yield* loop
  })
  const last = read.pipe(Effect.filterOrFail(done, () => label), Effect.orDie)
  return loop.pipe(Effect.timeoutOrElse({ duration: ms, orElse: () => last }))
}

/** The host's notice that a child's turn ended while its own work goes on, as an event brings it to its parent's inbox. */
const Waits = Schema.Struct({
  type: Schema.Literal("session.inbox.enqueued"),
  data: Schema.Struct({ sessionID: Schema.String, item: Schema.Struct({ payload: Schema.Struct({ metadata: Schema.Struct({ source: Schema.Literal("subagent-waiting"), childID: Schema.String }) }) }) }),
})
const decodeWaits = Schema.decodeUnknownOption(Waits)
const Listed = Schema.Struct({ handles: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String, tool: Schema.optional(Schema.String) })) })

/** The world: a scratch HOME configured for the scripted model, the kernel and the wakes; the service started there. */
export const world = (root: string, input: { readonly answer: (body: string) => HttpServerResponse.HttpServerResponse; /** What the model's answer waits for; none: it answers at once. */ readonly waits?: (body: string) => Effect.Effect<unknown>; readonly kernel: Readonly<Record<string, Schema.Json>>; /** More plugins, by path. */ readonly plugins?: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { fork } = yield* ENV
    const home = `${root}/home`
    yield* fs.makeDirectory(`${root}/work`)
    const work = yield* fs.realPath(scratchInput(`${root}/work`))
    const launch = forkLaunch(fork, process.execPath)
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_DATA_HOME: `${home}/.local/share`,
      XDG_STATE_HOME: `${home}/.local/state`,
      XDG_CACHE_HOME: `${home}/.cache`,
      OPENCODE_DB: `${root}/opencode.db`,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      ...launch.env,
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const opencode = (...args: ReadonlyArray<string>) => runForkService(fork, work, args, env).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    const sim = yield* simModel(input.answer, input.waits ?? (() => Effect.void))
    yield* fs.makeDirectory(`${home}/.config/opencode`, { recursive: true })
    yield* fs.writeFileString(
      `${home}/.config/opencode/opencode.json`,
      toJson({
        model: "sim/sim-model",
        providers: {
          sim: {
            name: "Sim",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${sim.port}/v1`, apiKey: "sim-key" },
            models: { "sim-model": { name: "Sim", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } } },
          },
        },
        plugins: [
          { package: matchingInput("cmd/*", "cmd/wake"), options: { backstop: "off" } },
          { package: matchingInput("cmd/*", "cmd/kernel"), options: input.kernel },
          ...(input.plugins ?? []).map((each) => ({ package: each })),
        ],
      }),
    )
    // A port of its own: the other test files' scratch services would share the channel's fixed one (tests/service.ts).
    expect(yield* opencode("service", "set", "port", String(freePort()))).toMatchObject({ code: 0 })
    const serviceFile = `${home}/.local/state/opencode/service-local.json`
    const registered = fs.exists(scratchInput(serviceFile)).pipe(Effect.orElseSucceed(() => false))
    const started = yield* Effect.acquireRelease(opencode("service", "start"), () => Effect.asVoid(Effect.when(opencode("service", "stop"), registered)))
    expect(started).toMatchObject({ code: 0 })
    const service = yield* Effect.promise(() => ready(serviceFile, () => `the service (${started.err.slice(-500)})`))
    const module = yield* Effect.promise((): Promise<ClientModule> => import(externalInput(`${fork}/packages/client/src/promise/index.ts`)))
    const clientOf = (at: Service) => module.OpenCode.make({ baseUrl: at.url, headers: authorization(at) })
    let client = clientOf(service)
    const heard: Array<unknown> = []
    const scope = yield* Effect.scope
    /** Hears the events of the server that runs now, until it goes. */
    const hear = Stream.suspend(() => Stream.fromAsyncIterable(client.event.subscribe(), (cause) => cause)).pipe(
      Stream.runForEach((event) => Effect.andThen(Effect.sync(() => heard.push(event)), changed)),
      Effect.ignoreCause,
      Effect.forkIn(scope),
    )
    yield* hear
    /** The CLI; a server it started is heard too. */
    const cli = (...args: ReadonlyArray<string>) => Effect.tap(opencode(...args), () => Effect.when(hear, Effect.sync(() => args[1] === "start" || args[1] === "restart")))
    /**
     * The next server, on a port of its own, starts while the first still runs: frozen, so it outlasts every turn the next
     * one starts, until `gone` ends it. The helpers here ask the next one from then on, as its `client` does.
     */
    const overlapped = Effect.gen(function* () {
      const old = yield* pidOf(service)
      const gone = Effect.ignore(Effect.try(() => process.kill(old, "SIGKILL")))
      yield* Effect.acquireRelease(Effect.sync(() => process.kill(old, "SIGSTOP")), () => gone)
      yield* Effect.orDie(fs.remove(scratchInput(serviceFile)))
      expect(yield* opencode("service", "set", "port", String(freePort()))).toMatchObject({ code: 0 })
      expect(yield* opencode("service", "start")).toMatchObject({ code: 0 })
      client = clientOf(yield* Effect.promise(() => ready(serviceFile, () => "the next service")))
      yield* hear
      return { client, gone }
    })
    /** The child whose turn ended with its cell running, once the parent has the host's notice of it. */
    const waitingChild = (parent: string) =>
      until(
        Effect.sync(() => heard.flatMap((event) => Option.toArray(Option.map(Option.filter(decodeWaits(event), ({ data }) => data.sessionID === parent), ({ data }) => data.item.payload.metadata.childID)))),
        (children) => children.length > 0,
        "the child was not held",
        30_000,
      ).pipe(Effect.map((children) => children.join()))
    const cellsOf = (sessionID: string) =>
      Effect.tryPromise(() => client.rpc(HANDLES).list({ sessionID }, { location: { directory: work } })).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Listed)),
        Effect.map(({ handles }) => handles.filter(({ tool }) => tool === "cell")),
      )
    /** Until nothing is left to tell the session of its cells: a cell's row goes once its letter reached the session (or it was stopped). */
    const lettered = (sessionID: string, ms = 60_000) => until(Effect.option(cellsOf(sessionID)), Option.exists((rows) => rows.length === 0), "a cell's letter is still owed", ms)
    /** `lettered`, and then the turn that letter starts is over. What would tell an end twice has told it by then. */
    const over = (sessionID: string, ms = 60_000) => lettered(sessionID, ms).pipe(Effect.andThen(Effect.promise(() => client.experimental.session.wait({ sessionID }))))
    /** Leave the session a notice, as the pool leaves its sign-in alarm at a server's start (mods/pool/sign-in-page.ts `wakeNotifyAsk`), and run its row: by the end it is sent, or kept for the session. A row the host ran meanwhile is gone. */
    const notify = (sessionID: string, note: string) =>
      Effect.promise(() => client.rpc(WAKES).set({ sessionID, wake: { mode: "notify", afterSeconds: 0, note } }, { location: { directory: work } })).pipe(
        Effect.andThen(Effect.promise(() => client.experimental.automation.list({ sessionID }))),
        Effect.flatMap(Effect.forEach(({ id }) => Effect.ignore(Effect.tryPromise(() => client.experimental.automation.run({ automationID: id }))), { discard: true })),
      )
    /** Until none of the session's cells runs: each row says its end, or went as its letter reached the session. */
    const ended = (sessionID: string) =>
      until(Effect.option(cellsOf(sessionID)), Option.exists((rows) => rows.every(({ state }) => state !== "Open")), "a cell still runs", 60_000)
    return { work, opencode: cli, client, overlapped, service, taken: sim.taken, heard, waitingChild, lettered, over, ended, notify }
  })

const Info = Schema.Struct({ pid: Schema.Number })
/** The service's process id, as its `/api/info` says. */
export const pidOf = (service: Service) =>
  HttpClient.get(new URL("/api/info", service.url), { headers: authorization(service) }).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(Schema.decodeUnknownEffect(Info)),
    Effect.map((info) => info.pid),
    Effect.orDie,
  )

