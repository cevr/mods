// A broken worker for the suite's teeth (mutants.test.ts): the real Bun worker
// behind a proxy that breaks one obligation on the wire. It speaks frames on
// its own fd 3 and 4 and passes them to and from the worker, except that it
// drops, doubles or moves the frame or marker its mutation names:
// - `no-ready` drops the ready frame (W1);
// - `double-evaluated` sends each evaluated frame twice (W3);
// - `no-marker` drops the end-of-output marker from stdout (W4);
// - `cut-reordered` sends a cut's answer before its cutting frame (W16).
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Effect, FileSystem, Option, Queue, Ref, Schema, Stdio, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { outputMarker, REQUEST_FD, RESPONSE_FD } from "../../wire.ts"
import { WORKER } from "../../worker/workers.ts"

const typeOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.String })))
const fdOf = (fd: number): `fd${number}` => `fd${fd}`
/** The marker that closes a cell's output, any token (wire.ts `outputMarker`). */
const EMPTY = outputMarker("")
const DELIMITER = EMPTY.slice(0, 1)
const MARKER = new RegExp(`${DELIMITER}${EMPTY.slice(1, -1)}[^${DELIMITER}]*${DELIMITER}`, "g")

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const fs = yield* FileSystem.FileSystem
  const [mutation = ""] = yield* stdio.args
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const worker = yield* spawner.spawn(
    ChildProcess.make("bun", ["--config=/dev/null", "--no-env-file", WORKER], {
      detached: false,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      additionalFds: {
        [fdOf(RESPONSE_FD)]: { type: "output" },
        [fdOf(REQUEST_FD)]: { type: "input", stream: fs.stream(`/dev/fd/${REQUEST_FD}`) },
      },
      killSignal: "SIGKILL",
      forceKillAfter: "1 second",
    }),
  )
  const frames = yield* Queue.unbounded<string, Cause.Done>()
  yield* Stream.fromQueue(frames).pipe(Stream.encodeText, Stream.run(fs.sink(`/dev/fd/${RESPONSE_FD}`, { flag: "a" })), Effect.forkScoped)
  const dropped = Option.liftPredicate(MARKER, () => mutation === "no-marker")
  const held = yield* Ref.make(Option.none<string>())
  const pass = (line: string) => Queue.offer(frames, `${line}\n`)
  const relay = (line: string) =>
    Effect.gen(function* () {
      const type = Option.map(typeOf(line), (frame) => frame.type)
      if (mutation === "no-ready" && Option.contains(type, "ready")) return
      if (mutation === "double-evaluated" && Option.contains(type, "evaluated")) yield* pass(line)
      if (mutation === "cut-reordered" && Option.contains(type, "cutting")) return yield* Ref.set(held, Option.some(line))
      yield* pass(line)
      if (mutation === "cut-reordered" && Option.contains(type, "cut")) for (const cutting of Option.toArray(yield* Ref.get(held))) yield* pass(cutting)
    })
  yield* worker.stdout.pipe(
    Stream.decodeText,
    Stream.map((text) => Option.match(dropped, { onNone: () => text, onSome: (marker) => text.replace(marker, "") })),
    Stream.run(stdio.stdout()),
    Effect.forkScoped,
  )
  yield* worker.getOutputFd(RESPONSE_FD).pipe(Stream.decodeText, Stream.splitLines, Stream.runForEach(relay))
  yield* worker.exitCode
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))
