// A broken line-JSON worker for the teeth of line-json-workers.test.ts: the
// worker named by the rest of its arguments behind a proxy that breaks one
// thing on the wire, renumbering `seq` over what it drops:
// - `drop-output` drops every output frame;
// - `corrupt-result` gives the worker each successful result's value as 0;
// - `first-result-only` gives the worker a cell's first result alone;
// - `no-cut-answer` drops the worker's answer to a cut;
// - `swallow-exit` stays up when the worker exits, so the host never sees it end;
// - `no-snapshot` takes `snapshot` out of the worker's `ready`, so it looks like a worker without snapshots.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Effect, Queue, Ref, Stdio, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { decodeHost, decodeWorker, encodeHost, encodeWorker } from "../line-json.ts"

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const [mutation = "", program = "", ...rest] = yield* stdio.args
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const toWorker = yield* Queue.unbounded<string, Cause.Done>()
  const out = yield* Queue.unbounded<string, Cause.Done>()
  const worker = yield* spawner.spawn(
    ChildProcess.make(program, rest, { stdin: Stream.fromQueue(toWorker).pipe(Stream.encodeText), stdout: "pipe", stderr: "inherit", killSignal: "SIGKILL" }),
  )
  yield* Stream.fromQueue(out).pipe(Stream.encodeText, Stream.run(stdio.stdout()), Effect.forkScoped)
  const dropped = yield* Ref.make(0)
  const results = yield* Ref.make(0)
  const fromHost = (line: string) =>
    Effect.gen(function* () {
      const decoded = decodeHost(line)
      if (decoded._tag === "Success") {
        const frame = decoded.value
        if (frame.type === "eval") yield* Ref.set(results, 0)
        if (frame.type === "result") {
          const count = yield* Ref.updateAndGet(results, (n) => n + 1)
          if (mutation === "first-result-only" && count > 1) return
          if (mutation === "corrupt-result" && frame.ok) return yield* Queue.offer(toWorker, `${encodeHost({ ...frame, value: 0 })}\n`)
        }
      }
      yield* Queue.offer(toWorker, `${line}\n`)
    })
  const fromWorker = (line: string) =>
    Effect.gen(function* () {
      const decoded = decodeWorker(line)
      if (decoded._tag === "Failure") return yield* Queue.offer(out, `${line}\n`)
      const frame = decoded.value
      const drop = (mutation === "drop-output" && frame.type === "output") || (mutation === "no-cut-answer" && frame.type === "cut")
      if (drop) return yield* Ref.update(dropped, (n) => n + 1)
      const shift = yield* Ref.get(dropped)
      if (mutation === "no-snapshot" && frame.type === "ready") return yield* Queue.offer(out, `${encodeWorker({ type: "ready", seq: frame.seq - shift, cell: frame.cell, session: frame.session })}\n`)
      yield* Queue.offer(out, `${encodeWorker({ ...frame, seq: frame.seq - shift })}\n`)
    })
  yield* stdio.stdin.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(fromHost), Effect.ensuring(Queue.end(toWorker)), Effect.forkScoped)
  yield* worker.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runForEach(fromWorker))
  yield* worker.exitCode.pipe(Effect.ignore)
  if (mutation === "swallow-exit") yield* Effect.never
  yield* Queue.end(out)
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))
