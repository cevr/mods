/**
 * The kernel worker on the psychoscript engine (psycho.ts): the Bun worker's process, pipes and frame loop
 * (program.ts `runWorker`), its cells run by a psychoscript session on the Bun platform's services. Started in the
 * Bun worker's place when the session's engine is "psychoscript".
 *
 * @module
 */
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Layer, Option, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { descriptorTransport, die, end, runWorker, watchParent } from "./program.ts"
import { makePsychoEvaluator } from "./psycho.ts"

/** The worker's services, built once for the life of its process. */
const services = Effect.flatMap(Scope.make(), (scope) => Layer.buildWithScope(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer), scope))

if (import.meta.main) {
  watchParent()
  const stray = new Array<unknown>()
  let report = Option.none<(cause: unknown) => void>()
  const uncaught = (cause: unknown) => Option.match(report, { onNone: () => void stray.push(cause), onSome: (each) => each(cause) })
  process.on("uncaughtException", uncaught)
  process.on("unhandledRejection", uncaught)
  Effect.runPromise(services)
    .then((context) =>
      runWorker(
        descriptorTransport(),
        process.cwd(),
        (handler) => {
          report = Option.some(handler)
          for (const cause of stray.splice(0)) handler(cause)
        },
        makePsychoEvaluator(context, (code) => Effect.sync(() => end(code))),
      ),
    )
    .then(() => end(0), die)
}
