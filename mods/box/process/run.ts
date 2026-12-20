// A command run to its end through the platform's child processes: its exit code, its stdout as bytes (a git bundle,
// a tar) and its stderr as text; and a spawn whose stdin and stdout are streams, for a carry too large to hold whole
// (carry.ts). The home side of a carry and the scratch boxes of the laws (dir.fixture.ts) run on it.
import { Effect, Stream, type Scope } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { PlatformError } from "effect/PlatformError"
import { BoxFailed } from "../service.ts"

export interface Ran {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: string
}

/** A running child's streams and exit code; the child lives until the caller's scope closes. */
export interface Streamed {
  readonly stdout: Stream.Stream<Uint8Array, PlatformError>
  readonly stderr: Stream.Stream<Uint8Array, PlatformError>
  readonly exitCode: Effect.Effect<number, PlatformError>
}

/** Run argv in cwd with stdin's bytes; fails only when the command cannot be run. */
export interface Run {
  (cwd: string, argv: ReadonlyArray<string>, stdin?: Uint8Array): Effect.Effect<Ran, BoxFailed>
  /** Spawn argv in cwd with stdin streamed (empty when absent); its bytes are never held whole. */
  readonly spawn: (
    cwd: string,
    argv: ReadonlyArray<string>,
    stdin?: Stream.Stream<Uint8Array, PlatformError>,
  ) => Effect.Effect<Streamed, BoxFailed, Scope.Scope>
}

const joinedBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return bytes
}

/** The runner over this process's spawner. */
export const runner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const spawn: Run["spawn"] = (cwd, argv, stdin = Stream.empty) =>
    Effect.gen(function* () {
      const [command = "true", ...args] = argv
      const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin, forceKillAfter: "2 seconds" }))
      const streamed: Streamed = { stdout: handle.stdout, stderr: handle.stderr, exitCode: Effect.map(handle.exitCode, Number) }
      return streamed
    }).pipe(Effect.mapError((error) => new BoxFailed({ reason: `${argv.join(" ")}: ${error.message}` })))
  const base = (cwd: string, argv: ReadonlyArray<string>, stdin: Uint8Array = new Uint8Array()): Effect.Effect<Ran, BoxFailed> =>
    Effect.scoped(
      Effect.gen(function* () {
        const [command = "true", ...args] = argv
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: Stream.make(stdin), forceKillAfter: "2 seconds" }))
        const chunks: Array<Uint8Array> = []
        const [, stderr, code] = yield* Effect.all(
          [Stream.runForEach(handle.stdout, (chunk) => Effect.sync(() => void chunks.push(chunk))), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
          { concurrency: 3 },
        )
        const ran: Ran = { exitCode: Number(code), stdout: joinedBytes(chunks), stderr }
        return ran
      }),
    ).pipe(Effect.mapError((error) => new BoxFailed({ reason: `${argv.join(" ")}: ${error.message}` })))
  const run: Run = Object.assign(base, { spawn })
  return run
})
