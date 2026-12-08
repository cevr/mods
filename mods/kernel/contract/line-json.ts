// The line-JSON worker protocol proposed for the Luau worker (its note, in
// WORKER-CONTRACT.md "The line-JSON proposal"): one process per session,
// one JSON object a line on stdin (host to worker) and stdout (worker to host).
// Every worker frame carries `seq` (one counter per session, from 1, no gaps)
// and `cell` (`""` for a frame of the session, not of a cell). The worker
// answers `open` with `ready` before anything else: seq 1, the session's
// first frame, so a host can bound the start (READY_MS, as W1 does for Bun).
// The host gives the clock and the random seed in `open`, so
// nothing a cell observes comes from outside the frames. Field names the note
// leaves open are chosen here: `type` names a frame's kind, and the clock and
// seed travel as `open.clock` and `open.seed`.
import { Cause, Effect, Option, Queue, Ref, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type Adapter, Answer, type Capability, Event, makeLog, Missing, type Tool } from "./adapter.ts"

export const Limits = Schema.Struct({ computeMs: Schema.Number, outputChars: Schema.Number })

/** Host to worker. */
export const HostFrame = Schema.Union([
  Schema.Struct({ type: Schema.Literal("open"), session: Schema.String, limits: Limits, clock: Schema.Number, seed: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("eval"),
    cell: Schema.String,
    code: Schema.String,
    tools: Schema.Array(Schema.Struct({ id: Schema.String, description: Schema.String })),
    limits: Limits,
  }),
  Schema.Struct({ type: Schema.Literal("result"), call: Schema.String, ok: Schema.Literal(true), value: Schema.Json }),
  Schema.Struct({ type: Schema.Literal("result"), call: Schema.String, ok: Schema.Literal(false), error: Schema.String }),
  Schema.Struct({ type: Schema.Literal("cut"), cell: Schema.String, reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("close") }),
])
export type HostFrame = typeof HostFrame.Type

const envelope = { seq: Schema.Number, cell: Schema.String }

/** Worker to host. */
export const WorkerFrame = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready"), ...envelope, session: Schema.String }),
  Schema.Struct({ type: Schema.Literal("started"), ...envelope }),
  Schema.Struct({ type: Schema.Literal("output"), ...envelope, text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("call"), ...envelope, call: Schema.String, name: Schema.String, args: Schema.Json, mode: Schema.Literals(["await", "start"]) }),
  Schema.Struct({ type: Schema.Literal("settled"), ...envelope, call: Schema.String }),
  Schema.Struct({ type: Schema.Literal("yielded"), ...envelope, open: Schema.Array(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("ended"),
    ...envelope,
    status: Schema.Literals(["ok", "error"]),
    value: Schema.Json,
    bindings: Schema.Array(Schema.String),
    lost: Schema.Array(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("cut"), ...envelope, open: Schema.Array(Schema.String), maps: Schema.Array(Schema.Json) }),
  Schema.Struct({ type: Schema.Literal("error"), ...envelope, kind: Schema.String, message: Schema.String }),
])
export type WorkerFrame = typeof WorkerFrame.Type

export const encodeHost = Schema.encodeSync(Schema.fromJsonString(HostFrame))
export const decodeHost = Schema.decodeUnknownExit(Schema.fromJsonString(HostFrame))
export const encodeWorker = Schema.encodeSync(Schema.fromJsonString(WorkerFrame))
const decodeWorker = Schema.decodeUnknownExit(Schema.fromJsonString(WorkerFrame))
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** A value as the display shows it: a string as itself, anything else as JSON. */
export const shown = (value: Schema.Json): string => {
  if (Schema.is(Schema.String)(value)) return value
  return jsonText(value)
}

/** The limits the suite opens and runs cells with. */
export const LIMITS = { computeMs: 30_000, outputChars: 8_000 }

const CAPABILITIES: ReadonlySet<Capability> = new Set(["ready", "givenClock"])

export const lineJson: Adapter = {
  protocol: "line-json",
  capabilities: CAPABILITIES,
  start: (argv, directory, given) =>
    Effect.gen(function* () {
      const log = yield* makeLog
      const lines = yield* Queue.unbounded<string, Cause.Done>()
      const seq = yield* Ref.make(0)
      /** Each cell's output so far, for its display. */
      const output = yield* Ref.make(new Map<string, string>())
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const [program = "", ...rest] = argv
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(program, rest, {
            cwd: directory,
            detached: true,
            stdin: Stream.fromQueue(lines).pipe(Stream.encodeText),
            stdout: "pipe",
            stderr: "ignore",
            killSignal: "SIGKILL",
            forceKillAfter: "1 second",
          }),
        )
        .pipe(Effect.mapError((error) => new Missing({ what: `the worker did not start: ${error.message}` })))
      const receive = (frame: WorkerFrame) =>
        Effect.gen(function* () {
          const last = yield* Ref.getAndSet(seq, frame.seq)
          if (frame.seq !== last + 1) yield* log.push(Event.Bad({ line: `seq ${frame.seq}`, reason: `seq ${frame.seq} after ${last}` }))
          switch (frame.type) {
            case "ready":
              return yield* log.push(Event.Ready())
            case "started":
              return yield* log.push(Event.Started({ cell: frame.cell }))
            case "output":
              yield* Ref.update(output, (all) => new Map(all).set(frame.cell, `${all.get(frame.cell) ?? ""}${frame.text}`))
              return yield* log.push(Event.Output({ text: frame.text }))
            case "call":
              return yield* log.push(Event.Call({ call: frame.call, name: frame.name, input: frame.args, explicit: frame.mode === "start" }))
            case "settled":
              return yield* log.push(Event.Settled({ call: frame.call }))
            case "yielded":
              return yield* log.push(Event.Yielded({ open: frame.open }))
            case "ended": {
              const printed = Option.getOrElse(Option.fromNullishOr((yield* Ref.get(output)).get(frame.cell)), () => "")
              yield* log.push(Event.OutputEnded({ cell: frame.cell }))
              return yield* log.push(
                Event.Ended({ cell: frame.cell, ok: frame.status === "ok", display: `${printed}${shown(frame.value)}`, bindings: frame.bindings, attached: [] }),
              )
            }
            case "cut":
              return yield* log.push(Event.CutAnswer({ cell: frame.cell }))
            case "error":
              return yield* log.push(Event.Bad({ line: frame.message, reason: `the worker's ${frame.kind} error` }))
          }
        })
      yield* handle.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach((text) =>
          Effect.gen(function* () {
            yield* log.line({ way: "worker", text })
            const decoded = decodeWorker(text)
            if (decoded._tag === "Failure") return yield* log.push(Event.Bad({ line: text, reason: "not a worker frame" }))
            return yield* receive(decoded.value)
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      )
      yield* handle.exitCode.pipe(
        Effect.flatMap((code) => log.push(Event.Exited({ code }))),
        Effect.ignore,
        Effect.forkScoped,
      )
      const sendLine = (line: string) =>
        Effect.gen(function* () {
          yield* log.line({ way: "host", text: line })
          yield* Queue.offer(lines, `${line}\n`)
        })
      const send = (frame: HostFrame) => sendLine(encodeHost(frame))
      yield* send({ type: "open", session: "contract", limits: LIMITS, clock: given.clock, seed: given.seed })
      const result = (call: string, answer: Answer): HostFrame =>
        Answer.$match(answer, {
          Value: ({ value }): HostFrame => ({ type: "result", call, ok: true, value }),
          // The proposal has no frame for a call still running past its hold: its value is all it can say.
          Running: ({ value }): HostFrame => ({ type: "result", call, ok: true, value }),
          Failure: ({ message }): HostFrame => ({ type: "result", call, ok: false, error: message }),
        })
      return {
        pid: handle.pid,
        evaluate: (cell: string, code: string, tools: ReadonlyArray<Tool>) => send({ type: "eval", cell, code, tools, limits: LIMITS }),
        reply: (call: string, answer: Answer) => send(result(call, answer)),
        cut: (cell: string) => send({ type: "cut", cell, reason: "waiting" }),
        snapshot: Effect.void,
        restore: () => Effect.void,
        sendLine,
        close: send({ type: "close" }).pipe(Effect.andThen(Queue.end(lines)), Effect.asVoid),
        kill: handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore),
        events: log.events,
        wire: log.wire,
        take: log.take,
      }
    }),
}
