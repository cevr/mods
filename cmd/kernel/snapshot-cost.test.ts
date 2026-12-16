// What a cell's end costs the server loop, against the bindings the session holds: the workers keep them in their
// own files (mods/kernel/worker/kept.ts), so no read or write of them runs on the host's loop, a cell that changes
// nothing writes nothing, and a restart restores them in the worker. The law of the unit "kernel snapshot writes
// are bounded"; it bounds the loop's widest gap, measured in this process, which is the host's.
import { BunServices } from "@effect/platform-bun"
import { describe, expect } from "bun:test"
import { Clock, Effect, Fiber, Ref } from "effect"
import { it } from "effect-bun-test"
import { start } from "./host.fixture.ts"

const MiB = 1024 * 1024

/** A cell that binds `count` strings of one MiB each, every one its own. */
const binding = (count: number) => `${Array.from({ length: count }, (_, i) => `var b${i} = "${i}".padEnd(${MiB}, "x")`).join("\n")}\n0`

/** The ms since the clock's origin, to the microsecond. */
const now = Clock.currentTimeNanos.pipe(Effect.map((nanos) => Number(nanos) / 1e6))

/**
 * `work`'s value, and the longest the loop went without a turn while it ran, in ms: a fiber that yields to the
 * scheduler without end, and the widest gap between two of its turns.
 */
const blocked = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const last = yield* Ref.make(yield* now)
    const widest = yield* Ref.make(0)
    const tick = Effect.gen(function* () {
      const at = yield* now
      const before = yield* Ref.getAndSet(last, at)
      yield* Ref.update(widest, (most) => Math.max(most, at - before))
    })
    const probe = yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.yieldNow, tick)))
    const value = yield* work
    yield* tick
    yield* Fiber.interrupt(probe)
    return { value, ms: yield* Ref.get(widest) }
  })

/** The widest loop gap of one small cell's end, after binding `count` MiB, as the median of five cells. */
const smallCellEnd = (count: number) =>
  Effect.gen(function* () {
    const { call } = yield* start()
    expect(yield* call(binding(count))).toContain("0")
    const runs = yield* Effect.forEach([1, 2, 3, 4, 5], () => Effect.map(blocked(call("1 + 1")), (run) => run.ms))
    // The median: a pause of this process's own (its collector) lands in one cell, a cost of the bindings in each.
    return runs.toSorted((left, right) => left - right)[2] ?? 0
  })

/** The widest loop gap of a restarted plugin's first cell, which restores `count` MiB of bindings, and that cell's answer. */
const restartedCell = (count: number) =>
  Effect.gen(function* () {
    const before = yield* start()
    yield* before.call(binding(count))
    // A plugin started again on the same storage, as after a server restart: its first cell starts a worker that restores.
    const after = yield* start({}, {}, new Map(), before.entries)
    return yield* blocked(after.call(`b${count - 1}.length`))
  })

/** How much longer the loop may stand still at 100 MiB than at 1 MiB, and at most at 100 MiB, in ms. */
const SAME_WITHIN_MS = 25
const AT_MOST_MS = 50

describe("a kernel cell's end", () => {
  it.scopedLive.layer(BunServices.layer)(
    "costs the loop the same at 1 MiB and at 100 MiB of unchanged bindings",
    () =>
      Effect.gen(function* () {
        const small = yield* smallCellEnd(1)
        const large = yield* smallCellEnd(100)
        yield* Effect.logInfo(`loop blocked at a small cell's end: 1 MiB ${small.toFixed(1)} ms, 100 MiB ${large.toFixed(1)} ms`)
        expect(large).toBeLessThan(small + SAME_WITHIN_MS)
        expect(large).toBeLessThan(AT_MOST_MS)
      }),
    120_000,
  )

  it.scopedLive.layer(BunServices.layer)(
    "after a restart, restores 100 MiB of bindings at their latest values, holding the loop no longer than for 1 MiB",
    () =>
      Effect.gen(function* () {
        // The first cell after a restart spawns its worker too, whatever it restores: the loop's gap is compared with
        // the same restart of 1 MiB.
        const small = yield* restartedCell(1)
        const large = yield* restartedCell(100)
        yield* Effect.logInfo(`loop blocked at a restart's first cell: restoring 1 MiB ${small.ms.toFixed(1)} ms, 100 MiB ${large.ms.toFixed(1)} ms`)
        expect(small.value).toContain(String(MiB))
        expect(large.value).toContain(String(MiB))
        expect(large.value).not.toContain("lost")
        expect(large.ms).toBeLessThan(small.ms + SAME_WITHIN_MS)
      }),
    120_000,
  )

  it.scopedLive.layer(BunServices.layer)("names how much the kernel holds when it is over 20 MB, and the largest bindings, so the session can drop them", () =>
    Effect.gen(function* () {
      const { call } = yield* start()
      expect(yield* call(binding(1))).not.toContain("this kernel holds")
      yield* call(`var huge = "h".padEnd(${15 * MiB}, "x"); var large = "l".padEnd(${10 * MiB}, "x")`)
      expect(yield* call("1 + 1")).toMatch(/\[this kernel holds 3\d MB of bindings; the largest: huge, large, b0\]/)
      yield* call("huge = undefined; large = undefined")
      expect(yield* call("1 + 1")).not.toContain("this kernel holds")
    }),
  )
})
