// The kernel on engine "luau", end to end on the scratch server with the contract's line-JSON fake as its worker
// (Knobs.kernel): the model reads the Luau description; a cell prints and returns; a tool call goes out and back; an
// attach is refused with the words; reset empties the kernel; a worker killed under a cell is reported, and the next
// cell starts a new one naming the global it lost. With engine "luau" and no worker the plugin refuses its options, and
// the server runs on without the kernel. A cell's code is the fake's JSON steps (contract/line-json-fake.ts).
import { Array as Arr, Effect, FileSystem, Match, Option, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ATTACH_REFUSED } from "../../mods/kernel/line-json.ts"
import { context, kernelCall, prompt, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Server } from "../runner/server.ts"

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A kernel call of the context that ended: completed, its content; or an error, its message. */
const Ended = Schema.Union([
  Schema.Struct({ name: Schema.Literal("kernel"), state: Schema.Struct({ status: Schema.Literal("completed"), content: Schema.Array(Schema.Unknown) }) }),
  Schema.Struct({ name: Schema.Literal("kernel"), state: Schema.Struct({ status: Schema.Literal("error"), error: Schema.Struct({ message: Schema.String }) }) }),
])
const decodeEnded = Schema.decodeUnknownOption(Ended)
const isText = Schema.is(Schema.Struct({ text: Schema.String }))
const decodeParts = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))
/** The session's context (GET /api/session/{id}/context): its messages, oldest first, each with its content. */
const decodeContext = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ content: Schema.optional(Schema.Unknown) })) })))

/** Every kernel call of the context that ended, oldest first: its text, or the error's message. */
const endedCalls = (text: string) =>
  Option.match(decodeContext(text), { onNone: () => [], onSome: (context) => context.data })
    .flatMap((message) => Option.getOrElse(decodeParts(message.content), () => []))
    .flatMap((part) => Option.toArray(decodeEnded(part)))
    .map((part) =>
      Match.value(part.state).pipe(
        Match.when({ status: "completed" }, (state) => ({ ok: true, text: state.content.filter(isText).map((each) => each.text).join("") })),
        Match.when({ status: "error" }, (state) => ({ ok: false, text: state.error.message })),
        Match.exhaustive,
      ),
    )

/** Runs one kernel call of `steps` in session `id` and answers how it ended, once the turn is over. */
const run = (server: Server, id: string, steps: ReadonlyArray<unknown>, extra: { readonly reset?: boolean } = {}) =>
  Effect.gen(function* () {
    const before = endedCalls(yield* context(server, id)).length
    yield* prompt(server, id, `verify: call kernel ${encode({ code: encode(steps), ...extra })}\nverify: say done`)
    const seen = yield* until(context(server, id), (text) => endedCalls(text).length > before, 60_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(id), 60_000)
    return Option.getOrElse(Arr.get(endedCalls(seen.value), before), () => ({ ok: false, text: "(no answer)" }))
  })

/** The command of the cell's shell call that waits: the cell is under it while it runs. */
const WAIT = "sleep 20"

/** The fake workers the server started, by pid, and whether the waiting cell's shell runs. */
const processes = (server: Server) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const all = yield* spawner.string(ChildProcess.make("/bin/ps", ["-axo", "pid=,command="], { forceKillAfter: "2 seconds" })).pipe(Effect.orElseSucceed(() => ""))
    const lines = all.split("\n")
    return {
      workers: lines.filter((line) => line.includes(`${server.tree}/opencode/mods/kernel/contract/line-json-fake.ts`)).map((line) => Number(line.trim().split(" ")[0])),
      shell: lines.some((line) => line.trim().endsWith(WAIT)),
    }
  })

const kill = (pid: number) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.exitCode(ChildProcess.make("/bin/kill", ["-KILL", String(pid)], { stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" })).pipe(Effect.ignore),
  )

const Plugins = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.Struct({ status: Schema.String }) })) }))

export const luauEngine: Scenario = {
  name: "luau-engine",
  covers: ["mods/kernel/", "cmd/kernel/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const fs = yield* FileSystem.FileSystem
    const server = yield* scratch.server
    return yield* Effect.gen(function* () {
      yield* server.restart({ ...DEFAULT_KNOBS, kernel: "luau-fake" })
      yield* fs.writeFileString(`${server.project}/note.txt`, "the notes say ship it\n").pipe(Effect.orDie)
      const id = yield* session(server)
      const printed = yield* run(server, id, [{ print: "hello from luau" }, { show: 42 }])
      const requests = yield* server.requests
      const described = requests.some((body) => body.includes("Run Luau in a persistent kernel: one Luau worker process for this session."))
      const called = yield* run(server, id, [{ call: "read", input: { path: `${server.project}/note.txt` }, as: "r" }, { showField: ["r", "content"] }])
      const attach = yield* run(server, id, [{ attach: ["a.png"] }])
      yield* run(server, id, [{ let: "g", value: 1 }])
      const reset = yield* run(server, id, [{ showVar: "g" }], { reset: true })
      yield* run(server, id, [{ let: "kept", value: 5 }])
      // A cell under a call that waits, its worker killed while it runs.
      yield* prompt(server, id, `${kernelCall(encode([{ call: "shell", input: { command: WAIT, description: "Wait" }, as: "s" }]))}\nverify: say done`)
      // The shell's own process runs once the cell's call went out (its output file under the scratch wakes the read).
      const running = yield* until(processes(server), (seen) => seen.workers.length > 0 && seen.shell, 30_000)
      yield* Effect.forEach(running.value.workers, kill, { discard: true })
      const lost = yield* until(context(server, id), (text) => endedCalls(text).length >= 7, 60_000)
      const killed = Option.getOrElse(Arr.get(endedCalls(lost.value), 6), () => ({ ok: true, text: "(no answer)" }))
      yield* until(server.get("/api/session/active"), (text) => !text.includes(id), 60_000)
      const after = yield* run(server, id, [{ show: "next" }])
      // No worker: the plugin refuses its options; the server runs on without the kernel.
      yield* server.restart({ ...DEFAULT_KNOBS, kernel: "luau-none" })
      const plugins = yield* Effect.flatMap(server.get("/api/plugin"), (text) => Schema.decodeUnknownEffect(Plugins)(text)).pipe(Effect.orDie)
      const kernel = Option.match(Arr.findFirst(plugins.data, (each) => each.id.endsWith(".kernel")), { onNone: () => "absent", onSome: (each) => each.state.status })
      const others = plugins.data.filter((each) => !each.id.endsWith(".kernel") && each.state.status !== "active")
      const logs = yield* server.logs
      const refused = logs.includes("engine \\\"luau\\\" needs `worker`") || logs.includes('engine "luau" needs `worker`')
      const other = yield* session(server)
      yield* prompt(server, other, "verify: say still here")
      const answered = yield* until(context(server, other), (text) => text.includes("still here") && text.split("still here").length > 2, 60_000)
      return outcomeOf([
        [described, "the model is offered the Luau description"],
        [printed.ok && printed.text === "hello from luau\n42", `a cell prints and returns (${encode(printed)})`],
        [called.ok && called.text.includes("the notes say ship it"), `a tool call goes out and its result comes back into the cell (${encode(called)})`],
        [!attach.ok && attach.text.includes(ATTACH_REFUSED), `an attach is refused with the words (${encode(attach)})`],
        [reset.ok && reset.text === "[kernel reset]", `reset empties the kernel: the global set before reads nothing (${encode(reset)})`],
        [!killed.ok && killed.text.includes("The kernel worker exited"), `a worker killed under a cell is reported (${encode(killed)})`],
        [after.ok && after.text.startsWith("[new kernel; 0 bindings restored, 1 lost: kept]") && after.text.endsWith("next"), `the next cell starts a new worker and names the global it lost (${encode(after)})`],
        [kernel !== "absent" && kernel !== "active" && refused, `engine "luau" with no worker: the kernel plugin is refused with the words (${kernel})`],
        [others.length === 0 && answered.held, `the server runs on without it: every other plugin active, a session answers (${others.map((each) => each.id).join(", ") || "none failed"})`],
      ])
    }).pipe(Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
  }),
}
