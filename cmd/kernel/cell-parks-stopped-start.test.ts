// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// A parked cell whose next worker is stopped too, as it starts or just after (mods/kernel/ParkedResumes.tla): it is not
// taken for a worker that cannot be started, and no park is dropped, so a worker the kernel starts runs the cell on.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, Schedule } from "effect"
import { cellOf, kernelOf, REST, within } from "./cell-parks.fixture.ts"

/** Once it is stopped twice, with no call of the session: a third worker starts, and the cell ends in it, once, no call or line run twice. */
const runsOnIn = ({ starts, release, log, settles }: Effect.Success<ReturnType<typeof kernelOf>>, cell: string) =>
  Effect.gen(function* () {
    expect(yield* within(() => starts() === 3 || settles.length > 0)).toBe(true)
    yield* release("a")
    yield* release("b")
    expect(yield* within(() => settles.length > 0)).toBe(true)
    expect(yield* within(() => settles.length > 1, 300)).toBe(false)
    expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, "succeeded"]])
    expect(log).toEqual(["slow a", "mark two", "slow b", "mark three"])
    expect(starts()).toBe(3)
  })

describe("a parked cell whose next worker is stopped too", () => {
  for (const at of ["asked", "answered"] as const)
    it.scopedLive(`as its restore is ${at}: the kernel starts another, which runs it on`, () =>
      Effect.gen(function* () {
        const kernel = yield* kernelOf()
        const cell = cellOf(yield* kernel.read(REST))
        kernel.stopRestore(at)
        yield* kernel.stop
        yield* runsOnIn(kernel, cell)
      }), 30_000)

  // The second stop lands before, in or after the restore, as the machine's load has it.
  for (const waitMs of [200, 2_000])
    it.scopedLive(`0.3 s after the first stop, its cells waiting ${waitMs} ms: the kernel starts another, which runs it on`, () =>
      Effect.gen(function* () {
        const kernel = yield* kernelOf({ waitMs })
        const cell = cellOf(yield* kernel.read(REST))
        yield* kernel.stop
        expect(yield* within(() => kernel.starts() === 2)).toBe(true)
        expect(yield* Effect.repeat(kernel.alive, { schedule: Schedule.spaced(25), until: (up) => up, times: 200 })).toBe(true)
        expect(yield* within(() => kernel.settles.length > 0, 300)).toBe(false)
        yield* kernel.stop
        yield* runsOnIn(kernel, cell)
      }), 30_000)
})
