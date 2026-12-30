// The merge queue's locks as files in one folder of the host (`flock`, mods/work/process/flock.ts), so every process that
// runs the plugin takes the same ones; a process that ends lets go of its own.
import { Effect, Layer } from "effect"
import { QueueLock } from "@dotfiles/opencode-orchestrate/merge-queue"
import { LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"
import { hold } from "@dotfiles/opencode-work/process/flock"

export const layer = (folder: string) =>
  Layer.succeed(QueueLock, QueueLock.of({
    holding: (name) => (effect) =>
      Effect.scoped(
        hold(`${folder}/${name}.lock`, "exclusive").pipe(
          Effect.mapError((held) => new LedgerUnavailable({ reason: `the merge queue's lock was not taken: ${held.message}` })),
          Effect.andThen(effect),
        ),
      ),
  }))
