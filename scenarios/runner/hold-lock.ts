// `bun scenarios/runner/hold-lock.ts <file>`: takes the kernel's lock on <file>, waiting for it as long as another
// process holds it, says `held`, and holds it until its stdin ends or it is stopped. The pair cache's lock (cache.ts)
// runs it, since a blocked thread is the one waiter the holder's release wakes for certain: the kernel ends the lock with
// its holder, and no folder watch or pause stands between a release and the next make.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Console, Effect, Option, Stdio, Stream } from "effect"
import { holdBlocking } from "../../mods/work/process/flock.ts"

const hold = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const file = yield* Effect.fromOption(Option.fromUndefinedOr((yield* stdio.args)[0]))
  yield* holdBlocking(file)
  yield* Console.log("held")
  yield* Stream.runDrain(stdio.stdin)
})

BunRuntime.runMain(hold.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
