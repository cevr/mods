// The platform adapter for a folder watch that is in place when the call returns (node:fs `watch`, registered before it
// answers). Effect's FileSystem.watch starts on its fiber's first run, at no point a caller can see, so a change made
// between a failed try and that start is lost; a waiter that must not miss one (the pair cache's lock, cache.ts) takes
// this instead. Each change publishes to `changed`; the scope closes the watch.
import { watch } from "node:fs"
import { Effect, PubSub } from "effect"

export const watchNow = (dir: string, changed: PubSub.PubSub<true>) =>
  Effect.acquireRelease(
    Effect.sync(() => watch(dir, () => PubSub.publishUnsafe(changed, true))),
    (watcher) => Effect.sync(() => watcher.close()),
  )
