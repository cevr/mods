// A box as a scratch directory, for the route, carry and kernel laws: fake.ts's `run` runs each exec for real (sh, git,
// base64, tar) in <root>/<box>, as the box user's home; its `stream` property runs a command with real streams for the
// carry's bounded transfers, and its `tunnel` property makes the kernel's channel. All three are ONE box command, as
// the real seam's are one ssh: a clean environment (ssh carries none of the home's variables) whose HOME is the box's
// directory and whose PATH is the home's (where the box finds bun and git), in that directory. The home is another
// directory no box call names.
import { Config, Effect, FileSystem, Path } from "effect"
import type { BoxStreamed, BoxRun } from "./fake.ts"
import { type BoxName, type ExecResult, InstaboxFailure } from "./instabox.ts"
import { quote } from "./cli/instabox.ts"
import { runner } from "./process/run.ts"

/** The `run` of fakeInstabox over real processes in scratch directories under `root`. */
export const dirRunner = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const searched = yield* Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin"))
  const homeOf = (box: BoxName) =>
    Effect.gen(function* () {
      const home = path.join(root, box)
      yield* fs.makeDirectory(home, { recursive: true }).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))
      return home
    })
  /** The box command: argv as the box user runs it, in the box's home. */
  const inBox = (home: string, argv: ReadonlyArray<string>): ReadonlyArray<string> => [
    "/usr/bin/env",
    "-i",
    `HOME=${home}`,
    `PATH=${searched}`,
    "/bin/sh",
    "-c",
    `cd "$HOME" && exec ${argv.map(quote).join(" ")}`,
  ]
  const plain = (box: BoxName, argv: ReadonlyArray<string>, stdin: string): Effect.Effect<ExecResult, InstaboxFailure> =>
    Effect.gen(function* () {
      const home = yield* homeOf(box)
      const ran = yield* run(home, inBox(home, argv), new TextEncoder().encode(stdin)).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.reason })))
      const result: ExecResult = { exitCode: ran.exitCode, stdout: new TextDecoder().decode(ran.stdout), stderr: ran.stderr }
      return result
    })
  const stream: NonNullable<BoxRun["stream"]> = (box, argv, stdin) =>
    Effect.gen(function* () {
      const home = yield* homeOf(box)
      const spawned = yield* run.spawn(home, inBox(home, argv), stdin).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.reason })))
      const handle: BoxStreamed = { stdout: spawned.stdout, stderr: spawned.stderr, exitCode: spawned.exitCode }
      return handle
    })
  const tunnel: NonNullable<BoxRun["tunnel"]> = (box, argv) => Effect.map(homeOf(box), (home) => inBox(home, argv))
  return Object.assign(plain, { stream, tunnel })
})
