// An opener held in memory: it answers what `answer` says for each latch it
// is asked, and records the latches asked; with no `answer` it cannot be
// reached. `deciding` runs between the ask and the answer, as the time the
// real opener takes to decide (its pool, its pace): what lands meanwhile is
// what `answer` then reads. The model's tests script it.
import { Effect, Layer } from "effect"
import type { Latch, Opened } from "../latch.ts"
import { Opener, OpenerUnavailable } from "../service.ts"

export interface MemoryOpener {
  answer: ((latch: Latch) => Opened) | undefined
  deciding: (latch: Latch) => Effect.Effect<void>
  readonly asked: Array<Latch>
}

export const empty = (answer?: (latch: Latch) => Opened): MemoryOpener => ({ answer, deciding: () => Effect.void, asked: [] })

export const layer = (memory: MemoryOpener) =>
  Layer.succeed(Opener, {
    open: (latch) =>
      Effect.suspend(() => {
        memory.asked.push(latch)
        return memory.deciding(latch)
      }).pipe(
        Effect.flatMap(() =>
          Effect.suspend(() => (memory.answer === undefined ? Effect.fail(new OpenerUnavailable({ message: "no opener" })) : Effect.succeed(memory.answer(latch)))),
        ),
      ),
  })
