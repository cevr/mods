/**
 * The kernel worker on the psychoscript engine (psycho.ts): the Bun worker's process, pipes and frame loop
 * (program.ts `runWorker`), its cells run by a psychoscript session. Started in the Bun worker's place when the
 * kernel's engine is "psychoscript".
 *
 * @module
 */
import { descriptorTransport, die, runWorker, watchParent } from "./program.ts"
import { makePsychoEvaluator } from "./psycho.ts"

if (import.meta.main) {
  watchParent()
  const stray: unknown[] = []
  let report: ((cause: unknown) => void) | undefined
  const uncaught = (cause: unknown) => (report ? report(cause) : stray.push(cause))
  process.on("uncaughtException", uncaught)
  process.on("unhandledRejection", uncaught)
  await runWorker(
    descriptorTransport(),
    process.cwd(),
    (handler) => {
      report = handler
      for (const cause of stray.splice(0)) handler(cause)
    },
    makePsychoEvaluator,
  ).then(() => process.exit(0), die)
}
