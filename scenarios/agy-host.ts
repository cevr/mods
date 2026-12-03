// A stand-in for the server, for mods/acp-agent/process/agents.test.ts: one process that loads the plugin's workers
// (model.ts) on the real agy command line (cli.ts) over a fake agy whose usage read hangs, begins one usage read by a
// start's admit (login `main`) and one by a child's turn (login `out`, signed in once main's read runs), each on a
// fiber the plugin does not own and that cannot be interrupted, as the host's are; then waits to be ended. On SIGTERM
// its teardown runs as the server's may (AGY_HOST_MODE): `teardown` reaches the plugin's scope and closes it;
// `stuck` is held ahead of it (its own finalizer, added last, so run first) and, when AGY_HOST_DEADLINE_MS is above
// 0, after that long ends the process with no further finalizer, as the server's shutdown deadline (process.exit)
// does: here by SIGKILL from a shell, so no finalizer of this process runs.
// Its inputs: AGY_HOST_LOGINS (the logins folder), AGY_HOST_USAGE (the plugin's state folder), AGY_HOST_LOG (the fake
// agy's log).
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Context, Duration, Effect, FileSystem, Layer, Match, Option, Path, Schedule } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { KNOWLTON } from "../decider/sabbath.ts"
import { readFakeAgyLog } from "./fake-agy-log.ts"
import { writeHome } from "../mods/acp-agent/filesystem/home.ts"
import * as FilesystemLogins from "../mods/acp-agent/filesystem/logins.ts"
import { around, makeSeen } from "../mods/acp-agent/memory/doubles.ts"
import * as Model from "../mods/acp-agent/model.ts"
import * as ProcessAgents from "../mods/acp-agent/process/agents.ts"
import * as ProcessCli from "../mods/acp-agent/process/cli.ts"

/** Mark `label` signed in, as the fake agy reads a sign-in. */
const signedIn = (logins: string, label: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = path.join(logins, label, ".gemini", "antigravity-cli")
    yield* fs.makeDirectory(dir, { recursive: true })
    yield* fs.writeFileString(path.join(dir, "fake-agy-signed-in"), "")
  })

/** Wait until the fake agy has begun `count` usage reads. */
const readsBegun = (log: string, count: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => ""))
    return readFakeAgyLog(text).filter((line) => line.argv?.[0] === "usage").length >= count
  }).pipe(
    Effect.flatMap((begun) => Effect.when(Effect.fail("pending"), Effect.succeed(!begun))),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(50)), times: 400 }),
    Effect.orDie,
  )

/** End this process at once, with no further finalizer: SIGKILL from a shell whose parent it is. */
const endNow = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  yield* spawner.exitCode(ChildProcess.make("/bin/sh", ["-c", "kill -KILL $PPID"], { forceKillAfter: "1 second" }))
}).pipe(Effect.ignore)

const main = Effect.gen(function* () {
  const logins = yield* Config.String("AGY_HOST_LOGINS")
  const usage = yield* Config.String("AGY_HOST_USAGE")
  const log = yield* Config.String("AGY_HOST_LOG")
  const mode = yield* Config.String("AGY_HOST_MODE")
  const deadline = yield* Config.Number("AGY_HOST_DEADLINE_MS").pipe(Config.withDefault(0))
  const path = yield* Path.Path
  const fake = yield* path.fromFileUrl(new URL("./fake-agy.ts", import.meta.url))
  const bridge = yield* path.fromFileUrl(new URL("../cmd/acp-agent/bridge.ts", import.meta.url))
  const paths = { spool: path.join(usage, "spool"), bridge, logins, usage }
  yield* signedIn(logins, "main")
  const seen = yield* makeSeen
  const cli = ProcessCli.layer(["env", `FAKE_AGY_LOG=${log}`, "FAKE_AGY_USAGE_HANGS=1", "bun", fake])
  const agents = ProcessAgents.layer({ argv: ["bun", fake], prepare: (geminiDir) => Effect.orDie(writeHome(paths, geminiDir, "bun", "You are a test worker.")), env: {} })
  const services = yield* Layer.build(Layer.provideMerge(Model.layer({ place: KNOWLTON }), Layer.mergeAll(Layer.provideMerge(agents, around(seen)), cli, FilesystemLogins.layer(logins))))
  const workers = Context.get(services, Model.Workers)
  // A teardown held ahead of the plugin's scope: added after it, so run before it.
  yield* Effect.addFinalizer(() =>
    Match.value(mode).pipe(
      Match.when("teardown", () => Effect.void),
      Match.orElse(() => Effect.andThen(Effect.sleep(Duration.millis(deadline)), Effect.when(endNow, Effect.succeed(deadline > 0))).pipe(Effect.andThen(Effect.never))),
    ),
  )
  yield* Effect.forkDetach(Effect.uninterruptible(workers.admit("ses_admit")))
  yield* readsBegun(log, 1)
  yield* signedIn(logins, "out")
  yield* Effect.forkDetach(Effect.uninterruptible(workers.turn({ model: Option.none(), sessionID: "ses_turn", prompt: "hi", text: () => Effect.void, hold: () => Effect.never })))
  yield* readsBegun(log, 2)
  yield* Effect.never
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))
