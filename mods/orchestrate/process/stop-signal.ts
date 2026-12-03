// The process's stop, as it begins: the signal a host stops on (SIGTERM, SIGINT), heard once, before any teardown, so
// what must be said at a stop does not wait on finalizers a shutdown deadline may cut short.
import { Effect, type Scope } from "effect"

const SIGNALS = ["SIGTERM", "SIGINT"] as const

/** Runs `said` (with the caller's services) the first time the process is told to stop, while the scope lives. */
export const onStop = (said: Effect.Effect<void>): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const run = Effect.runForkWith(yield* Effect.context<never>())
    const listener = () => {
      run(said)
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => SIGNALS.forEach((signal) => process.once(signal, listener))),
      () => Effect.sync(() => SIGNALS.forEach((signal) => process.off(signal, listener))),
    )
  })
