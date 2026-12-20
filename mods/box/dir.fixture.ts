// A box as a scratch directory, for the route and carry laws: fake.ts's `run` runs each exec for real (sh, git,
// base64, tar) in <root>/<box>, as the box user's home; its `stream` property runs a command with real streams for the
// carry's bounded transfers. The home is another directory no box call names.
import { Effect, FileSystem, Path } from "effect"
import type { BoxStreamed, BoxRun } from "./fake.ts"
import { type BoxName, type ExecResult, InstaboxFailure } from "./instabox.ts"
import { runner } from "./process/run.ts"

/** The `run` of fakeInstabox over real processes in scratch directories under `root`. */
export const dirRunner = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const homeOf = (box: BoxName) =>
    Effect.gen(function* () {
      const home = path.join(root, box)
      yield* fs.makeDirectory(home, { recursive: true }).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))
      return home
    })
  const plain = (box: BoxName, argv: ReadonlyArray<string>, stdin: string): Effect.Effect<ExecResult, InstaboxFailure> =>
    Effect.gen(function* () {
      const home = yield* homeOf(box)
      const ran = yield* run(home, argv, new TextEncoder().encode(stdin)).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.reason })))
      const result: ExecResult = { exitCode: ran.exitCode, stdout: new TextDecoder().decode(ran.stdout), stderr: ran.stderr }
      return result
    })
  const stream: NonNullable<BoxRun["stream"]> = (box, argv, stdin) =>
    Effect.gen(function* () {
      const home = yield* homeOf(box)
      const spawned = yield* run.spawn(home, argv, stdin).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.reason })))
      const handle: BoxStreamed = { stdout: spawned.stdout, stderr: spawned.stderr, exitCode: spawned.exitCode }
      return handle
    })
  return Object.assign(plain, { stream })
})
