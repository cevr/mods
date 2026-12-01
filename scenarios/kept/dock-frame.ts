// The dock under the composer counts the running shells as jobs and shows only the active rows: the Prime shells
// acceptance (tests/prime-shells.test.ts) on the fork from source, beside the scratch server's scenarios.
import { Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

export const dockFrame: Scenario = {
  name: "dock-frame",
  covers: ["mods/prime/", "cmd/prime/", "mods/kernel/", "scenarios/dock-frame.ts", "scenarios/prime-shells.ts", "tests/prime-shells.test.ts"],
  always: false,
  server: false,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const command = ChildProcess.make(process.execPath, ["test", "--timeout", "180000", "tests/prime-shells.test.ts"], {
      cwd: scratch.repo,
      env: { OPENCODE_DEV: scratch.fork, TMPDIR: scratch.dir },
      extendEnv: true,
      stdin: "ignore",
      forceKillAfter: "5 seconds",
    })
    const handle = yield* spawner.spawn(command)
    const [said, code] = yield* Effect.all([handle.all.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], { concurrency: 2 })
    const tail = said.trim().split("\n").slice(-6)
    return outcomeOf([[code === 0, `tests/prime-shells.test.ts on the fork exits ${code}`]], tail)
  }).pipe(Effect.scoped, Effect.orDie),
}
