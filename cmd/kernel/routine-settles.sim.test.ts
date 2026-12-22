// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports; this file provides a stand-in Workers and starts no worker
// A routine success wakes nobody (owner's context audit, 2026-12-21: 56% of the notices that started a turn reported a
// queue update, a message or a commitments call nobody waited on). The kernel plugin beside the wakes plugin on the
// simulated host, over drawn interleavings: turns that leave calls running past their hold, settles that succeed or
// fail while the session is idle or a turn runs, cells that wait on a handle, the owner's prompts, and restarts.
//
// The law: a turn starts exactly for a failure, a loss, a tool outside the table and a handle a cell waited on; every
// settled handle's notice is told exactly once, at the latest in the session's next request; none is lost across a
// restart.
import { Clock, Deferred, Effect, Exit, Layer, Option, Stream } from "effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { type Answer, type CellResult, type Detached, Workers } from "@dotfiles/opencode-kernel/service"
import { CallFailed } from "@dotfiles/opencode-kernel/tools"
import { make } from "./server.ts"
import type { Message } from "../../sim/host.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/kernel/routine-settles.sim.test.ts")

const WORK = "/scratch/routine"
const SECOND = 1_000
const STEPS = 22
/** The tools whose success the session does not need, by the spec; and others, whose end it does. */
const ROUTINE = ["queue", "message", "commitments", "memory_save"]
const OTHERS = ["webfetch", "orchestrate", "shell"]

/** One call a cut keeps running, as the test knows it. */
interface Kept {
  readonly id: string
  readonly tool: string
  readonly end: Deferred.Deferred<Answer, CallFailed>
  state: "open" | "succeeded" | "failed" | "lost"
  awaited: boolean
}

/** What the stand-in workers share with the test, across the server's restarts. */
interface Stage {
  readonly kept: Array<Kept>
  /** What the running `hold` cell waits for. */
  gate: Deferred.Deferred<void>
}

/** Workers whose cell `cut <tools>` leaves a call of each running, `wait <id>` waits on that handle, and `hold` runs until the gate opens. */
const workers = (stage: Stage) =>
  Layer.sync(Workers, () => {
    const alive = new Set<string>()
    const ran: CellResult = { ok: true, output: "", display: "ran", truncated: false, bindings: [], attached: [] }
    return Workers.of({
      alive: (session) => Effect.sync(() => alive.has(session)),
      start: (session) => Effect.sync(() => void alive.add(session)),
      evaluate: (session, cell) =>
        Effect.gen(function* () {
          const [verb = "", named = ""] = cell.source.split(" ")
          if (verb === "hold") return yield* Deferred.await(stage.gate).pipe(Effect.as(ran))
          if (verb === "wait") return yield* cell.call("handles.wait", { id: named, ms: 100 }, { explicit: false, remainingMs: 20 * SECOND }).pipe(Effect.orDie, Effect.as(ran))
          if (verb !== "cut") return ran
          const detached: Array<Detached> = []
          for (const tool of named.split(",")) {
            const call: Kept = { id: `h_${stage.kept.length + 1}`, tool, end: yield* Deferred.make<Answer, CallFailed>(), state: "open", awaited: false }
            stage.kept.push(call)
            detached.push({ name: tool, input: {}, handle: call.id, startedAt: yield* Clock.currentTimeMillis, result: Deferred.await(call.end), interrupt: Effect.asVoid(Deferred.interrupt(call.end)) })
          }
          alive.delete(session)
          const calls = detached.map((call) => ({ name: call.name, input: call.input, state: "pending" as const, handle: call.handle }))
          return { ...ran, cut: { reason: "waiting" as const, detached, interrupted: [], finished: [], started: [], calls, maps: [], sleeps: 0 }, snapshot: { bindings: [], omitted: [] } }
        }),
      snapshot: () => Effect.succeed({ bindings: [], omitted: [] }),
      restore: () => Effect.succeed([]),
      reopen: () => Effect.succeedNone,
      stop: (session) => Effect.sync(() => void alive.delete(session)),
    })
  })

const kernel = (stage: Stage) =>
  make(
    (ctx) =>
      Layer.mergeAll(
        workers(stage),
        OpenCodeSnapshots.layer(ctx.storage),
        OpenCodeSessions.fromContext(ctx),
        FileStoreFiles.layer,
        OpenCodeCellTimes.layer(ctx.storage),
        OpenCodeCellTimes.noticesFromContext(ctx),
      ),
    () => Stream.never,
  )

/** The model: each `Run <code>` the conversation has not run yet is one kernel call; else a word. */
const script: World.Script = (request) => {
  const asks = [...request.text.matchAll(/Run (cut [\w,]+|wait \w+|hold|plain)/g)].map((match) => match[1] ?? "plain")
  const ran = request.text.split("\ntool ").length - 1
  return Option.match(Option.liftPredicate(asks.at(-1) ?? "", () => request.kind === "primary" && ran < asks.length), {
    onNone: () => World.say("ok"),
    onSome: (code) => World.call(`call_${asks.length}`, "kernel", { code }),
  })
}

/** Whether the call's end is one the session must act on. */
const matters = (call: Kept) => call.state !== "succeeded" || call.awaited || !ROUTINE.includes(call.tool)
/** How often `text` tells the call's end: on a line of its own, or by id past a letter's eighth line. */
const tellings = (text: string, call: Kept) => [...text.matchAll(new RegExp(`^(?:- ${call.id} call [^\\n]*: (?:succeeded|failed|lost) at|… and \\d+ more: (?:[^\\n]*, )?${call.id} (?:succeeded|failed|lost)\\b)`, "gm"))].length

seeded("a turn starts exactly for a handle the session must act on, and every settle is told once, at the latest in the next request", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script })
    const stage: Stage = { kept: [], gate: yield* Deferred.make<void>() }
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(kernel(stage), { directory: WORK, options: { codeOnly: false } })
    const session = yield* world.session(WORK)
    let state = seed * 7_919 + 17
    const draw = (below: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
      return Math.floor(state / 65_536) % below
    }
    const requests = () => world.asked().filter((request) => request.sessionID === session && request.kind === "primary")
    const running = () => world.sessions.get(session)?.running === true
    const idle = world.until(() => !running(), 120 * SECOND, 100)
    const open = () => stage.kept.filter((call) => call.state === "open")
    const settled = () => stage.kept.filter((call) => call.state !== "open")
    /** The session's letters so far, one text. */
    const told = () =>
      world
        .messages(session)
        .filter((message): message is Extract<Message, { readonly type: "synthetic" }> => message.type === "synthetic" && message.metadata["source"] === "handles")
        .map((message) => message.text)
        .join("\n")
    const settle = (call: Kept) =>
      Effect.gen(function* () {
        if (draw(3) === 0) {
          call.state = "failed"
          yield* Deferred.fail(call.end, new CallFailed({ message: "it broke" }))
          return
        }
        call.state = "succeeded"
        yield* Deferred.succeed(call.end, "done")
      })
    /** Runs `body` with the session idle and lets what it started end: a turn it started told an end the session must act on, or names a call still running that is not routine. */
    const unasked = (body: Effect.Effect<unknown, unknown>, pass = 3 * SECOND) =>
      Effect.suspend(() => after({ requests: requests().length, told: told() }, body, pass))
    /** The same, of a turn of the owner's that made `before.requests` requests in all with those before it. */
    const after = (before: { readonly requests: number; readonly told: string }, body: Effect.Effect<unknown, unknown>, pass: number) =>
      Effect.gen(function* () {
        yield* body
        yield* world.advance(pass)
        yield* idle
        if (requests().length > before.requests) {
          const now = told()
          const due = settled().filter((call) => matters(call) && tellings(before.told, call) === 0 && tellings(now, call) === 1)
          const late = stage.kept.filter((call) => !ROUTINE.includes(call.tool) && now.includes(`- ${call.id} call`) && now.slice(before.told.length).includes("still running after"))
          expect([...due, ...late].map((call) => call.id)).not.toEqual([])
        }
        // With nothing left running, no batch waits: every end the session must act on has been told, with no prompt.
        if (open().length === 0) for (const call of settled().filter(matters)) expect([call.id, tellings(told(), call)]).toEqual([call.id, 1])
      })
    /** The owner's prompt: its first request tells everything settled before it, once each. */
    const prompted = (text: string, during: Effect.Effect<unknown, unknown> = Effect.void) =>
      Effect.gen(function* () {
        const before = requests().length
        const toldBefore = told()
        const known = settled()
        yield* world.prompt(session, text)
        yield* world.until(() => requests().length > before, 60 * SECOND, 10)
        const first = requests()[before]?.text ?? ""
        for (const call of known) expect([call.id, tellings(first, call)]).toEqual([call.id, 1])
        // Its own requests: the one that makes the kernel call, and the one that answers it.
        yield* after({ requests: before + 2, told: toldBefore }, during, 3 * SECOND)
      })
    /** A tool for a call, two in three of them routine. */
    const drawnTool = () => {
      if (draw(3) > 0) return ROUTINE[draw(ROUTINE.length)] ?? "queue"
      return OTHERS[draw(OTHERS.length)] ?? "webfetch"
    }
    const steps: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
      // A turn whose cell leaves one to three calls running.
      Effect.suspend(() => prompted(`Run cut ${Array.from({ length: 1 + draw(3) }, drawnTool).join(",")}`)),
      // One of them ends while the session is idle.
      Effect.suspend(() => Effect.forEach(open().slice(draw(2)).slice(0, 1), (call) => unasked(settle(call)))),
      // One or more end together.
      Effect.suspend(() => unasked(Effect.forEach(open().slice(0, 1 + draw(3)), settle))),
      // Ends while a turn runs.
      Effect.suspend(() =>
        Effect.gen(function* () {
          stage.gate = yield* Deferred.make<void>()
          const gate = stage.gate
          const ends = Effect.gen(function* () {
            yield* world.advance(SECOND)
            yield* Effect.forEach(open().slice(0, 1 + draw(2)), settle)
            yield* world.advance(SECOND)
            yield* Deferred.done(gate, Exit.void)
          })
          yield* prompted("Run hold", ends)
        }),
      ),
      // Ends while the turn's last request is out: no later request of it could take their notice.
      Effect.suspend(() => {
        const last = requests().length + 2
        return prompted("Run plain", world.until(() => requests().length === last, 60 * SECOND, 1).pipe(Effect.andThen(Effect.suspend(() => Effect.forEach(open().slice(0, 1 + draw(2)), settle)))))
      }),
      // A cell waits on a handle.
      Effect.suspend(() =>
        Effect.forEach(open().slice(draw(3)).slice(0, 1), (call) =>
          Effect.suspend(() => {
            call.awaited = true
            return prompted(`Run wait ${call.id}`)
          }),
        ),
      ),
      Effect.suspend(() => prompted("Run plain")),
      // The server restarts: what still ran is lost, and what settled is not.
      Effect.suspend(() => {
        for (const call of open()) call.state = "lost"
        return unasked(world.restart)
      }),
      // The batches' cap passes.
      unasked(Effect.void, Handles.CAP_MS),
    ]
    // Cuts and waits come oftener, a restart less often: most calls then live to an end of their own.
    const order = [0, 0, 0, 1, 1, 1, 2, 3, 4, 5, 5, 5, 5, 6, 7, 8]
    yield* steps[0] ?? Effect.void
    for (let step = 0; step < STEPS; step++) yield* steps[order[draw(order.length)] ?? 0] ?? Effect.void
    yield* unasked(Effect.forEach(open(), settle))
    yield* prompted("Run plain")
    for (const call of stage.kept) expect([call.id, tellings(told(), call)]).toEqual([call.id, 1])
  }).pipe(Effect.orDie),
)
