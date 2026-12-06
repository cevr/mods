// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: yield* Stream.fromReadableStream({ evaluate: () => Bun.file(fd).stream(), onError: messageOf })
// The bound holds for the whole cell, not only for one call (kernel-never-stalls row 4): on the real worker, on the
// test clock, for drawn sequences of calls of any length (some never answering) made one after another by a root's
// cell and a subagent's, each await gives the cell back by its hold (hold.ts), their sum stays within the cell's
// wait, and the cell is never cut. A call held past its hold answers `Unfinished`, as the model's call path does.
import { describe, expect } from "bun:test"
import { Array as Arr, Clock, Effect, Fiber, Layer, Option, Queue } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { HOLD_MS, holdOf, waitOf, type Role } from "../hold.ts"
import { Unfinished, Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { WAIT_MS } from "../waiting.ts"
import * as ProcessWorkers from "./workers.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { scratch } from "../../../tests/scratch.ts"

/** The worker's directory: a scratch directory of the run's own, removed when its scope closes. */
const scratchWork = Effect.map(
  Effect.acquireRelease(Effect.sync(() => scratch("kernel-hold-")), (dir) => Effect.sync(() => dir[Symbol.dispose]())),
  (dir) => dir.path,
)

/** A root's whole cell waits at most 30 s on its calls: the owner's (plan decision 5). */
const ROOT_CELL_MS = 30_000
/** A call that never answers. */
const NEVER = Number.POSITIVE_INFINITY

/** The sequences: each call's time (ms, or never), drawn from a fixed seed, and the edges. */
const SEQUENCES: ReadonlyArray<ReadonlyArray<number>> = [
  [NEVER, NEVER, NEVER, NEVER, NEVER],
  [HOLD_MS - 1, HOLD_MS, HOLD_MS + 1, NEVER],
  [0, 1, 25_000, NEVER, 9_000, 61_000],
  ...Arr.makeBy(6, (row) => Arr.makeBy(1 + (row % 5), (index) => ((row + 1) * 7_919 * (index + 3) * 104_729) % 70_000)),
]

/** The most one await holds a cell of `role`, and its whole wait, as the plan states them. */
const BOUNDS: Record<Exclude<Role, "automation">, { readonly each: number; readonly cell: number }> = {
  root: { each: HOLD_MS, cell: ROOT_CELL_MS },
  subagent: { each: WAIT_MS, cell: WAIT_MS },
}

/** The tool's answer after `time` on the test clock; none ever for a call that never answers. */
const answerAfter = (time: number, index: number) => {
  if (time === NEVER) return Effect.never
  return Effect.succeed({ index }).pipe(Effect.delay(time))
}

const run = (role: Exclude<Role, "automation">, times: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const workers = yield* Workers
    const session = KernelSessionId.make(`ses_${role}`)
    yield* workers.start(session, yield* scratchWork)
    const reached = yield* Queue.unbounded<number>()
    const awaits: Array<number> = []
    const call: Cell["call"] = (name, _input, how) =>
      Effect.gen(function* () {
        const index = Number(name.slice(1))
        const time = Option.getOrElse(Option.fromUndefinedOr(times[index]), () => NEVER)
        const hold = Option.getOrElse(holdOf(role, how.remainingMs), () => NEVER)
        const startedAt = yield* Clock.currentTimeMillis
        yield* Option.match(Option.fromUndefinedOr(how.bounded), { onNone: () => Effect.void, onSome: (bounded) => bounded })
        yield* Queue.offer(reached, Math.min(time, hold))
        const answer = yield* answerAfter(time, index).pipe(Effect.timeoutOption(hold))
        awaits.push((yield* Clock.currentTimeMillis) - startedAt)
        return Option.getOrElse(answer, () => new Unfinished({ handle: `h_${index}`, value: { runtimeMs: hold } }))
      })
    const names = times.map((_time, index) => `t${index}`)
    const source = `for (const name of [${names.map((name) => `"${name}"`).join(", ")}]) { try { await tools[name]({}) } catch (error) { if (error.name !== "StillRunning") throw error } }; "done"`
    const evaluating = yield* Effect.forkChild(
      workers.evaluate(session, { source, tools: names.map((id) => ({ id, description: id })), call, ...Option.match(waitOf(role), { onNone: () => ({}), onSome: (waitMs) => ({ waitMs }) }) }),
    )
    // Each call, as the cell makes it: the clock moves to its answer, by its own time or its hold.
    for (const _name of names) {
      // A cell that ends early (cut, or failed) takes no more calls: the loop stops with it, and the checks say why.
      const next = yield* Queue.take(reached).pipe(Effect.raceFirst(Fiber.await(evaluating).pipe(Effect.as(-1))))
      if (next < 0) break
      yield* TestClock.adjust(next)
    }
    const result = yield* Fiber.join(evaluating)
    yield* workers.stop(session)
    return { result, awaits }
  })

describe("the hold, over a whole cell", () => {
  for (const role of ["root", "subagent"] as const)
    it.effect(`a ${role}'s cell: each await gives it back by the hold, their sum stays within its wait, and it is never cut`, () =>
      Effect.gen(function* () {
        for (const times of SEQUENCES) {
          const { result, awaits } = yield* run(role, times)
          expect({ cut: Option.map(Option.fromUndefinedOr(result.cut), (cut) => cut.reason), display: result.display }, `the cell of ${times.join(", ")} (its awaits: ${awaits.join(", ")})`).toEqual({ cut: Option.none(), display: "done" })
          for (const held of awaits) expect(held, `one await of ${times.join(", ")}`).toBeLessThanOrEqual(BOUNDS[role].each)
          expect(awaits.reduce((sum, held) => sum + held, 0), `the awaits of ${times.join(", ")}`).toBeLessThanOrEqual(BOUNDS[role].cell)
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(ProcessWorkers.layer({ timeoutMs: 5_000, waitMs: WAIT_MS }), TestClock.layer()))),
    hangGuard("process-fixture"))
})
