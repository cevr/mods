// @reads all
// @reads-reason computed read at mods/kernel/filestore/files.ts: const info = yield* Effect.tryPromise({ try: () => stat(path), catch: unreadable })
// A subagent's question to its orchestrator, asked from a kernel cell, that nobody answers within the cell's wait
// (the kernel's cut, mods/kernel/waiting.ts WAIT_MS, on the world's clock), on the simulated host: the cut keeps the
// call as a handle and the asker's turn ends, yet the asker stays blocked. Its parent gets no report while the
// question is open; the answer, when it comes, is the asker's next input, and its reply after it is its one report.
// The same holds across a restart in the middle of the wait.
//
// The path is the real server's: the root's `subagent` call starts the worker, whose `kernel` call runs a cell that
// calls `ask_orchestrator` through the kernel's tool bridge to the orchestrate and questions plugins; a cut keeps it
// in the wakes plugin's handle registry. Only the worker process is stood in: its cell makes the one call and is cut
// at the wait, as the real worker's cut does (mods/kernel/worker/workers.ts, its own tests).
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { ASK_ORCHESTRATOR_TOOL } from "@dotfiles/opencode-questions/kept"
import { ASK_ORCHESTRATOR } from "@dotfiles/opencode-orchestrate/asking"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { type Answer, type CellResult, type Cut, Unfinished, Workers } from "@dotfiles/opencode-kernel/service"
import type { CallFailed } from "@dotfiles/opencode-kernel/tools"
import { WAIT_MS } from "@dotfiles/opencode-kernel/waiting"
import { make } from "../kernel/server.ts"
import type { Message } from "../../sim/host.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/ask-outlasts-cut.sim.test.ts")

const DIRECTORY = "/scratch/ask-outlasts-cut"
const PIN = "2026-11-18T15:00:00Z"
const QUESTION = "Which port should the dev server use?"
const ASSUMED = "8080"
const ASK = { questions: [{ question: QUESTION, assume: ASSUMED }] }
/** The worker's reply once its answer came: the report its parent must get. */
const REAL = "WORKER_REAL_REPLY"
/** What the worker says when its turn ends with its question still open. */
const WAITING = "WORKER_STILL_WAITING"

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

const Held = Schema.Struct({ held: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String }))) })

/** A root that starts a worker through the subagent tool; the worker runs one cell that asks, and is cut at its wait. */
const boot = (seed: number) =>
  Effect.gen(function* () {
    const ids = { root: "" }
    const world = World.make({
      seed,
      start: Date.parse(PIN),
      script: (request) => {
        if (request.kind === "title") return World.say("ask")
        if (request.sessionID === ids.root) {
          if (!request.text.includes("call_spawn")) return World.call("call_spawn", "subagent", { agent: "worker", description: "worker probe", prompt: "Pick the port." })
          return World.say("root noted")
        }
        if (!request.text.includes("call_cell")) return World.call("call_cell", "kernel", { code: "ask" })
        // The answer reached the worker: as its letter, or as the kept call's end, whose value it reads from the handle.
        if (request.text.includes("A: 3000") || /ask_orchestrator .*: succeeded/.test(request.text)) return World.say(REAL)
        return World.say(WAITING)
      },
    })
    yield* world.load(Plugins.questions, { directory: DIRECTORY })
    yield* world.load(Plugins.orchestrate(), { directory: DIRECTORY, options: { now: PIN } })
    yield* world.load(Plugins.wake(world), { directory: DIRECTORY, options: { backstop: "off" } })
    yield* world.load(kernel, { directory: DIRECTORY, options: { codeOnly: false } })
    ids.root = yield* world.session(DIRECTORY)
    yield* world.prompt(ids.root, "go")
    yield* world.advance(20_000)
    const worker = world.asked().find((asked) => asked.sessionID !== ids.root)?.sessionID ?? ""
    /** The worker's reports in its parent, each its text. */
    const reports = () => world
        .messages(ids.root)
        .filter((message): message is Extract<Message, { readonly type: "synthetic" }> => message.type === "synthetic")
        .map((message) => message.text)
        .filter((text) => text.includes("background-result") && text.includes(worker))
    const held = () =>
      world.rpc(QUESTIONS.id, "open", { sessionIDs: [ids.root, worker] }).pipe(Effect.map((open) => Option.getOrElse(Option.fromUndefinedOr(Schema.decodeUnknownSync(Held)(open).held), () => []).map((row) => row.id)))
    const answer = world.tool(ids.root, "answer_subagent", { answers: [{ id: `${worker}:q1`, text: "3000" }] })
    return { world, root: ids.root, worker, reports, held, answer }
  })

seeded("A1a, A1b: an ask that outlasts the cell's wait keeps its question open and reports nothing; the reply after the answer is the one report", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, worker, reports, held, answer } = yield* boot(seed)
    expect(worker).not.toBe("")
    // Past the cut (2 minutes) and long after: the question is open, and the parent has no report of the worker.
    yield* world.advance(WAIT_MS + 10 * 60_000)
    expect(world.context(worker).some((message) => message.type === "tool" && message.output.includes("still running"))).toBe(true)
    expect(yield* held()).toEqual(["q1"])
    expect(reports()).toEqual([])
    expect((yield* answer).error).toBeFalsy()
    yield* world.advance(60_000)
    // One report, the real one: the worker's reply after its answer.
    expect(reports().length).toBe(1)
    expect(reports()[0]).toContain(REAL)
    expect(reports()[0]).not.toContain(WAITING)
  }),
)

seeded("A1c: a restart in the middle of the wait: still no report while the question is open, then the one real report", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, reports, held, answer } = yield* boot(seed)
    yield* world.advance(WAIT_MS + 60_000)
    yield* world.down
    yield* world.up
    yield* world.advance(10 * 60_000)
    expect(yield* held()).toEqual(["q1"])
    expect(reports()).toEqual([])
    expect((yield* answer).error).toBeFalsy()
    yield* world.advance(60_000)
    expect(reports().length).toBe(1)
    expect(reports()[0]).toContain(REAL)
    expect(reports()[0]).not.toContain(WAITING)
  }),
)

seeded("the hold reads the kept calls of the tool the orchestrate plugin names", ({ expect }) =>
  Effect.sync(() => {
    expect(ASK_ORCHESTRATOR_TOOL).toBe(ASK_ORCHESTRATOR)
  }),
)
