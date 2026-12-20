// A box as a scratch directory, for the route and carry laws: fake.ts's `run` runs each exec for real (sh, git,
// base64, tar) in <root>/<box>, as the box user's home. The home is another directory no box call names.
import { Effect, FileSystem, Path } from "effect"
import { type BoxName, type ExecResult, InstaboxFailure } from "./instabox.ts"
import { quote } from "./cli/instabox.ts"
import { runner } from "./process/run.ts"

/**
 * The `tunnel` of fakeInstabox over the same scratch directories: the box command runs in <root>/<box> with a clean
 * environment whose HOME is that directory (ssh carries none of the home's variables) and whose PATH is `searched`
 * (where the box finds bun), for as long as it lives.
 */
export const dirTunnel = Effect.fnUntraced(function* (root: string, searched: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return (box: BoxName, argv: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, InstaboxFailure> =>
    Effect.gen(function* () {
      const home = path.join(root, box)
      yield* fs.makeDirectory(home, { recursive: true }).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))
      const command: ReadonlyArray<string> = ["/usr/bin/env", "-i", `HOME=${home}`, `PATH=${searched}`, "/bin/sh", "-c", `cd "$HOME" && exec ${argv.map(quote).join(" ")}`]
      return command
    })
})

/** The `run` of fakeInstabox over real processes in scratch directories under `root`. */
export const dirRunner = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  return (box: BoxName, argv: ReadonlyArray<string>, stdin: string): Effect.Effect<ExecResult, InstaboxFailure> =>
    Effect.gen(function* () {
      const home = path.join(root, box)
      yield* fs.makeDirectory(home, { recursive: true }).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))
      // As ssh runs it: HOME is the box user's home (here the box's directory).
      const ran = yield* run(home, ["/usr/bin/env", `HOME=${home}`, ...argv], new TextEncoder().encode(stdin)).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.reason })))
      const result: ExecResult = { exitCode: ran.exitCode, stdout: new TextDecoder().decode(ran.stdout), stderr: ran.stderr }
      return result
    })
})
