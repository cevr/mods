// The worker processes of an engine that speaks the line-JSON protocol
// (../line-json.ts; WORKER-CONTRACT.md "The line-JSON proposal"): one process
// per session, started from the plugin's `worker` command in the session's
// directory, presented as the same `Workers` service the model uses with the
// Bun worker (workers.ts), so the model does not know which engine runs.
//
// What the protocol lacks is refused with words, never faked:
// - attach: a cell's `attach(...)` fails with ATTACH_REFUSED (the Luau
//   engine's `prelude`, `withAttachRefused`, defines it so).
// - held calls: a call still running past its hold (the model keeps it as a
//   handle, model.ts `heldCall`) fails in the cell with heldRefusal's words,
//   naming the handle the work goes on as; its end wakes the session.
// - stored bindings, on a worker whose `ready` lacks `snapshot: true`: nothing
//   comes back after a restart. `snapshot` stores the names of the globals the
//   worker reported (`ended.bindings`), without values, and `restore` defines
//   none: the next kernel names each one lost. Globals the worker itself
//   reports in `ended.lost` are the snapshot's `omitted`.
//
// A worker whose `ready` says `snapshot: true` hands its data globals over as
// Bun's does: `snapshot` asks for them (`stored`: values in the worker's own
// JSON, and what it cannot keep with why), the host keeps each value as
// `{ data }` within Bun's bounds (MAX_BINDING_BYTES of JSON text each,
// MAX_SNAPSHOT_BYTES in all; past them "too-large"), and `restore` gives them
// to a fresh worker (`restored` names what it defined). Both run under the
// compute limit, as Bun's do; a cut asks for the snapshot within `graceMs`
// before it retires the worker.
//
// The clocks are the host's, as for Bun: a compute clock (`timeoutMs`) runs
// while none of the cell's calls is in flight, a waiting clock (`waitMs`, or
// the cell's own) while one is. When one is spent the host decides a cut in one
// step: no result reaches the worker after it, the calls in flight are kept as
// handles (`atBound: "detach"`, or a status cut) or stopped, and the worker
// is sent `cut`. It must answer within `graceMs`; then it is retired (killed),
// with every global it held. One that does not answer (it computes) is killed.
// The clock does not stand still for an open permission ask on this engine.
//
// A graceful end (`stop`, the plugin unloading) sends `close` and gives the
// worker `graceMs` to exit before its process group is killed.
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Random, Schema, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ABORTED } from "../model.ts"
import { type CallState, CutReason, type Json, type Omission, type Snapshot, type SnapshotBinding } from "../frame.ts"
import { unrestorable } from "../engine.ts"
import { decodeWorker, encodeHost, type HostFrame, shownEnd, type WorkerFrame } from "../line-json.ts"
// The attach refusal's words and prelude live with the protocol, which the suite's fake reads too.
export { ATTACH_REFUSED, withAttachRefused } from "../line-json.ts"
import type { KernelSessionId } from "../session.ts"
import { Unfinished, WorkerLost, Workers, type Answer, type Cell, type CellResult, type Cut } from "../service.ts"
import { MAX_BINDING_BYTES, MAX_DISPLAY_CHARS, MAX_DISPLAY_HEAD_CHARS, MAX_REPLY_BYTES, MAX_SNAPSHOT_BYTES, READY_MS } from "../limits.ts"
import { makeBoundedOutput } from "../output.ts"
import { type CallFailed, messageOf } from "../tools.ts"
import { stoppable, stopWithin } from "../stop.ts"
import { AT_BOUND, type AtBound, GRACE_MS, WAIT_MS } from "../waiting.ts"
import { HOLD_MS } from "../hold.ts"

/** The settings of a line-JSON engine's workers, from the plugin's options. */
export interface Config {
  /** The worker's argv: its program and arguments. */
  readonly command: ReadonlyArray<string>
  /** The compute limit of one cell, in ms. */
  readonly timeoutMs: number
  /** The waiting budget of one cell, in ms (waiting.ts `WAIT_MS`). */
  readonly waitMs?: number
  /** What a cut does with a call still in flight (waiting.ts `AT_BOUND`). */
  readonly atBound?: AtBound
  /** How long the worker has to answer a cut, or to exit after `close` (waiting.ts `GRACE_MS`). */
  readonly graceMs?: number
  /** The engine's words around a cell's source before it is sent (Luau: `withAttachRefused`); the source as written when absent. */
  readonly prelude?: (source: string) => string
}


/** What a call still running past its hold fails with in the cell: this engine has no call handles in a cell. */
export const heldRefusal = (name: string, handle: string) =>
  `tools.${name} is still running after ${HOLD_MS / 1000} s. This engine has no call handles in a cell, so the call fails here while its work goes on as handle ${handle}; its end wakes this session, and tools["handles.get"]("${handle}") reads it.`

const STOPPED = "The kernel was stopped"
const RETIRED = "The kernel worker was retired after its cell was cut"
/** Why a cell fails when the plugin stops under it. */
export const UNLOADED =
  "The kernel stopped while this cell ran: OpenCode reloaded or shut down its plugins. Steps after the call in flight did not run; the next call starts an empty kernel on this engine"

interface CallRecord {
  readonly call: string
  readonly name: string
  readonly input: Json
  readonly explicit: boolean
  readonly at: number
  state: "running" | "finished" | "failed" | "started"
  value: Option.Option<Json>
  handle: Option.Option<string>
  readonly answer: Deferred.Deferred<Answer, CallFailed>
  exit: Option.Option<Exit.Exit<Answer, CallFailed>>
  fiber: Option.Option<Fiber.Fiber<void>>
  last: Effect.Effect<Option.Option<string>>
}

/** How a running cell came to its end: the worker's `ended`, or the host's cut. */
const Ending = Schema.TaggedUnion({
  ended: { ok: Schema.Boolean, shown: Schema.String, bindings: Schema.Array(Schema.String) },
  cut: { reason: CutReason },
})
type Ending = typeof Ending.Type

interface Running {
  readonly id: string
  readonly cell: Cell
  readonly display: ReturnType<typeof makeBoundedOutput>
  readonly calls: Array<CallRecord>
  inflight: number
  decided: boolean
  readonly ended: Deferred.Deferred<Ending, WorkerLost>
  waitLeft: number
  mark: number
  waitTimer: Option.Option<Fiber.Fiber<void>>
}

/** A worker's answer to the host's `snapshot` or `restore`. */
type Kept = Extract<WorkerFrame, { readonly type: "stored" | "restored" }>

interface Handle {
  readonly lines: Queue.Queue<string, Cause.Done>
  readonly scope: Scope.Closeable
  readonly diagnostics: ReturnType<typeof makeBoundedOutput>
  readonly ready: Deferred.Deferred<void, WorkerLost>
  readonly exited: Deferred.Deferred<void>
  kill: Effect.Effect<void>
  cutAnswer: Option.Option<Deferred.Deferred<void, WorkerLost>>
  /** The host's `snapshot` or `restore` waiting on its answer. */
  keptAnswer: Option.Option<Deferred.Deferred<Kept, WorkerLost>>
  /** Whether the worker's `ready` said `snapshot: true`. */
  snapshots: boolean
  running: Option.Option<Running>
  seq: number
  cells: number
  ended: Option.Option<WorkerLost>
  /** The globals the worker reported, and those it said it lost. */
  readonly bindings: Set<string>
  readonly lost: Set<string>
  left: number
  startedAt: number
  timer: Option.Option<Fiber.Fiber<void>>
  spent: Effect.Effect<void>
}

/** Ends the handle: everything in flight fails with `reason` and the worker's last words. Once. */
const end = (handle: Handle, reason: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (Option.isSome(handle.ended)) return Effect.void
    const ended = new WorkerLost({ message: [reason, handle.diagnostics.read().trim()].filter((line) => line !== "").join("\n") })
    handle.ended = Option.some(ended)
    handle.timer = Option.none()
    Deferred.doneUnsafe(handle.ready, Effect.fail(ended))
    for (const waiting of Option.toArray(handle.cutAnswer)) Deferred.doneUnsafe(waiting, Effect.fail(ended))
    for (const waiting of Option.toArray(handle.keptAnswer)) Deferred.doneUnsafe(waiting, Effect.fail(ended))
    for (const running of Option.toArray(handle.running)) {
      running.waitTimer = Option.none()
      Deferred.doneUnsafe(running.ended, Effect.fail(ended))
    }
    return Queue.end(handle.lines).pipe(Effect.andThen(Effect.forkDetach(Scope.close(handle.scope, Exit.void))), Effect.asVoid)
  })

/** Ends the handle with `reason`, then kills the worker's process group. */
const kill = (handle: Handle, reason: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (Option.isSome(handle.ended)) return Effect.void
    // Ended first, with `reason`: the kill's own exit, seen by the exit watcher, then finds it ended and cannot put
    // "The kernel worker exited (a signal)" in its place.
    return end(handle, reason).pipe(Effect.andThen(handle.kill))
  })

const send = (handle: Handle, frame: HostFrame): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (Option.isSome(handle.ended)) return Effect.void
    return Queue.offer(handle.lines, `${encodeHost(frame)}\n`).pipe(Effect.asVoid)
  })

const valueOf = (answer: Answer): Json => {
  if (Unfinished.is(answer)) return answer.value
  return answer
}

const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength

/** A stored value of a worker with snapshots: its own JSON, as `{ data }`, so it never reads as engine.ts `unrestorable`. */
const Data = Schema.Struct({ data: Schema.Json })
const decodeData = Schema.decodeUnknownOption(Data)
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** The worker's `stored` within Bun's bounds (worker/codec.ts `encodeSnapshot`): each value at most MAX_BINDING_BYTES of JSON text, all of them MAX_SNAPSHOT_BYTES; past them "too-large". */
/** The snapshot a worker's answer gives: a `stored`'s, bounded; nothing from any other answer. */
const storedOf = (answer: Kept): Option.Option<Snapshot> => {
  if (answer.type === "stored") return Option.some(boundedOf(answer))
  return Option.none()
}

const boundedOf = (frame: Extract<WorkerFrame, { readonly type: "stored" }>): Snapshot => {
  const bindings: Array<SnapshotBinding> = []
  const omitted: Array<Omission> = [...frame.omitted]
  let left = MAX_SNAPSHOT_BYTES
  for (const { name, value } of frame.bindings) {
    const bytes = bytesOf(jsonText(value))
    if (bytes > Math.min(left, MAX_BINDING_BYTES)) omitted.push({ name, reason: "too-large" })
    else {
      left -= bytes
      bindings.push({ name, value: { data: value } })
    }
  }
  return { bindings, omitted }
}

/** The result frame a call's end sends; a value over the reply limit fails the call instead. */
const resultOf = (record: CallRecord, exit: Exit.Exit<Answer, CallFailed>, automation: boolean): HostFrame => {
  if (Exit.isFailure(exit)) return { type: "result", call: record.call, ok: false, error: messageOf(Cause.squash(exit.cause)) }
  if (Unfinished.is(exit.value) && !automation) return { type: "result", call: record.call, ok: false, error: heldRefusal(record.name, exit.value.handle) }
  const frame: HostFrame = { type: "result", call: record.call, ok: true, value: valueOf(exit.value) }
  const size = bytesOf(encodeHost(frame))
  if (size > MAX_REPLY_BYTES) return { type: "result", call: record.call, ok: false, error: `tools.${record.name} returned ${size} bytes, over the kernel's ${MAX_REPLY_BYTES}` }
  return frame
}

const handleIdOf = (session: KernelSessionId, running: Running, record: CallRecord) => `h_${session.slice(-8)}${running.id}${record.call}`

const journalOf = (record: CallRecord, kept: boolean): CallState => {
  if (record.state === "started") return "started"
  if (record.state !== "running") return "finished"
  if (kept) return "pending"
  return "interrupted"
}

/** What the waiting clock cuts for: the session's status when it is due first, else the spent wait. */
const reasonAt = (toStatus: number, waitLeft: number): CutReason => {
  if (toStatus < waitLeft) return "status"
  return "waiting"
}

/** The handle field of a call's journal entry, when it has one. */
const handleField = (record: CallRecord) => Option.match(record.handle, { onNone: () => ({}), onSome: (handle) => ({ handle }) })

/** The cut's account of the cell's calls, each as it stood: kept ones become handles. */
const tally = (session: KernelSessionId, running: Running, kept: boolean, graceMs: number) => {
  const cut: Pick<Cut, "detached" | "interrupted" | "finished" | "started" | "calls"> & { [K in "detached" | "interrupted" | "finished" | "started" | "calls"]: Array<Cut[K][number]> } = {
    detached: [],
    interrupted: [],
    finished: [],
    started: [],
    calls: [],
  }
  for (const record of running.calls) {
    for (const ended of Option.toArray(record.exit))
      if (record.state === "running" && !kept && Exit.isSuccess(ended)) {
        record.state = "finished"
        record.value = Option.some(valueOf(ended.value))
      }
    const state = journalOf(record, kept)
    if (record.state === "running" && kept) {
      const handle = handleIdOf(session, running, record)
      record.handle = Option.some(handle)
      const fiber = record.fiber
      cut.detached.push({
        name: record.name,
        input: record.input,
        handle,
        startedAt: record.at,
        last: Effect.suspend(() => record.last),
        result: Deferred.await(record.answer),
        interrupt: Effect.forEach(Option.toArray(fiber), (each) => Effect.forkDetach(stopWithin(each, graceMs)), { discard: true }),
      })
    }
    if (state === "interrupted") cut.interrupted.push({ name: record.name, input: record.input, mayHaveRun: true })
    for (const value of Option.toArray(record.value)) cut.finished.push({ name: record.name, input: record.input, value })
    if (record.state === "started") for (const handle of Option.toArray(record.handle)) cut.started.push({ name: record.name, handle })
    cut.calls.push({ name: record.name, input: record.input, state, ...handleField(record) })
  }
  return cut
}

/** The calls the cell awaited that went on past their holds, each by its handle. */
const keptOf = (running: Running) =>
  running.calls
    .filter((record) => record.state === "started" && !record.explicit)
    .flatMap((record) => Option.toArray(record.handle).map((handle) => ({ name: record.name, handle })))

export const layer = (config: Config) =>
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const root = yield* Effect.scope
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
      const handles = new Map<KernelSessionId, Handle>()
      const { waitMs = WAIT_MS, atBound = AT_BOUND, graceMs = GRACE_MS, prelude = (source: string) => source } = config
      const fork = yield* stoppable(graceMs)
      const computeSpent = `The cell used its ${config.timeoutMs / 1000} s of compute; the worker was killed and its globals are lost`
      const waitSpent = `The cell's calls waited its ${waitMs / 1000} s, and the worker did not answer the cut within ${graceMs / 1000} s; the worker was killed and its globals are lost`

      /** Why a worker that did not hear its cut was killed: it was computing past its limit, or past the wait. */
      const unheard = (reason: CutReason) => {
        if (reason === "idle") return computeSpent
        return waitSpent
      }

      /** Lets the worker go: `close` when no cell runs, then its group killed once it has exited or the grace is over. */
      const release = (handle: Handle, reason: string) =>
        Effect.gen(function* () {
          if (Option.isSome(handle.ended)) return
          if (Option.isNone(handle.running)) {
            yield* send(handle, { type: "close" })
            yield* Deferred.await(handle.exited).pipe(Effect.timeoutOption(graceMs))
          }
          yield* kill(handle, reason)
        })

      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          const open = [...handles.values()]
          handles.clear()
          return Effect.forEach(open, (handle) => release(handle, UNLOADED), { concurrency: 16, discard: true })
        }),
      )

      // ── the compute clock ──

      const resume = (handle: Handle) =>
        Effect.gen(function* () {
          if (Option.isSome(handle.ended)) return
          handle.startedAt = yield* Clock.currentTimeMillis
          const timer = yield* Effect.sleep(Math.max(0, handle.left)).pipe(
            Effect.andThen(Effect.sync(() => (handle.timer = Option.none()))),
            Effect.andThen(Effect.suspend(() => handle.spent)),
            Effect.forkIn(handle.scope),
          )
          handle.timer = Option.some(timer)
        })

      const pause = (handle: Handle) =>
        Effect.gen(function* () {
          const timer = handle.timer
          if (Option.isNone(timer)) return
          handle.timer = Option.none()
          yield* Fiber.interrupt(timer.value)
          handle.left -= (yield* Clock.currentTimeMillis) - handle.startedAt
        })

      // ── the waiting clock ──

      const stopWaiting = (running: Running) =>
        Effect.gen(function* () {
          const timer = running.waitTimer
          if (Option.isNone(timer)) return
          running.waitTimer = Option.none()
          yield* Fiber.interrupt(timer.value)
          running.waitLeft -= (yield* Clock.currentTimeMillis) - running.mark
        })

      const startWaiting = (handle: Handle, running: Running, now: number) =>
        Effect.gen(function* () {
          if (running.cell.automation === true || running.decided) return
          running.mark = now
          const statusAt = yield* Option.match(Option.fromUndefinedOr(running.cell.statusAt), { onNone: () => Effect.succeedNone, onSome: (read) => read })
          const toStatus = Option.getOrElse(Option.map(statusAt, (due) => due - now), () => Number.POSITIVE_INFINITY)
          const reason = reasonAt(toStatus, running.waitLeft)
          const timer = yield* Effect.sleep(Math.max(0, Math.min(running.waitLeft, toStatus))).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                running.waitTimer = Option.none()
                return decide(handle, running, reason)
              }),
            ),
            Effect.forkIn(handle.scope),
          )
          running.waitTimer = Option.some(timer)
        })

      const undecided = (handle: Handle, running: Running) =>
        !running.decided && Option.isNone(handle.ended) && Option.exists(handle.running, (current) => current === running)

      /** The one decision: the calls not answered now are the cut's; no result reaches the worker after it. */
      const decide = (handle: Handle, running: Running, reason: CutReason): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (!undecided(handle, running)) return
          running.decided = true
          yield* stopWaiting(running)
          yield* pause(handle)
          Deferred.doneUnsafe(running.ended, Effect.succeed(Ending.cases.cut.make({ reason })))
        })

      const answered = (handle: Handle, running: Running, record: CallRecord, exit: Exit.Exit<Answer, CallFailed>) =>
        Effect.gen(function* () {
          if (record.state !== "running" || !undecided(handle, running)) return
          const automation = running.cell.automation === true
          if (Exit.isSuccess(exit) && Unfinished.is(exit.value) && !automation) {
            record.state = "started"
            record.handle = Option.some(exit.value.handle)
          } else if (Exit.isSuccess(exit)) {
            record.state = "finished"
            record.value = Option.some(valueOf(exit.value))
          } else record.state = "failed"
          if (--running.inflight === 0) yield* stopWaiting(running)
          yield* send(handle, resultOf(record, exit, automation))
          if (running.inflight === 0 && !running.decided) yield* resume(handle)
        })

      /** The waiting budget a call is told: all of it for an automation, else what is left now. */
      const remaining = (running: Running, now: number, first: boolean) => {
        if (running.cell.automation === true) return Number.POSITIVE_INFINITY
        if (first) return Math.max(0, running.waitLeft)
        return Math.max(0, running.waitLeft - (now - running.mark))
      }

      const launch = (session: KernelSessionId, handle: Handle, running: Running, frame: Extract<WorkerFrame, { readonly type: "call" }>) =>
        Effect.gen(function* () {
          if (running.decided) return
          const now = yield* Clock.currentTimeMillis
          const first = running.inflight++ === 0
          if (first) yield* pause(handle)
          const record: CallRecord = {
            call: frame.call,
            name: frame.name,
            input: frame.args,
            // A Luau `tools.start` handle lives in the cell, which awaits it (tools.all): it never asks the host for a call
            // handle (Bun's `.handle`), so every call is held as an awaited one.
            explicit: false,
            at: now,
            state: "running",
            value: Option.none(),
            handle: Option.none(),
            answer: Deferred.makeUnsafe(),
            exit: Option.none(),
            fiber: Option.none(),
            last: Effect.succeedNone,
          }
          running.calls.push(record)
          const how = {
            explicit: record.explicit,
            handle: handleIdOf(session, running, record),
            remainingMs: remaining(running, now, first),
            report: (line: string) => Effect.sync(() => void (record.last = Effect.succeed(Option.some(line)))),
            follow: (read: Effect.Effect<Option.Option<string>>) => Effect.sync(() => void (record.last = read)),
          }
          const fiber = yield* running.cell.call(record.name, record.input, how).pipe(
            Effect.onExit((exit) =>
              Effect.suspend(() => {
                record.exit = Option.some(exit)
                return Deferred.done(record.answer, exit)
              }),
            ),
            Effect.exit,
            Effect.flatMap((exit) => answered(handle, running, record, exit)),
            fork,
          )
          record.fiber = Option.some(fiber)
          if (first) yield* startWaiting(handle, running, now)
        })

      /** Sends `frame` and waits `within` ms for its answer; a worker that does not answer is killed, as Bun's past its limit. */
      const ask = (handle: Handle, frame: HostFrame, within: number) =>
        Effect.gen(function* () {
          const answer = Deferred.makeUnsafe<Kept, WorkerLost>()
          handle.keptAnswer = Option.some(answer)
          yield* send(handle, frame)
          const got = yield* Deferred.await(answer).pipe(
            Effect.timeoutOption(within),
            Effect.ensuring(Effect.sync(() => void (handle.keptAnswer = Option.none()))),
          )
          if (Option.isSome(got)) return got.value
          const why = `The kernel worker did not answer ${frame.type} within ${within / 1000} s; the worker was killed and its globals are lost`
          yield* kill(handle, why)
          return yield* new WorkerLost({ message: why })
        })

      /** The cut: calls kept as handles or stopped, the worker asked for the cell as it stood, then retired. */
      const cutCell = (session: KernelSessionId, handle: Handle, running: Running, reason: CutReason) =>
        Effect.gen(function* () {
          const kept = atBound === "detach" || reason === "asking" || reason === "status"
          if (!kept) yield* Fiber.interruptAll(running.calls.flatMap((record) => Option.toArray(Option.filter(record.fiber, () => record.state === "running")))).pipe(Effect.timeoutOption(graceMs))
          const calls = tally(session, running, kept, graceMs)
          const heard = Deferred.makeUnsafe<void, WorkerLost>()
          handle.cutAnswer = Option.some(heard)
          yield* send(handle, { type: "cut", cell: running.id, reason })
          const answer = yield* Deferred.await(heard).pipe(Effect.timeoutOption(graceMs))
          if (Option.isNone(answer)) {
            const why = unheard(reason)
            yield* kill(handle, why)
            return yield* new WorkerLost({ message: why })
          }
          // As Bun's cut stores the bindings: asked for within the grace, before the worker is retired; none when it does not answer.
          const asked = yield* Effect.option(ask(handle, { type: "snapshot" }, graceMs)).pipe(Effect.when(Effect.succeed(handle.snapshots)))
          const stored = Option.flatMap(Option.flatten(asked), storedOf)
          yield* kill(handle, RETIRED)
          const cut: Cut = { reason, ...calls, maps: [], sleeps: 0 }
          // A cut cell did not throw: as on Bun (worker/program.ts `cut`), its answer is no error, and its cut lines tell it.
          return {
            ok: true,
            display: running.display.read(),
            truncated: running.display.truncated(),
            bindings: [],
            attached: [],
            output: "",
            cut,
            ...Option.match(stored, { onNone: () => ({}), onSome: (snapshot) => ({ snapshot }) }),
          } satisfies CellResult
        })

      const ended = (handle: Handle, cell: Running, frame: Extract<WorkerFrame, { readonly type: "ended" }>) =>
        Effect.gen(function* () {
          for (const name of frame.bindings) handle.bindings.add(name)
          for (const name of frame.lost) {
            handle.bindings.delete(name)
            handle.lost.add(name)
          }
          if (cell.decided) return
          cell.decided = true
          yield* stopWaiting(cell)
          Deferred.doneUnsafe(cell.ended, Effect.succeed(Ending.cases.ended.make({ ok: frame.status === "ok", shown: shownEnd(frame), bindings: frame.bindings })))
        })

      const receive = (session: KernelSessionId, handle: Handle, frame: WorkerFrame): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (frame.seq !== handle.seq + 1) return yield* kill(handle, `The kernel worker sent a bad frame: seq ${frame.seq} after ${handle.seq}`)
          handle.seq = frame.seq
          if (frame.type === "ready") {
            handle.snapshots = frame.snapshot === true
            return Deferred.doneUnsafe(handle.ready, Effect.void)
          }
          if (frame.type === "stored" || frame.type === "restored") {
            for (const waiting of Option.toArray(handle.keptAnswer)) Deferred.doneUnsafe(waiting, Effect.succeed(frame))
            return
          }
          if (frame.type === "error") return yield* kill(handle, `The kernel worker failed (${frame.kind}): ${frame.message}`)
          if (frame.type === "cut") {
            for (const heard of Option.toArray(handle.cutAnswer)) Deferred.doneUnsafe(heard, Effect.void)
            return
          }
          for (const cell of Option.toArray(Option.filter(handle.running, (each) => each.id === frame.cell))) {
            if (frame.type === "output") cell.display.append(frame.text)
            if (frame.type === "call") yield* launch(session, handle, cell, frame)
            if (frame.type === "ended") yield* ended(handle, cell, frame)
          }
        })

      const start = Effect.fn("LineJsonWorkers.start")(function* (session: KernelSessionId, directory: string) {
        yield* stop(session)
        if (Option.isNone(spawner)) return yield* new WorkerLost({ message: "This host offers no process spawner, so the kernel worker cannot start" })
        const scope = yield* Scope.fork(root)
        const lines = yield* Queue.unbounded<string, Cause.Done>()
        const [program = "", ...rest] = config.command
        const child = yield* spawner.value
          .spawn(
            ChildProcess.make(program, rest, {
              cwd: directory,
              // Its own process group, so a kill takes what the worker started.
              detached: true,
              stdin: Stream.fromQueue(lines).pipe(Stream.encodeText),
              stdout: "pipe",
              stderr: "pipe",
              killSignal: "SIGKILL",
              forceKillAfter: "1 second",
            }),
          )
          .pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.mapError((error) => new WorkerLost({ message: `The kernel worker did not start: ${error.message}` })),
            Effect.tapError(() => Scope.close(scope, Exit.void)),
          )
        const handle: Handle = {
          lines,
          scope,
          diagnostics: makeBoundedOutput({ limit: 4096, headLimit: 1024 }),
          ready: Deferred.makeUnsafe(),
          exited: Deferred.makeUnsafe(),
          kill: child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore),
          cutAnswer: Option.none(),
          keptAnswer: Option.none(),
          snapshots: false,
          running: Option.none(),
          seq: 0,
          cells: 0,
          ended: Option.none(),
          bindings: new Set(),
          lost: new Set(),
          left: 0,
          startedAt: 0,
          timer: Option.none(),
          spent: Effect.void,
        }
        handles.set(session, handle)
        yield* child.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runForEach((text) =>
            Exit.match(decodeWorker(text), {
              onFailure: () => kill(handle, `The kernel worker sent a bad frame: ${text.slice(0, 200)}`),
              onSuccess: (frame) => receive(session, handle, frame),
            }),
          ),
          Effect.ignore,
          Effect.forkIn(scope),
        )
        yield* child.stderr.pipe(
          Stream.decodeText,
          Stream.runForEach((text) => Effect.sync(() => handle.diagnostics.append(text))),
          Effect.ignore,
          Effect.forkIn(scope),
        )
        yield* child.exitCode.pipe(
          Effect.map((code) => `code ${code}`),
          Effect.orElseSucceed(() => "a signal"),
          Effect.tap(() => Deferred.done(handle.exited, Exit.void)),
          Effect.flatMap((how) => end(handle, `The kernel worker exited (${how})`)),
          Effect.forkIn(scope),
        )
        const clock = yield* Clock.currentTimeMillis
        const seed = yield* Random.nextIntBetween(0, 2_147_483_647)
        yield* send(handle, { type: "open", session, limits: { computeMs: config.timeoutMs, outputChars: MAX_DISPLAY_CHARS }, clock, seed })
        yield* Deferred.await(handle.ready).pipe(
          Effect.timeoutOrElse({
            duration: READY_MS,
            orElse: () => kill(handle, `The kernel worker did not answer open with ready within ${READY_MS / 1000} s`).pipe(Effect.andThen(Deferred.await(handle.ready))),
          }),
        )
      })

      const held = (session: KernelSessionId) => Option.fromUndefinedOr(handles.get(session))

      const live = (session: KernelSessionId) =>
        Effect.suspend(() =>
          Option.match(held(session), {
            onNone: () => Effect.fail(new WorkerLost({ message: STOPPED })),
            onSome: (handle) => Option.match(handle.ended, { onNone: () => Effect.succeed(handle), onSome: Effect.fail }),
          }),
        )

      const stop = Effect.fn("LineJsonWorkers.stop")(function* (session: KernelSessionId) {
        const handle = held(session)
        handles.delete(session)
        for (const each of Option.toArray(handle)) yield* release(each, STOPPED)
      })

      /** The cell's answer from the worker's `ended`: what it printed, then its value (a cell that returns nothing shows its output alone). */
      const resultOfEnding = (running: Running, ending: Extract<Ending, { readonly _tag: "ended" }>): CellResult => {
        running.display.append(ending.shown)
        const result: CellResult = {
          ok: ending.ok,
          display: running.display.read(),
          truncated: running.display.truncated(),
          bindings: ending.bindings,
          attached: [],
          output: "",
        }
        const kept = keptOf(running)
        if (kept.length === 0) return result
        return { ...result, kept }
      }

      const evaluate = Effect.fn("LineJsonWorkers.evaluate")(function* (session: KernelSessionId, cell: Cell) {
        const handle = yield* live(session)
        if (Option.isSome(handle.running)) return yield* new WorkerLost({ message: "A cell is already running in this kernel" })
        const cellWait = Option.getOrElse(Option.fromUndefinedOr(cell.waitMs), () => waitMs)
        const running: Running = {
          id: `c${++handle.cells}`,
          cell,
          display: makeBoundedOutput({ limit: MAX_DISPLAY_CHARS, headLimit: MAX_DISPLAY_HEAD_CHARS }),
          calls: [],
          inflight: 0,
          decided: false,
          ended: Deferred.makeUnsafe(),
          waitLeft: Math.min(waitMs, cellWait),
          mark: 0,
          waitTimer: Option.none(),
        }
        handle.running = Option.some(running)
        handle.left = config.timeoutMs
        handle.spent = Effect.suspend(() => {
          if (cell.automation === true) return kill(handle, computeSpent)
          return decide(handle, running, "idle")
        })
        return yield* Effect.gen(function* () {
          yield* resume(handle)
          yield* send(handle, {
            type: "eval",
            cell: running.id,
            code: prelude(cell.source),
            tools: cell.tools.map(({ id, description }) => ({ id, description })),
            limits: { computeMs: config.timeoutMs, outputChars: MAX_DISPLAY_CHARS },
          })
          const ending = yield* Deferred.await(running.ended)
          if (ending._tag === "cut") return yield* cutCell(session, handle, running, ending.reason)
          return resultOfEnding(running, ending)
        }).pipe(
          Effect.onInterrupt(() => kill(handle, ABORTED)),
          Effect.ensuring(
            Effect.suspend(() => {
              handle.running = Option.none()
              handle.cutAnswer = Option.none()
              return Effect.andThen(pause(handle), stopWaiting(running))
            }),
          ),
        )
      })

      /** The worker's data globals, asked for by `snapshot`; without snapshots, its globals' names alone, so a restart names each one lost. */
      const snapshot = Effect.fn("LineJsonWorkers.snapshot")(function* (session: KernelSessionId) {
        const handle = yield* live(session)
        if (handle.snapshots) {
          const answer = yield* ask(handle, { type: "snapshot" }, config.timeoutMs)
          if (answer.type === "stored") return boundedOf(answer)
          return yield* kill(handle, `The kernel worker answered snapshot with ${answer.type}`).pipe(Effect.andThen(Effect.fail(new WorkerLost({ message: `Expected stored, got ${answer.type}` }))))
        }
        return {
          bindings: [...handle.bindings].map((name): SnapshotBinding => ({ name, value: unrestorable("luau") })),
          omitted: [...handle.lost].map((name) => ({ name, reason: "unsupported" as const })),
        }
      })

      /** Gives a worker with snapshots its stored values (`{ data }` alone) and names what it defined; one without defines nothing. */
      const restore = Effect.fn("LineJsonWorkers.restore")(function* (session: KernelSessionId, bindings: ReadonlyArray<SnapshotBinding>) {
        const handle = yield* live(session)
        const given = bindings.flatMap(({ name, value }) => Option.toArray(Option.map(decodeData(value), (stored) => ({ name, value: stored.data }))))
        if (!handle.snapshots || given.length === 0) return []
        const answer = yield* ask(handle, { type: "restore", bindings: given }, config.timeoutMs)
        if (answer.type === "restored") return answer.names.filter((name) => given.some((each) => each.name === name))
        return yield* kill(handle, `The kernel worker answered restore with ${answer.type}`).pipe(Effect.andThen(Effect.fail(new WorkerLost({ message: `Expected restored, got ${answer.type}` }))))
      })

      const alive = (session: KernelSessionId) => Effect.sync(() => Option.exists(held(session), (handle) => Option.isNone(handle.ended)))

      return Workers.of({ alive, start, evaluate, snapshot, restore, stop })
    }),
  )
