// An agy worker over ACP, started from OpenCode with the acp_agent tool: the
// scripted parent starts a worker whose prompt is a cell's code, the worker's
// agent calls its one tool (the kernel cell, in the worker's own child
// session), the cell writes a file with the host's write tool, and the
// worker's answer comes back to the parent as a background result; the parent
// lists its workers (with agy's counted usage), starts one that never answers
// and stops it, and the run looks for any agy or tool server process left.
//
// By default the agent is scenarios/fake-agy.ts. With ACP_REAL=1 it is the
// real `agy` on the owner's agy login (one small request), asked to write
// the file through its cell (on the logins ACP_LOGINS names, else ~/.local/state/opencode-agy); the stop step is left out.
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out bunx opencode-drive run scenarios/acp-agent.ts
//
// It writes, under SCENARIO_OUT: `file.txt` (the file the cell wrote, or
// "missing"), `request.json` (the parent's last model request, which holds
// the tool answers and background results it received), `left.txt` (the
// command lines of the agy and tool server processes left after the stop;
// empty expected), `final.txt` (the last frame), and `done.timeout.txt` when
// the run does not finish.
import { BunServices } from "@effect/platform-bun"
import { Array as Arr, Effect, FileSystem, Layer, Option, Path, Ref, Schedule, Schema, Stream } from "effect"
import { Base64 } from "effect/encoding"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

const env = (name: string) => Option.fromUndefinedOr(import.meta.env[name])
/** The repository: ACP_ROOT when the runner names it, else the folder the run started in (run from the repository). */
const root = Option.getOrElse(Option.orElse(env("ACP_ROOT"), () => env("PWD")), () => ".")
const out = Option.getOrElse(env("SCENARIO_OUT"), () => "out")
const real = Option.contains(env("ACP_REAL"), "1")
const acpDir = `${out}/acp`
/** The fake agy's logins: one, `main`, signed in (the fake keeps its sign-in as a marker in its HOME). The real agy uses the owner's. */
const loginsDir = `${out}/logins`
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface Frame {
  readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string }> }>
}
const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

const ASK = "Have agy write the file."
const FILE = Option.getOrElse(Option.map(Option.liftPredicate(real, Boolean), () => "agy-real.txt"), () => "agy-fake.txt")
const CODE = `await tools.write({ path: "${FILE}", content: "written by agy\\n" })`
const PROMPT = Option.getOrElse(
  Option.map(Option.liftPredicate(real, Boolean), () => `Write the file ${FILE} in your working folder with your cell, running exactly this code: ${CODE}\nThen end your turn with one short sentence.`),
  () => CODE,
)
const STARTED = "The worker is running."
const DONE = "Both workers are accounted for."
const LETTER = /<background-result kind=\\"subagent\\" sessionID=/
const HUNG = /sessionID: (ses_[A-Za-z0-9]+)\)/g
const AGENT = Option.getOrElse(
  // The real agy runs on the owner's agy logins (the driver gives OpenCode a state folder of its own, so they are named).
  Option.map(Option.liftPredicate(real, Boolean), () => ({ dir: acpDir, logins: Option.getOrElse(env("ACP_LOGINS"), () => `${Option.getOrElse(env("HOME"), () => "")}/.local/state/opencode-agy`) })),
  () => ({ dir: acpDir, logins: loginsDir, agy: ["bun", `${root}/scenarios/fake-agy.ts`] }),
)

/** A kernel cell that calls acp_agent with `input` (the kernel is the agent's runtime, as daily loads it). */
const call = (id: string, input: Schema.JsonObject): Stream.Stream<Llm.Output> =>
  Stream.make(Llm.toolCall({ index: 0, id, name: "kernel", input: { code: `await tools.acp_agent(${encode(input)})` } }), Llm.finish("tool-calls"))
const say = (words: string): Stream.Stream<Llm.Output> => Stream.make(Llm.text(words), Llm.finish())

/** The parent's next answer to a request whose JSON is `s`. */
const answer = (s: string, directory: string): Stream.Stream<Llm.Output> => {
  if (s.includes("You name conversations")) return say("agy worker")
  if (!s.includes("call_start")) return call("call_start", { action: "start", description: `worker agy r1 — write the file (lane: ${directory})`, prompt: PROMPT })
  if (!LETTER.test(s)) return say(STARTED)
  if (!s.includes("call_list")) return call("call_list", { action: "list" })
  if (real) return say(DONE)
  if (!s.includes("call_hang")) return call("call_hang", { action: "start", description: "worker agy r2 — never answers", prompt: "HANG" })
  if (!s.includes("call_stop"))
    return call("call_stop", { action: "stop", sessionID: Option.getOrElse(Arr.last(Arr.map([...s.matchAll(HUNG)], (match) => String(match[1]))), () => "") })
  return say(DONE)
}

const Registration = Schema.fromJsonString(Schema.Struct({ url: Schema.String, password: Schema.optionalKey(Schema.String) }))

/**
 * Open a second location on the server, as an installed server keeps its resident location loaded beside the
 * project: the server loads every plugin once more there, so two acp-agent instances serve the one spool.
 * It asks the server for that location (`GET /api/location`, as the installed launcher does), from the service registration the driver's server wrote,
 * and writes `resident.txt`, the answer's status (the run's end writes `loads.txt`, how often the server loaded acp-agent).
 */
const resident = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const artifacts = path.join(directory, "..")
    const place = path.join(artifacts, "resident")
    yield* fs.makeDirectory(place, { recursive: true })
    yield* fs.writeFileString(path.join(place, "opencode.json"), encode({ experimental: { location_idle_timeout: false } }))
    const state = path.join(artifacts, "home", ".local", "state", "opencode")
    const names = (yield* fs.readDirectory(state)).filter((name) => /^service(-[^.]+)?\.json$/.test(name)).toSorted()
    const registration = yield* Schema.decodeUnknownEffect(Registration)(yield* fs.readFileString(path.join(state, Option.getOrElse(Arr.head(names), () => "service.json"))))
    const auth = Option.map(Option.fromUndefinedOr(registration.password), (password) => ({ authorization: `Basic ${Base64.encode(`opencode:${password}`)}` }))
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(`${registration.url}/api/location`).pipe(
        HttpClientRequest.setHeaders({ "x-opencode-directory": encodeURIComponent(place), ...Option.getOrElse(auth, () => ({})) }),
      ),
    )
    yield* fs.writeFileString(`${out}/resident.txt`, String(response.status))
  }).pipe(Effect.orDie)

export default OpenCodeDriver.use(
  {
    opencode: Option.getOrUndefined(Option.map(env("OPENCODE_DEV"), (dev) => ({ dev }))),
    config: { autoupdate: false, username: "Demo", plugins: [`${root}/cmd/kernel`, `${root}/cmd/orchestrate`, { package: `${root}/cmd/acp-agent`, options: AGENT }] },
    tuiConfig: { animations: false, tabs: { mode: "off" } },
    tui: { viewport: { cols: 120, rows: 40 } },
    llm: { settlementTimeout: 180_000 },
    project: { git: true, files: { "README.md": "agy scenario\n" } },
  },
  ({ ui, llm, directory }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const last = yield* Ref.make("")
      if (!real) {
        yield* fs.makeDirectory(path.join(loginsDir, "main"), { recursive: true, mode: 0o700 })
        yield* fs.makeDirectory(path.join(loginsDir, "main", ".gemini", "antigravity-cli"), { recursive: true })
        yield* fs.writeFileString(path.join(loginsDir, "main", ".gemini", "antigravity-cli", "fake-agy-signed-in"), "")
      }
      yield* llm.serve((req) => {
        const s = encode(req)
        return Stream.unwrap(Effect.as(Effect.when(Ref.set(last, s), Effect.succeed(!s.includes("You name conversations"))), answer(s, directory)))
      })
      yield* resident(directory)
      yield* ui.submit(ASK)
      yield* ui.capture().pipe(
        Effect.flatMap((frame) => Effect.when(Effect.fail("pending"), Effect.succeed(!text(frame).includes(DONE)))),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: Number(Option.getOrElse(env("ACP_WAIT_TICKS"), () => "1800")) }),
        Effect.tapError(() =>
          ui.capture().pipe(
            Effect.flatMap((frame) => fs.writeFileString(`${out}/done.timeout.txt`, text(frame))),
            // The server's log, beside the project the driver made, for what the plugin said.
            Effect.andThen(Effect.flatMap(Ref.get(last), (s) => fs.writeFileString(`${out}/request.json`, s))),
            Effect.andThen(fs.copyFile(path.join(directory, "..", "logs", "opencode", "log", "opencode-local.log"), `${out}/server.log`).pipe(Effect.ignore)),
          ),
        ),
      )
      const file = path.join(directory, FILE)
      const written = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => "missing"))
      yield* fs.writeFileString(`${out}/file.txt`, written)
      yield* fs.writeFileString(`${out}/request.json`, yield* Ref.get(last))
      const left = yield* spawner.string(ChildProcess.make("pgrep", ["-fl", acpDir], { forceKillAfter: "5 seconds" })).pipe(Effect.orElseSucceed(() => ""))
      yield* fs.writeFileString(`${out}/left.txt`, left)
      yield* fs.writeFileString(`${out}/final.txt`, text(yield* ui.capture()))
      yield* fs.copyFile(path.join(directory, "..", "logs", "opencode", "log", "opencode-local.log"), `${out}/server.log`).pipe(Effect.ignore)
      const log = yield* fs.readFileString(`${out}/server.log`).pipe(Effect.orElseSucceed(() => ""))
      yield* fs.writeFileString(`${out}/loads.txt`, String(log.split("\n").filter((line) => line.includes("loading plugin") && line.includes("acp-agent")).length))
    }).pipe(Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer))),
)
