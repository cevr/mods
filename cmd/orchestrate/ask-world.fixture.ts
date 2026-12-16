// The world the blocking ask's laws run in (ask-outlasts-cut.sim.test.ts, ask-hold-exits.sim.test.ts), on the
// simulated host: a root that starts a worker through the subagent tool; the worker's `kernel` cells call
// `ask_orchestrator` through the kernel's tool bridge to the orchestrate and questions plugins, and a call still running
// at the cell's wait (mods/kernel/waiting.ts WAIT_MS, on the world's clock) is kept in the wakes plugin's handle
// registry. Only the worker process is stood in: its cell makes the one call and is cut at the wait, as the real
// worker's cut does (mods/kernel/worker/workers.ts, its own tests).
import { Plugin } from "@opencode/plugin/effect"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { type Answer, type CellResult, type Cut, Unfinished, Workers } from "@dotfiles/opencode-kernel/service"
import type { CallFailed } from "@dotfiles/opencode-kernel/tools"
import { WAIT_MS } from "@dotfiles/opencode-kernel/waiting"
import * as Handles from "@dotfiles/opencode-wake/handle"
import { make } from "../kernel/server.ts"
import type { Message } from "../../sim/host.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"

export const DIRECTORY = "/scratch/ask-world"
export const PIN = "2026-11-18T15:00:00Z"
export const QUESTION = "Which port should the dev server use?"
export const ASSUMED = "8080"
const ASK = { questions: [{ question: QUESTION, assume: ASSUMED }] }
/** The worker's reply once its answer came: the report its parent must get. */
export const REAL = "WORKER_REAL_REPLY"
/** What the worker says when its turn ends with its question still open. */
export const WAITING = "WORKER_STILL_WAITING"
/** A task that has the worker ask in its own call (not a cell) first. */
export const DIRECT_ASK = "Ask directly."
/** The prompt that has the worker ask again, in a new cell. */
export const ASK_AGAIN = "Ask the orchestrator again."

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const ran = (display: string): CellResult => ({ ok: true, output: display, display, truncated: false, bindings: [], attached: [] })

/**
 * The worker stood in: the cell `ask` calls ask_orchestrator through the kernel's bridge and waits for it as long as
 * the cell's wait. A call still running then is a handle either way, as the real worker's: the kernel's hold of the
 * call answers first (its `call` handle; the await throws StillRunning), or the cut keeps it (the cut's `detach`).
 */
const askingWorkers = Layer.sync(Workers, () => {
  const alive = new Set<string>()
  let next = 0
  return Workers.of({
    alive: (session) => Effect.sync(() => alive.has(session)),
    start: (session) => Effect.sync(() => void alive.add(session)),
    evaluate: (session, cell) =>
      Effect.gen(function* () {
        if (cell.source !== "ask") return ran("ran")
        const ended = yield* Deferred.make<Answer, CallFailed>()
        const wait = Math.min(WAIT_MS, cell.waitMs ?? WAIT_MS)
        const call = yield* cell.call("ask_orchestrator", ASK, { explicit: false, remainingMs: wait }).pipe(Effect.exit, Effect.flatMap((exit) => Deferred.done(ended, exit)), Effect.forkDetach)
        const inTime = yield* Deferred.await(ended).pipe(Effect.timeoutOption(wait), Effect.option, Effect.map(Option.flatten))
        // The kernel kept the call past its hold (a `call` handle): the worker's await throws StillRunning, and the cell ends.
        if (Option.isSome(inTime) && Unfinished.is(inTime.value)) return ran(`StillRunning: ask_orchestrator → ${inTime.value.handle}: still running after the hold`)
        if (Option.isSome(inTime)) return ran(encodeJson(inTime.value))
        next += 1
        const handle = `h_${next}`
        alive.delete(session)
        const cut: Cut = {
          reason: "waiting",
          detached: [{ name: "ask_orchestrator", input: ASK, handle, startedAt: 0, result: Deferred.await(ended), interrupt: Fiber.interrupt(call).pipe(Effect.asVoid) }],
          interrupted: [],
          finished: [],
          started: [],
          calls: [{ name: "ask_orchestrator", input: ASK, state: "pending", handle }],
          maps: [],
          sleeps: 0,
        }
        return { ...ran(""), cut, snapshot: { bindings: [], omitted: [] } }
      }),
    snapshot: () => Effect.succeed({ bindings: [], omitted: [] }),
    restore: () => Effect.succeed([]),
    reopen: () => Effect.succeedNone,
    stop: (session) => Effect.sync(() => void alive.delete(session)),
  })
})

const kernel = make(
  (ctx) =>
    Layer.mergeAll(
      askingWorkers,
      OpenCodeSnapshots.layer(ctx.storage),
      OpenCodeSessions.fromContext(ctx),
      FileStoreFiles.layer,
      OpenCodeCellTimes.layer(ctx.storage),
      OpenCodeCellTimes.noticesFromContext(ctx),
    ),
  () => Stream.never,
)

const Held = Schema.Struct({ held: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, sessionID: Schema.String }))) })
const Listed = Schema.Struct({ handles: Schema.Array(Schema.Struct({ id: Schema.String, tool: Schema.optional(Schema.String), state: Schema.String })) })

/** The worker's model: a cell for each ask it was told to make, then its reply: the real one once an answer came after its last cell. */
const workerScript = (request: World.Request) => {
  if (request.text.includes(DIRECT_ASK) && !request.text.includes("call_direct")) return World.call("call_direct", "ask_orchestrator", ASK)
  const wanted = 1 + request.text.split(ASK_AGAIN).length - 1
  const made = new Set(Array.from(request.text.matchAll(/call_cell_(\d+)/g), (match) => match[1])).size
  if (made < wanted) return World.call(`call_cell_${made + 1}`, "kernel", { code: "ask" })
  const after = request.text.slice(request.text.lastIndexOf(`call_cell_${made}`))
  // The answer reached the worker: as its letter, or as the kept call's end, whose value it reads from the handle.
  if (after.includes("A: 3000") || /ask_orchestrator .*: succeeded/.test(after)) return World.say(REAL)
  return World.say(WAITING)
}

/** The world: the plugins, a fixture holding each plugin context (for a stop), and the root whose worker asked. */
export const boot = (seed: number, task = "Pick the port.") =>
  Effect.gen(function* () {
    const ids = { root: "" }
    const ctxs: Array<Plugin.Context> = []
    const world = World.make({
      seed,
      start: Date.parse(PIN),
      script: (request) => {
        if (request.kind === "title") return World.say("ask")
        if (request.sessionID === ids.root) {
          if (!request.text.includes("call_spawn")) return World.call("call_spawn", "subagent", { agent: "worker", description: "worker probe", prompt: task })
          return World.say("root noted")
        }
        return workerScript(request)
      },
    })
    yield* world.load(Plugins.questions, { directory: DIRECTORY })
    yield* world.load(Plugins.orchestrate(), { directory: DIRECTORY, options: { now: PIN } })
    yield* world.load(Plugins.wake(world), { directory: DIRECTORY, options: { backstop: "off" } })
    yield* world.load(kernel, { directory: DIRECTORY, options: { codeOnly: false } })
    yield* world.load(Plugin.define({ id: "fixture.context", effect: (ctx) => Effect.sync(() => void ctxs.push(ctx)) }), { directory: DIRECTORY })
    ids.root = yield* world.session(DIRECTORY)
    yield* world.prompt(ids.root, "go")
    yield* world.advance(20_000)
    const root = ids.root
    const worker = world.asked().find((asked) => asked.sessionID !== root)?.sessionID ?? ""
    /** The worker's reports in its parent, each its text. */
    const reports = () =>
      world
        .messages(root)
        .filter((message): message is Extract<Message, { readonly type: "synthetic" }> => message.type === "synthetic")
        .map((message) => message.text)
        .filter((text) => text.includes("background-result") && text.includes(worker))
    /** The worker's questions put to its root and still open, by id. */
    const held = () =>
      world.rpc(QUESTIONS.id, "open", { sessionIDs: [root, worker] }).pipe(Effect.map((open) => Option.getOrElse(Option.fromUndefinedOr(Schema.decodeUnknownSync(Held)(open).held), () => []).map((row) => row.id)))
    /** The root answers each open question of the worker with "3000". */
    const answerAll = Effect.flatMap(held(), (ids) => world.tool(root, "answer_subagent", { answers: ids.map((id) => ({ id: `${worker}:${id}`, text: "3000" })) }))
    const answer = world.tool(root, "answer_subagent", { answers: [{ id: `${worker}:q1`, text: "3000" }] })
    /** The worker's handles in the wakes' registry, each with its tool and phase. */
    const handles = world.rpc(Handles.HANDLES.id, "list", { sessionID: worker }).pipe(Effect.map((listed) => Schema.decodeUnknownSync(Listed)(listed).handles))
    /** The owner stops a session (the TUI's interrupt), through the newest plugin context. */
    const stop = (sessionID: string) => Effect.suspend(() => Option.match(Option.fromUndefinedOr(ctxs.at(-1)), { onNone: () => Effect.void, onSome: (ctx) => ctx.session.stop({ sessionID: Schema.decodeUnknownSync(SessionID)(sessionID) }).pipe(Effect.ignore) }))
    const running = (sessionID: string) => world.sessions.get(sessionID)?.running === true
    return { world, root, worker, reports, held, answer, answerAll, handles, stop, running }
  })

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
