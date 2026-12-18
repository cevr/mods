// A fake `ssh` for the box endpoint's real ssh seams (cmd/pool/box-endpoint/ssh.ts): the "box" is a scratch HOME on
// this machine (POOL_BOX_HOME). Nothing leaves this machine.
//   ssh -F <gateway> -o BatchMode=yes instabox-<box> <command>   runs <command> in sh with HOME the box's; the box's
//     port (the grant's, 18080) reads as the home port the forward holds, so a request in the box reaches the endpoint.
//   ssh ... -R 127.0.0.1:<boxPort>:127.0.0.1:<homePort> box-endpoint 'cat >/dev/null'   holds that forward until its
//     stdin ends (the home's end of the pipe), as the real one does.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Config, Effect, Exit, FileSystem, Option, Path, Stdio, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

const FORWARD = /^127\.0\.0\.1:\d+:127\.0\.0\.1:(\d+)$/

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const home = yield* Config.String("POOL_BOX_HOME")
  const held = path.join(home, ".forward-port")
  const args = yield* stdio.args
  const input = stdio.stdin.pipe(Stream.decodeText(), Stream.mkString, Effect.orElseSucceed(() => ""))
  const forward = Arr.findFirst(args, (arg) => FORWARD.test(arg))
  if (Option.isSome(forward)) {
    yield* fs.writeFileString(held, Option.getOrElse(Option.flatMap(Option.fromNullishOr(FORWARD.exec(forward.value)), (found) => Option.fromUndefinedOr(found[1])), () => ""))
    yield* input
    yield* fs.remove(held).pipe(Effect.ignore)
    return 0
  }
  const port = yield* fs.readFileString(held).pipe(Effect.orElseSucceed(() => "18080"))
  const command = Option.getOrElse(Arr.last(args), () => "true").replaceAll("127.0.0.1:18080", `127.0.0.1:${port}`)
  const sent = yield* input
  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(ChildProcess.make("sh", ["-c", command], {
      cwd: home, env: { HOME: home }, extendEnv: true, forceKillAfter: "2 seconds", stdin: Stream.make(new TextEncoder().encode(sent)),
    }))
    const [, , code] = yield* Effect.all([
      Stream.run(child.stdout, stdio.stdout({ endOnDone: false })),
      Stream.run(child.stderr, stdio.stderr({ endOnDone: false })),
      child.exitCode,
    ], { concurrency: 3 })
    return Number(code)
  }))
})

BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)), {
  disableErrorReporting: true,
  teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: (code) => Number(code), onFailure: () => 255 })),
})
