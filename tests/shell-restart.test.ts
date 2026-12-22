// @reads cmd/*
// accept: deep (79.8 s alone on a quiet host: 1-minute load 22–32 on 12 cores, none quieter to be had; a fork service from source started, then restarted, stopped or killed and started again while two shells run)
// accept: one at a time (it bounds how long a foreground shell holds its cell by the hold's own 10 s)
// Nothing a root's cell started outlives the server unreported. Since law K1 (f6bfdd29, mods/kernel/hold.ts) a root's
// foreground shell is held to the hold and answers the fork's own running handle there, so the fork owns it as it
// owns a background one: no kernel handle keeps it, and no handle's letter is ever written for it.
//
// The fork runs from source in a scratch HOME on a scripted model, with the kernel and the wakes; the service
// starts through the CLI as the daily install does. The scripted model starts two shells through the kernel:
// one in the background (the call answers with its id at once) and one in the foreground that outlasts the hold
// (the call answers its running handle at the hold, backgrounded by the limit). Then the server goes, by
// `service restart` (the fork hands its process daemon to the next server, so both shells run on), by
// `service stop` or by SIGKILL, and the next one starts.
// - The foreground shell: its call answered the fork's running handle, before the server went, within the hold;
//   after a restart it still runs and its end, with its exit code, reaches the session; after a stop or a SIGKILL
//   no process of it is left and the fork's notice says it was cancelled and that nothing was rerun. No handle's
//   letter of a lost call reaches the session.
// - The background shell: the same, its own exit code after a restart, the fork's cancelled notice after a stop or
//   a SIGKILL.
import { describe } from "bun:test"
import { Clock, Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { HttpClient, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { ENV, listen, Platform, run, runForkService } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { freePort, ready, type Service } from "./service.ts"
import { hangGuard } from "./hang-guard.ts"

/** Each shell runs past the server's end and the next one's start, and ends within the wait for its end. */
const BACKGROUND = "sleep 50; exit 7"
const FOREGROUND = "sleep 55; exit 5"
/** The most a root's foreground shell holds its cell before it answers its running handle (law K1, mods/kernel/hold.ts `HOLD_MS`). */
const HOLD_MS = 10_000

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

/** The scripted model: a title, then the background shell, then the foreground one, then a word for each turn after. */
const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Restart")
  if (!body.includes("call_bg")) return kernel("call_bg", `await tools.shell({ command: ${toJson(BACKGROUND)}, background: true, description: "Background sleeper" })`)
  if (!body.includes("call_kept")) return kernel("call_kept", `await tools.shell({ command: ${toJson(FOREGROUND)}, description: "Foreground sleeper" })`)
  return say("Noted.")
}

/** A request body as the model reads its strings. */
const readable = (body: string) => body.replaceAll("\\n", "\n").replaceAll('\\"', '"')
const TIME = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ`
/** The fork's notice that a shell was lost with its server (a stop or a SIGKILL). */
const notice = (command: string) => new RegExp(`state="cancelled" command="${command}">[^<]*cancelled because the server restarted[^<]*Nothing was rerun`)
/** The fork's notice of a shell's end, with its exit code: `completed` for 0, `error` for any other (the fork's 472be3af5a). */
const ended = (command: string, code: number) =>
  new RegExp(`state="${Option.getOrElse(Option.liftPredicate("completed", () => code === 0), () => "error")}" command="${command}">[^<]*exited ${code}\\b`)
/** Any handle's letter of a lost call (mods/wake/handle.ts): none is written for a shell the fork owns. */
const LETTER = new RegExp(`- h_\\w+ call \\w+ \`[^\`]*\` started ${TIME}: lost at ${TIME}`, "g")
/** The foreground call's answer: the fork's running handle, backgrounded by the hold's limit after `runtimeMs`. */
const HELD = new RegExp(`"call_kept","content":"\\{\\s*id: "sh_\\w+",\\s*state: "running",\\s*pid: \\d+,\\s*runtimeMs: (\\d+),\\s*backgrounded: "limit"`)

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
    return { work, opencode, client, service, taken: sim.taken }
  })

const Info = Schema.Struct({ pid: Schema.Number })
/** The service's process id, as its `/api/info` says. */
const pidOf = (service: Service) =>
  HttpClient.get(new URL("/api/info", service.url), { headers: authorization(service) }).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(Schema.decodeUnknownEffect(Info)),
    Effect.map((info) => info.pid),
    Effect.orDie,
  )

/** How the server goes: the CLI's restart (the daemon handed over), its stop, or a SIGKILL of its process. */
type Ending = "restart" | "stop" | "kill"

/** The processes running `command` now (each `zsh -c <command>` the fork runs it as), by `ps`. */
const running = (command: string, cwd: string) =>
  run(["/bin/ps", "-axww", "-o", "pid=,command="], cwd, { LC_ALL: "C" }).pipe(
    Effect.map((ran) => ran.out.split("\n").filter((line) => line.includes(command) && !line.includes("/bin/ps")).length),
  )

/** Both shells run, the server goes by `ending`, the next one starts: what it tells the session, and what still runs. */
const lost = (root: string, ending: Ending) =>
  Effect.gen(function* () {
    const { work, opencode, client, service, taken } = yield* world(root)
    const session = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Shell restart" }))
    yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "start the sleepers" }))
    yield* Effect.promise(() => client.experimental.session.wait({ sessionID: session.id }))
    const requests = Effect.sync(() => taken.map((each) => ({ at: each.at, text: readable(each.body) })))
    // Both run: the background one's id came back, and the foreground one's call answered the fork's running handle.
    yield* until(requests, (all) => all.some((each) => HELD.test(each.text)), "the foreground shell's call never answered its running handle", 30_000)
    const before = yield* Clock.currentTimeMillis
    const held = Number(Option.getOrElse(Option.fromNullishOr(HELD.exec(told(yield* requests, 0).join("\n"))?.[1]), () => "NaN"))
    if (ending === "kill") process.kill(yield* pidOf(service), "SIGKILL")
    if (ending === "stop") expect(yield* opencode("service", "stop")).toMatchObject({ code: 0 })
    expect(yield* opencode("service", Option.getOrElse(Option.liftPredicate("restart", () => ending === "restart"), () => "start"))).toMatchObject({ code: 0 })
    // What still runs once the next server is up: after a restart both shells, after a stop or a SIGKILL neither.
    const foreground = yield* running(FOREGROUND, work)
    const background = yield* running(BACKGROUND, work)
    // Each shell's end, as the fork tells it: its exit after a restart, its loss after a stop or a SIGKILL.
    const end = (command: string, code: number) => Option.getOrElse(Option.liftPredicate(ended(command, code), () => ending === "restart"), () => notice(command))
    for (const [command, code] of [[BACKGROUND, 7], [FOREGROUND, 5]] as const)
      yield* until(requests, (all) => told(all, before).some((each) => end(command, code).test(each)), `the end or loss (${ending}) of \`${command}\` never reached the session`, 90_000)
    // Each later request carries the whole transcript: the last one holds every letter and notice the session got.
    const last = told(yield* requests, before).at(-1) ?? ""
    return { held, foreground, background, letters: [...last.matchAll(LETTER)].length, before }
  })

/** The text of each request the scripted model took after `after`, in order. */
const told = (all: ReadonlyArray<{ readonly at: number; readonly text: string }>, after: number) =>
  all.values().filter((each) => each.at > after).map((each) => each.text).toArray()

/** What the next server finds of both shells: the restart hands the daemon over, so they run on; a stop or a SIGKILL takes them down. */
const TOLD = {
  restart: "both run on and their ends are told",
  stop: "neither is left and the fork's notice says each was cancelled",
  kill: "neither is left and the fork's notice says each was cancelled",
} as const

describe.skipIf(!forkRuns)("what a root's shells started, when its server goes", () => {
  const kept = keptScratch(forkRuns, "shell-restart-")
  for (const ending of ["restart", "stop", "kill"] as const)
    it.scopedLive.layer(Platform)(
      `law: after a ${ending} of the server, the root's foreground shell is the fork's, as the background one is: ${TOLD[ending]}, and no handle's letter is written`,
      () =>
        Effect.gen(function* () {
          const told = yield* lost(kept.dir("w"), ending)
          // Law K1: the foreground call answered the fork's running handle within the hold, before the server went.
          expect(told.held).toBeGreaterThan(0)
          expect(told.held).toBeLessThanOrEqual(HOLD_MS)
          // After a restart the fork still owns both shells: the daemon was handed over and each still runs.
          expect(told.foreground).toBe(Number(ending === "restart"))
          expect(told.background).toBe(Number(ending === "restart"))
          // No kernel handle held the shell, so the next server writes no handle's letter of a lost call.
          expect(told.letters).toBe(0)
        }),
      hangGuard("fork-session"),
    )
})
