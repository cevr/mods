// A box as a scratch directory, for the route and carry laws: fake.ts's `run` runs each exec for real (sh, git,
// base64, tar) in <root>/<box>, as the box user's home. The home is another directory no box call names.
import { Effect, FileSystem, Path } from "effect"
import { type BoxName, type ExecResult, InstaboxFailure } from "./instabox.ts"
import { runner } from "./process/run.ts"

/** The `run` of fakeInstabox over real processes in scratch directories under `root`. */
export const dirRunner = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  return (box: BoxName, argv: ReadonlyArray<string>, stdin: string): Effect.Effect<ExecResult, InstaboxFailure> =>
    Effect.gen(function* () {
      const home = path.join(root, box)
      yield* fs.makeDirectory(home, { recursive: true }).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))
      const ran = yield* run(home, argv, new TextEncoder().encode(stdin)).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.reason })))
      const result: ExecResult = { exitCode: ran.exitCode, stdout: new TextDecoder().decode(ran.stdout), stderr: ran.stderr }
      return result
    })
})
