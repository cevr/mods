// A poll's answer that says what the last one did publishes nothing, so the signal behind it (reading.ts `readSession`)
// is not set and nothing that reads it runs; an answer that differs is published once, what it keeps the same objects.
import { expect } from "bun:test"
import type { PaneWorkerView } from "@dotfiles/opencode-pane-agent/worker"
import { CHANGED } from "@dotfiles/opencode-wake/wake"
import { Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { keptWorkers } from "./pane-agent.ts"
import { followAnswers } from "./reading.ts"

const worker = (id: string, update: string): PaneWorkerView => ({
  id, parentSessionID: "ses_a", harness: "agy", role: "worker", unit: id, blockId: "b", rexSessionId: "r", resultFile: "f", state: "working", update, startedAt: 1, updatedAt: 1,
})

it.effect("an answer that says what the last one did publishes nothing; one that differs keeps the workers that read the same", () =>
  Effect.gen(function* () {
    const handlers = new Set<(event: { readonly details: object }) => void>()
    const events = {
      listen: (handler: (event: { readonly details: object }) => void) => {
        handlers.add(handler)
        return () => void handlers.delete(handler)
      },
    }
    const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow)
    const changed = (sessionID: string) =>
      Effect.andThen(Effect.sync(() => handlers.forEach((handler) => handler({ details: { type: CHANGED, data: { sessionID } } }))), settle)
    let update = "reads"
    let asked = 0
    const published: Array<ReadonlyArray<PaneWorkerView>> = []
    const { stop } = followAnswers(
      events,
      "ses_a",
      // Each answer is decoded afresh: equal to the last, never the same object.
      Effect.yieldNow.pipe(Effect.map(() => {
        asked++
        return Option.some([worker("one", "waits"), worker("two", update)])
      })),
      { keep: keptWorkers },
      (answer) => published.push(...Option.toArray(answer)),
    )
    yield* settle
    yield* changed("ses_a")
    yield* changed("ses_a")
    yield* changed("ses_other")
    expect(asked).toBe(3)
    expect(published).toEqual([[worker("one", "waits"), worker("two", "reads")]])
    update = "edits"
    yield* changed("ses_a")
    expect(published.map((workers) => workers.map((each) => each.update))).toEqual([["waits", "reads"], ["waits", "edits"]])
    expect(new Set(published.map(([first]) => first)).size).toBe(1)
    stop()
    yield* changed("ses_a")
    expect(asked).toBe(4)
  }),
)
