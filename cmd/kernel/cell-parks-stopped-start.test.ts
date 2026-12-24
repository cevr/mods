// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// A parked cell whose next worker is stopped too, as it starts or just after (mods/kernel/ParkedResumes.tla): it is not
// taken for a worker that cannot be started, and no park is dropped, so a worker the kernel starts runs the cell on.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, Logger, Option, Schedule } from "effect"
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

  /** Stopped again 0.3 s after the next worker is there: before, in or after its restore, as the machine's load has it. */
  const stoppedTwice = (waitMs: number) =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf({ waitMs })
      const cell = cellOf(yield* kernel.read(REST))
      yield* kernel.stop
      expect(yield* within(() => kernel.starts() === 2)).toBe(true)
      expect(yield* Effect.repeat(kernel.alive, { schedule: Schedule.spaced(25), until: (up) => up, times: 200 })).toBe(true)
      expect(yield* within(() => kernel.settles.length > 0, 300)).toBe(false)
      yield* kernel.stop
      return { kernel, cell }
    })

  it.scopedLive("0.3 s after the first stop: the kernel starts another, which runs it on", () =>
    Effect.gen(function* () {
      const { kernel, cell } = yield* stoppedTwice(2_000)
      yield* runsOnIn(kernel, cell)
    }), 30_000)

  // The cell's wait bounds a worker's restore too: at 200 ms a loaded machine's can run past it, a start that failed by
  // itself. That alone may lose the cell, whose letter then waits for the call it stands in; the stop never does.
  it.scopedLive("0.3 s after the first stop, a restore held to 200 ms: it runs on, or is lost once by a restore past its bound alone", () =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      const capture = Logger.make(({ message }) => void lines.push([message].flat().map(String).join(" ")))
      const loggers = new Set([...(yield* Logger.CurrentLoggers), capture])
      const restoreSpent = () => lines.some((line) => line.startsWith("kernel: worker retired") && line.includes("why=restore"))
      yield* Effect.gen(function* () {
        const { kernel, cell } = yield* stoppedTwice(200)
        const { starts, release, log, settles } = kernel
        expect(yield* within(() => starts() === 3 || restoreSpent())).toBe(true)
        yield* release("a")
        yield* release("b")
        expect(yield* within(() => settles.length > 0)).toBe(true)
        expect(yield* within(() => settles.length > 1, 300)).toBe(false)
        const { outcome, ran } = Option.getOrElse(Option.liftPredicate({ outcome: "lost", ran: ["slow a"] }, restoreSpent), () => ({ outcome: "succeeded", ran: ["slow a", "mark two", "slow b", "mark three"] }))
        expect(settles.map((each) => [each.id, each.outcome])).toEqual([[cell, outcome]])
        expect(log).toEqual(ran)
      }).pipe(Effect.provideService(Logger.CurrentLoggers, loggers))
    }), 30_000)
})
