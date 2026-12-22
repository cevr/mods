// A poll's answer that says what the last one did publishes nothing, so the signal behind it (reading.ts `readSession`)
// is not set and nothing that reads it runs; an answer that differs is published once, what it keeps the same objects.
import { expect } from "bun:test"
import { type DockStep, decodeDockUnits, type DockUnits } from "@dotfiles/decider/dock-record"
import type { PaneWorkerView } from "@dotfiles/opencode-pane-agent/worker"
import { CHANGED } from "@dotfiles/opencode-wake/wake"
import { Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { keptWorkers } from "./pane-agent.ts"
import { followAnswers } from "./reading.ts"
import { dockSteps } from "../tui/dock-steps.ts"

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

it.effect("a dock answer equal to the last sets nothing; one whose units alone moved gives the same steps, so no row is read", () =>
  Effect.gen(function* () {
    const step = (n: number): DockStep => ({ child: `ses_${n}`, role: "implementor", unit: `unit-${n}`, round: 1 })
    let phase = "implement"
    const published: Array<DockUnits> = []
    const { refresh, stop } = followAnswers(
      { listen: () => () => {} },
      "ses_root",
      Effect.sync(() => decodeDockUnits({ units: [{ unit: "u", run: "r", phase, round: 1, status: "open" }], steps: Array.from({ length: 40 }, (_, n) => step(n)) })),
      {},
      (answer) => published.push(...Option.toArray(answer)),
    )
    const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow)
    yield* settle
    refresh()
    yield* settle
    expect(published).toHaveLength(1)
    phase = "verify"
    refresh()
    yield* settle
    expect(published).toHaveLength(2)
    const steps = dockSteps()
    expect(new Set(published.map((answer) => steps.take(Option.some(answer)))).size).toBe(1)
    stop()
  }),
)
