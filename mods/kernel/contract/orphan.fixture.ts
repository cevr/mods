// A host that dies under its worker (obligation W18): it starts the worker,
// starts a cell that never ends, prints the worker's pid and waits to be
// killed; a SIGKILL runs none of its finalizers, so the worker is orphaned.
// Arguments: the worker command as JSON, the cell's source, the tools it lists.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Duration, Effect, Schema, Stdio } from "effect"
import { is } from "./adapter.ts"
import { bunFrames } from "./bun-frames.ts"

const decodeArgv = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))

const main = Effect.gen(function* () {
  const [command = "[]", source = "", ...listed] = yield* (yield* Stdio.Stdio).args
  const adapter = bunFrames
  const worker = yield* adapter.start(yield* decodeArgv(command), ".")
  if (adapter.capabilities.has("ready")) yield* worker.take(is("Ready"), 10_000)
  yield* worker.evaluate("orphan", source, listed.map((id) => ({ id, description: id })))
  yield* Effect.sleep(Duration.millis(200))
  yield* Console.log(String(worker.pid))
  return yield* Effect.never
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))
