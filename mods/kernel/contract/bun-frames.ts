// The adapter for today's boundary: the worker started as the plugin starts it
// (worker/workers.ts `spawn`: a shell that points stderr at stdout, its own
// process group), frames (../frame.ts) as JSON lines on fd 3 (worker to host)
// and fd 4 (host to worker), the cell's output on stdout closed by its marker.
import { Cause, Effect, Option, Queue, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Request, Response } from "../frame.ts"
import { makeFrameReader, makeOutputScanner, REQUEST_FD, RESPONSE_FD } from "../wire.ts"
import { type Adapter, Answer, type Capability, Event, makeLog, Missing, type Tool } from "./adapter.ts"

const decodeResponse = Schema.decodeUnknownExit(Schema.fromJsonString(Response))
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Request))
const fdOf = (fd: number): `fd${number}` => `fd${fd}`

/** A frame as the events it means. */
const eventsOf = (frame: Response): ReadonlyArray<Event> => {
  switch (frame.type) {
    case "ready":
      return [Event.Ready()]
    case "call":
      return [Event.Call({ call: frame.call, name: frame.name, input: frame.input, explicit: frame.explicit })]
    case "evaluated":
      return [Event.Ended({ cell: frame.id, ok: frame.ok, display: frame.display, bindings: frame.bindings, attached: frame.attached })]
    case "snapshot":
      return [Event.Stored({ bindings: frame.bindings, omitted: frame.omitted.map((each) => each.name) })]
    case "restored":
      return [Event.Restored({ names: frame.names })]
    case "cutting":
      return [Event.Cutting({ cell: frame.id })]
    case "cut":
      return [Event.CutAnswer({ cell: frame.id })]
    // A cell that runs on, and its end: the contract's cells end in their turn, so its events have none.
    case "line":
    case "moved":
    case "continued":
    case "resting":
    case "resumed":
    case "rejoin":
      return []
  }
}

const replyOf = (call: string, answer: Answer): Request =>
  Answer.$match(answer, {
    Value: ({ value }): Request => ({ type: "reply", call, ok: true, value }),
    Running: ({ value, handle }): Request => ({ type: "reply", call, ok: true, value, running: handle }),
    Failure: ({ message }): Request => ({ type: "reply", call, ok: false, message }),
  })

const CAPABILITIES: ReadonlySet<Capability> = new Set(["ready", "marker", "snapshot", "attach", "held", "cutHandshake"])

export const bunFrames: Adapter = {
  protocol: "bun-frames",
  capabilities: CAPABILITIES,
  start: (argv, directory) =>
    Effect.gen(function* () {
      const log = yield* makeLog
      const lines = yield* Queue.unbounded<string, Cause.Done>()
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner
        .spawn(
          ChildProcess.make("/bin/sh", ["-c", 'exec "$@" 2>&1', "opencode-kernel", ...argv], {
            cwd: directory,
            env: { BUN_BE_BUN: "1" },
            extendEnv: true,
            detached: true,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "ignore",
            additionalFds: {
              [fdOf(RESPONSE_FD)]: { type: "output" },
              [fdOf(REQUEST_FD)]: { type: "input", stream: Stream.fromQueue(lines).pipe(Stream.encodeText) },
            },
            killSignal: "SIGKILL",
            forceKillAfter: "1 second",
          }),
        )
        .pipe(Effect.mapError((error) => new Missing({ what: `the worker did not start: ${error.message}` })))
      const marker = { token: "" }
      const reader = makeFrameReader()
      yield* handle.getOutputFd(RESPONSE_FD).pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            const read = reader.push(chunk)
            for (const text of read.frames) {
              yield* log.line({ way: "worker", text })
              const decoded = decodeResponse(text)
              if (decoded._tag === "Failure") yield* log.push(Event.Bad({ line: text, reason: "not a Response" }))
              else for (const event of eventsOf(decoded.value)) yield* log.push(event)
            }
            for (const error of Option.toArray(Option.fromNullishOr(read.error))) yield* log.push(Event.Bad({ line: "", reason: error }))
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      )
      const scanner = makeOutputScanner(() => marker.token)
      yield* handle.stdout.pipe(
        Stream.decodeText,
        Stream.runForEach((text) =>
          Effect.gen(function* () {
            yield* log.line({ way: "stdout", text })
            for (const segment of scanner.push(text)) {
              if (segment.text !== "") yield* log.push(Event.Output({ text: segment.text }))
              for (const token of Option.toArray(Option.fromNullishOr(segment.marker))) yield* log.push(Event.OutputEnded({ cell: token.slice(1) }))
            }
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
      const send = (frame: Request) => sendLine(encodeRequest(frame))
      const ids = { next: 0 }
      const id = () => `q${++ids.next}`
      return {
        pid: handle.pid,
        evaluate: (cell: string, source: string, tools: ReadonlyArray<Tool>) =>
          Effect.suspend(() => {
            marker.token = `t${cell}`
            return send({ type: "evaluate", id: cell, token: marker.token, source, tools, withheld: [] })
          }),
        reply: (call: string, answer: Answer) => send(replyOf(call, answer)),
        cut: (cell: string, calls: ReadonlyArray<string>) => send({ type: "cut", id: cell, reason: "waiting", calls: calls.map((call) => ({ call, state: "pending" })) }),
        snapshot: Effect.suspend(() => send({ type: "snapshot", id: id() })),
        restore: (bindings) => Effect.suspend(() => send({ type: "restore", id: id(), bindings })),
        sendLine,
        close: Queue.end(lines).pipe(Effect.asVoid),
        kill: handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore),
        events: log.events,
        wire: log.wire,
        take: log.take,
      }
    }),
}
