// @reads cmd/*
// accept: deep (a fork service from source started, then restarted by `opencode service restart` while a shell runs 40 s)
// A shell keeps running across the restart an install does, and its end still reaches the session.
//
// The fork runs from source in a scratch HOME on a scripted model, with the kernel and the wakes: the
// service starts and restarts through the CLI, as the daily install does (`service start`, `service
// restart`, which hands the server's process daemon to the next one). The scripted model starts a
// shell in the background through the kernel (`tools.shell({ background: true })`), the service
// restarts while it runs, and the law reads the model's requests: one sent by the new service carries
// the shell's end, with its exit code.
//
// Measured beside it (the unit's hand-back, not this law): a kernel cell's foreground shell kept past its
// bound runs on in the daemon too, but its kernel handle settles lost on the next server, so its end never
// reaches the session; and a stop without the handoff, or a SIGKILL of the server, takes the daemon and
// every shell down (the session hears each was cancelled by the restart).
import { describe } from "bun:test"
import { Clock, Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { ENV, listen, Platform, runForkService } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { freePort, ready, type Service } from "./service.ts"
import { hangGuard } from "./hang-guard.ts"

/** How long the shell runs: past the restart, and long enough that its end comes from the next server. */
const RUN_SECONDS = 40
/** What the shell prints as it ends, which its command does not spell out, so only its end carries it. */
const END = "BG-END-7"
const COMMAND = `sleep ${RUN_SECONDS}; echo BG-END-$((3+4)); exit 7`

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** One request the scripted model took: when, and its body as text. */
interface Taken {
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
const say = (text: string) => stream([chunk({ role: "assistant", content: text }, Option.none()), chunk({}, Option.some("stop"))])
const kernel = (id: string, code: string) =>
  stream([
    chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "kernel", arguments: toJson({ code }) } }] }, Option.none()),
    chunk({}, Option.some("tool_calls")),
  ])

/** The scripted model: a title, then the shell started in the background, then a word for each turn after. */
const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Restart")
  if (!body.includes("call_bg")) return kernel("call_bg", `await tools.shell({ command: ${toJson(COMMAND)}, background: true, description: "Background sleeper" })`)
  return say(Option.match(Option.liftPredicate(END, (end) => body.includes(end)), { onNone: () => "It runs.", onSome: () => "Heard the end." }))
}

/** The scripted model's server and every request it took. */
const simModel = Effect.gen(function* () {
  const taken: Array<Taken> = []
  const answers = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) return HttpServerResponse.text("not found", { status: 404 })
    const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
    taken.push({ at: yield* Clock.currentTimeMillis, body })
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
  }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}
const authorization = (service: Service) => ({ authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` })

/** Reads `read` every 250 ms until `done` holds, at most `ms`; past it, dies with `label`. */
const until = <A, R>(read: Effect.Effect<A, never, R>, done: (value: A) => boolean, label: string, ms: number) =>
  read.pipe(
    Effect.flatMap((value) => Effect.when(Effect.fail(label), Effect.sync(() => !done(value)))),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: Math.ceil(ms / 250) }),
    Effect.orDie,
  )

/** The world: a scratch HOME configured for the scripted model, the kernel and the wakes; the service started there. */
const world = (root: string) =>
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
    const sim = yield* simModel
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
          { package: matchingInput("cmd/*", "cmd/kernel"), options: { waitMs: 2000 } },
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
    const client = module.OpenCode.make({ baseUrl: service.url, headers: authorization(service) })
    return { work, opencode, client, taken: sim.taken }
  })

describe.skipIf(!forkRuns)("a shell across a service restart", () => {
  const kept = keptScratch(forkRuns, "shell-restart-")
  it.scopedLive.layer(Platform)(
    "law: a shell started in the background before `service restart` ends after it, and its end, with its exit code, reaches the session",
    () =>
      Effect.gen(function* () {
        const { work, opencode, client, taken } = yield* world(kept.dir("w"))
        const session = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Shell restart" }))
        yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "start the sleeper" }))
        yield* Effect.promise(() => client.experimental.session.wait({ sessionID: session.id }))
        const requests = Effect.sync(() => [...taken])
        // The shell runs: the kernel cell said so, and the model was asked again after it.
        yield* until(requests, (all) => all.some((each) => each.body.includes("call_bg") && each.body.includes("running")), "the shell never started", 30_000)
        const restarted = yield* opencode("service", "restart")
        expect(restarted).toMatchObject({ code: 0 })
        const back = yield* Clock.currentTimeMillis
        const ended = yield* until(requests, (all) => all.some((each) => each.body.includes(END)), `no request carried the shell's end within ${RUN_SECONDS + 30} s of the restart`, (RUN_SECONDS + 30) * 1000).pipe(
          Effect.andThen(requests),
          Effect.map((all) => all.filter((each) => each.body.includes(END)).slice(0, 1)),
        )
        // The first request to carry its end came after the restart, from the next server, and says how it ended.
        expect(ended.map((each) => each.at > back)).toEqual([true])
        expect(ended.map((each) => each.body.includes("exited 7"))).toEqual([true])
      }),
    hangGuard("fork-session"),
  )
})
