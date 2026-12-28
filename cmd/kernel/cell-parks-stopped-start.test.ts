// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// A parked cell whose next worker is stopped too, as it starts or just after (mods/kernel/ParkedResumes.tla): it is not
// taken for a worker that cannot be started, and no park is dropped, so a worker the kernel starts runs the cell on.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Effect } from "effect"
import { cellOf, kernelOf, REST } from "./cell-parks.fixture.ts"
import { stayedAway, until, untilEffect } from "./held-clock.fixture.ts"

/** Once it is stopped twice, with no call of the session: a third worker starts, and the cell ends in it, once, no call or line run twice. */
const runsOnIn = ({ starts, release, log, settles }: Effect.Success<ReturnType<typeof kernelOf>>, cell: string) =>
  Effect.gen(function* () {
    yield* until(() => starts() === 3 || settles.length > 0)
    yield* release("a")
    yield* release("b")
    yield* until(() => settles.length > 0)
    expect(yield* stayedAway(() => settles.length > 1)).toBe(true)
    expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "succeeded"]])
    expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
    expect(starts()).toBe(3)
  })

describe("a parked cell whose next worker is stopped too", () => {
  for (const at of ["asked", "answered"] as const)
    it.scopedLive(`as its restore is ${at}: the kernel starts another, which runs it on`, () =>
      Effect.gen(function* () {
        const kernel = yield* kernelOf()
        const cell = cellOf(yield* kernel.runsOn(REST))
        kernel.stopRestore(at)
        yield* kernel.stop
        yield* runsOnIn(kernel, cell)
      }), 30_000)

  it.scopedLive("0.3 s after the first stop: the kernel starts another, which runs it on", () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const cell = cellOf(yield* kernel.runsOn(REST))
      yield* kernel.stop
      yield* until(() => kernel.starts() === 2)
      yield* untilEffect(kernel.alive)
      // Before, in or after the next worker's restore, as the machine's load has it.
      expect(yield* stayedAway(() => kernel.settles.length > 0)).toBe(true)
      yield* kernel.stop
      yield* runsOnIn(kernel, cell)
    }), 30_000)

  // The cell's wait bounds a worker's restore too: one past it is a start that failed by itself. That alone may lose the
  // cell, whose letter then waits for the call it stands in; a stop never does.
  it.scopedLive("a restore past its bound loses the cell once, its letter after the call it stands in", () =>
    Effect.gen(function* () {
      const { runsOn, restoreLate, stop, starts, release, log, settles } = yield* kernelOf()
      const cell = cellOf(yield* runsOn(REST))
      restoreLate()
      yield* stop
      yield* until(() => starts() === 2)
      expect(yield* stayedAway(() => settles.length > 0)).toBe(true)
      yield* release("a")
      yield* release("b")
      yield* until(() => settles.length > 0)
      expect(yield* stayedAway(() => settles.length > 1)).toBe(true)
      expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "lost"]])
      expect(log).toEqual(["slow a"])
      expect(starts()).toBe(2)
    }), 30_000)
})
