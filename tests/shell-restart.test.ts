// @reads cmd/*
// accept: deep (a fork service from source started, then restarted, stopped or killed and started again while two shells run)
// Nothing a kept call started outlives its handle unreported. A shell a kept kernel call started is stopped when
// its handle is lost, and its one letter says so; a shell the fork itself still owns and reports is not touched.
//
// The fork runs from source in a scratch HOME on a scripted model, with the kernel and the wakes; the service
// starts through the CLI as the daily install does. The scripted model starts two shells through the kernel:
// one in the background (the fork's own job: the call answers with its id, so no handle holds it) and one in
// the foreground that outlasts the cell's bound (kept as a kernel handle, which records the shell from the
// fork's `shell.created`). Then the server goes, by `service restart` (the fork hands its process daemon to the
// next server, so both shells run on), by `service stop` or by SIGKILL, and the next one starts.
// - The kept shell: no process of it is left, and the session holds one letter for its handle, which names its
//   command, its start and when it was lost, says it was still running and was stopped (after a restart) or had
//   already ended (the stop and the SIGKILL take the daemon down), and that nothing was rerun.
// - The background shell: after a restart it still runs once the kept one is reaped, and its end, with its exit
//   code, reaches the session; after a stop or a SIGKILL the fork's notice says it was cancelled.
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

/** Each shell runs past the server's end and the next one's start. */
const BACKGROUND = "sleep 50; exit 7"
const KEPT = "sleep 120; exit 5"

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

/** The scripted model: a title, then the background shell, then the kept one, then a word for each turn after. */
const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Restart")
  if (!body.includes("call_bg")) return kernel("call_bg", `await tools.shell({ command: ${toJson(BACKGROUND)}, background: true, description: "Background sleeper" })`)
  if (!body.includes("call_kept")) return kernel("call_kept", `await tools.shell({ command: ${toJson(KEPT)}, description: "Foreground sleeper" })`)
  return say("Noted.")
}

/** A request body as the model reads its strings. */
const readable = (body: string) => body.replaceAll("\\n", "\n").replaceAll('\\"', '"')
const TIME = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ`
/** What the next server tells of each shell: the fork's notice of the background one, the handle's letter of the kept one. */
const NOTICE = new RegExp(`state="cancelled" command="${BACKGROUND}">[^<]*cancelled because the server restarted[^<]*Nothing was rerun`)
const LETTER = new RegExp(
  `- h_\\w+ call shell \`${KEPT}\` started (${TIME}): lost at (${TIME}): its server went \\(a stop, a kill or a restart\\); ([^;]+); nothing was rerun: check what it did`,
  "g",
)
/** The background shell's end, as the fork's notice tells it. */
const ENDED = new RegExp(`state="completed" command="${BACKGROUND}">[^<]*exited 7`)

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
    // Both run: the background one's id came back, and the kept one's cell was cut with it as a handle.
    yield* until(requests, (all) => all.some((each) => each.text.includes("call_kept") && each.text.includes("still running")), "the kept shell never became a handle", 30_000)
    const before = yield* Clock.currentTimeMillis
    if (ending === "kill") process.kill(yield* pidOf(service), "SIGKILL")
    if (ending === "stop") expect(yield* opencode("service", "stop")).toMatchObject({ code: 0 })
    expect(yield* opencode("service", Option.getOrElse(Option.liftPredicate("restart", () => ending === "restart"), () => "start"))).toMatchObject({ code: 0 })
    const told = (all: ReadonlyArray<{ readonly at: number; readonly text: string }>) => all.values().filter((each) => each.at > before).map((each) => each.text).toArray()
    yield* until(requests, (all) => told(all).some((each) => [...each.matchAll(LETTER)].length > 0), "the next server never told the kept shell's loss", 60_000)
    const kept = yield* running(KEPT, work)
    const background = yield* running(BACKGROUND, work)
    // Each later request carries the whole transcript: the last one holds every letter the session got.
    const last = told(yield* requests).at(-1) ?? ""
    const letters = [...last.matchAll(LETTER)].map((match) => ({ started: String(match[1]), lostAt: String(match[2]), found: String(match[3]) }))
    // The background shell's end: its exit after a restart, the fork's notice of its loss after a stop or a SIGKILL.
    const end = Option.getOrElse(Option.liftPredicate(ENDED, () => ending === "restart"), () => NOTICE)
    yield* until(requests, (all) => told(all).some((each) => end.test(each)), `the background shell's end or loss (${ending}) never reached the session`, 90_000)
    return { letters, kept, background, before }
  })

/** What the reap finds of the kept shell: the restart hands the daemon over, so it still runs; a stop or a SIGKILL takes it down. */
const FOUND = { restart: "it was still running and was stopped", stop: "it had already ended", kill: "it had already ended" } as const

describe.skipIf(!forkRuns)("what a kept call started, when its server goes", () => {
  const kept = keptScratch(forkRuns, "shell-restart-")
  for (const ending of ["restart", "stop", "kill"] as const)
    it.scopedLive.layer(Platform)(
      `law: after a ${ending} of the server, no process of the kept shell is left, its one letter says ${FOUND[ending]}, and the background shell is the fork's`,
      () =>
        Effect.gen(function* () {
          const told = yield* lost(kept.dir("w"), ending)
          expect(told.kept).toBe(0)
          expect(told.letters.map((letter) => letter.found)).toEqual([FOUND[ending]])
          expect(told.letters.every((letter) => letter.started <= letter.lostAt && Date.parse(letter.started) < told.before)).toBe(true)
          // After a restart the fork still owns the background shell: the reap left it running.
          expect(told.background).toBe(Number(ending === "restart"))
        }),
      hangGuard("fork-session"),
    )
})
