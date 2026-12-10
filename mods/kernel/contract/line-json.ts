// The suite's adapter for the line-JSON worker protocol (its schema and notes
// live in ../line-json.ts, the one definition the plugin's host side reads
// too): it starts a worker, sends host frames and records the worker's frames
// as the suite's events.
import { Cause, Effect, Option, Queue, Ref, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { decodeWorker, encodeHost, type HostFrame, shownEnd, type WorkerFrame } from "../line-json.ts"
import { type Adapter, Answer, type Capability, Event, makeLog, Missing, type Tool } from "./adapter.ts"

/** The limits the suite opens and runs cells with. */
export const LIMITS = { computeMs: 30_000, outputChars: 8_000 }

const CAPABILITIES: ReadonlySet<Capability> = new Set(["ready", "givenClock", "snapshot"])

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
                Event.Ended({ cell: frame.cell, ok: frame.status === "ok", display: `${printed}${shownEnd(frame)}`, bindings: frame.bindings, attached: [] }),
              )
            }
            case "cut":
              return yield* log.push(Event.CutAnswer({ cell: frame.cell }))
            case "stored":
              return yield* log.push(Event.Stored({ bindings: frame.bindings, omitted: frame.omitted.map((each) => each.name) }))
            case "restored":
              return yield* log.push(Event.Restored({ names: frame.names }))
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
        snapshot: send({ type: "snapshot" }),
        restore: (bindings) => send({ type: "restore", bindings }),
        sendLine,
        close: send({ type: "close" }).pipe(Effect.andThen(Queue.end(lines)), Effect.asVoid),
        kill: handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore),
        events: log.events,
        wire: log.wire,
        take: log.take,
      }
    }),
}
