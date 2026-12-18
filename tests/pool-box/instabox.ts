// A fake `instabox`: `instabox ssh-config <box>` prints a gateway config naming this machine (tests/pool-box/ssh.ts
// is the ssh that reads it); anything else fails.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Exit, Stdio, Stream } from "effect"

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const args = yield* stdio.args
  if (args.length !== 2 || args[0] !== "ssh-config") return 2
  yield* Stream.run(Stream.make(`Host instabox-${args[1]}\n  HostName 127.0.0.1\n`), stdio.stdout({ endOnDone: false }))
  return 0
})

BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)), {
  disableErrorReporting: true,
  teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: (code) => Number(code), onFailure: () => 1 })),
})
