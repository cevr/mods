// A command run to its end through the platform's child processes: its exit code, its stdout as bytes (a git bundle,
// a tar) and its stderr as text. The home side of a carry (carry.ts) and the scratch boxes of the laws
// (dir.fixture.ts) run on it.
import { Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { BoxFailed } from "../service.ts"

export interface Ran {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: string
}

/** Run argv in cwd with stdin's bytes; fails only when the command cannot be run. */
export type Run = (cwd: string, argv: ReadonlyArray<string>, stdin?: Uint8Array) => Effect.Effect<Ran, BoxFailed>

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
  const run: Run = (cwd, argv, stdin = new Uint8Array()) =>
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
  return run
})
