// @reads all
// @reads-reason computed read at mods/wake/cron/fire.ts: Effect.tryPromise(() => Bun.file(file).text()), the service file the owner's environment names
// The owner's outside steer on a real server whose plugins have not loaded: the
// fork's own `serve --service` in a scratch HOME, run from that HOME (its own
// location, where a call that names none goes), with the wakes server plugin
// (OS jobs kept in memory). A held start is latched in a project directory;
// the service restarts, so no location has loaded its plugins; then the
// owner's command (`bun cmd/wake/steer.ts withdraw <child>`, its `main` in the
// owner's environment) runs once and must withdraw it on that first try: it
// reads the child's location from the session and asks that location's wakes
// again until they load (mods/wake/cron/steer.ts). The call the docs named
// before, with no location, is not answered there. The model is a closed
// loopback port: the parent's letter wakes it into a turn that reaches no
// provider. The stand-in world's retries and refusals are mods/wake/cron/steer.test.ts's.
import { describe } from "bun:test"
import { Clock, Effect, FileSystem, Option, Ref, Schedule, Schema, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { HttpClient, HttpClientRequest } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import { main } from "../cmd/wake/steer.ts"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { forkProcessCommand } from "./scratch-child.ts"
import { matchingInput } from "./read-path.ts"
import { ready, type Service } from "./service.ts"
import { hangGuard } from "./hang-guard.ts"

const HOUR = 3_600_000
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeCreated = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }))
const decodeLatched = Schema.decodeUnknownEffect(Schema.Struct({ output: Schema.Struct({ outcome: Schema.Literal("latched"), id: Schema.String, child: Schema.String }) }))
const decodeBare = Schema.decodeUnknownEffect(Schema.Struct({ type: Schema.String }))
const decodeMarked = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.Struct({ metadata: Schema.Struct({ latch: Schema.Struct({ cancelledAt: Schema.Number }) }) }) }))

const authorization = (service: Service) => ({ authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` })

describe.skipIf(!forkRuns)("the owner's outside steer on a server whose plugins have not loaded", () => {
  const kept = keptScratch(forkRuns, "wake-steer-")
  it.scopedLive.layer(Platform)(
    "`steer.ts withdraw <child>` withdraws a latched start on its first run, and its child reads cancelled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const { fork } = yield* ENV
        const root = yield* fs.realPath(kept.dir("t"))
        const home = `${root}/home`
        const project = `${root}/work/app`
        for (const dir of [project, `${home}/.config/opencode`, `${home}/.local/state`, `${root}/tmp`]) yield* fs.makeDirectory(dir, { recursive: true })
        yield* fs.writeFileString(
          `${home}/.config/opencode/opencode.json`,
          toJson({
            model: "closed/closed-model",
            providers: {
              closed: {
                name: "Closed",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "http://127.0.0.1:9/v1", apiKey: "none" },
                models: { "closed-model": { name: "Closed", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } } },
              },
            },
            plugins: [{ package: matchingInput("cmd/wake"), options: { backstop: "off" } }],
          }),
        )
        const env = {
          HOME: home,
          TMPDIR: `${root}/tmp`,
          XDG_CONFIG_HOME: `${home}/.config`,
          XDG_DATA_HOME: `${home}/.local/share`,
          XDG_STATE_HOME: `${home}/.local/state`,
          XDG_CACHE_HOME: `${home}/.cache`,
          OPENCODE_DB: `${root}/opencode.db`,
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_FREE_MODELS: "1",
        }
        const launch = forkLaunch(fork, process.execPath)
        const serviceFile = `${home}/.local/state/opencode/service-local.json`
        /** The service, run from HOME, in a scope of its own: a call that names no location goes to HOME's. */
        const serve = Effect.gen(function* () {
          const server = yield* spawner.spawn(forkProcessCommand([fork, home, ["serve", "--service", "--port", "0"], { ...env, ...launch.env }], { stdout: "ignore" }))
          const stderr = yield* Ref.make("")
          yield* server.stderr.pipe(
            Stream.decodeText(),
            Stream.runForEach((text) => Ref.update(stderr, (seen) => (seen + text).slice(-2_000))),
            Effect.ignore,
            Effect.forkScoped,
          )
          const said = yield* Ref.get(stderr)
          return yield* Effect.promise(() => ready(serviceFile, () => `the service (${said})`))
        })
        const call = (service: Service, request: HttpClientRequest.HttpClientRequest) =>
          HttpClient.execute(request.pipe(HttpClientRequest.setHeaders(authorization(service))))
        const post = (service: Service, route: string, body: { readonly input: unknown } | { readonly title: string }) =>
          call(service, HttpClientRequest.post(new URL(route, service.url)).pipe(HttpClientRequest.bodyText(toJson(body), "application/json")))
        const at = `location[directory]=${encodeURIComponent(project)}`

        // A held start, latched in the project: its parent, and the wakes' latch with the child they make.
        const now = yield* Clock.currentTimeMillis
        const { parent, latched } = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* serve
            const parent = (yield* decodeCreated(yield* (yield* post(first, `/api/session?${at}`, { title: "Orchestrator" })).json)).data.id
            const latch = post(first, `/api/rpc/dotfiles-opencode.wake/latch?${at}`, {
              input: {
                sessionID: parent,
                subagent: { agent: "implementor", description: "Add the export", prompt: "Add the CSV export.", model: "closed/closed-model", from: "build", messageID: "msg_parent", callID: "call_1" },
                hold: "pace",
                reason: "closed's pool is held",
                opensAt: now + HOUR,
                recheckAt: now + HOUR,
                context: { background: true },
              },
            }).pipe(Effect.flatMap((response) => response.json), Effect.flatMap(decodeLatched))
            // Until the project's plugins load, the wakes are not there to ask.
            const latched = (yield* latch.pipe(Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 240 }))).output
            return { parent, latched }
          }),
        )

        // A fresh server: no location has loaded its plugins.
        const second = yield* serve
        // The call the docs named before (`opencode api POST /api/rpc/dotfiles-opencode.wake/withdraw`, no location)
        // reaches HOME's location, whose plugins load on that first request: it is not answered.
        const bare = yield* post(second, "/api/rpc/dotfiles-opencode.wake/withdraw", { input: { child: latched.child } })
        expect([bare.status, (yield* decodeBare(yield* bare.json)).type]).toEqual([400, "rpc.unavailable"])

        // The owner's command, once, as `bun cmd/wake/steer.ts withdraw <child>` runs it. A build from source
        // registers service-local.json, where the owner's release registers service.json.
        const owner = { ...env, OPENCODE_SERVICE_FILE: serviceFile }
        const lines = yield* Ref.make<ReadonlyArray<string>>([])
        const print = (line: string) => Ref.update(lines, (seen) => [...seen, line])
        expect(yield* main(["withdraw", latched.child], owner, print)).toBe(0)
        expect(yield* Ref.get(lines)).toEqual([`withdrawn: ${latched.child}'s start (latch ${latched.id}, parent ${parent}) never runs`])

        // The wakes dropped the latch and marked its child cancelled; a second withdrawal finds none.
        const marked = yield* call(second, HttpClientRequest.get(new URL(`/api/session/${latched.child}`, second.url))).pipe(Effect.flatMap((response) => response.json), Effect.flatMap(decodeMarked))
        expect(Option.isSome(Option.liftPredicate(marked.data.metadata.latch.cancelledAt, (at) => at >= now))).toBe(true)
        yield* Ref.set(lines, [])
        expect(yield* main(["withdraw", latched.child], owner, print)).toBe(1)
        expect(yield* Ref.get(lines)).toEqual([expect.stringContaining("not steered: ")])
      }),
    hangGuard("fork-turn"),
  )
})
