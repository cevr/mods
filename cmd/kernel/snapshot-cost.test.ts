// What a cell's end and a restart cost the server's host, against the bytes of bindings the session holds: the workers
// keep them in their own files (mods/kernel/worker/kept.ts), so no binding crosses to the host, a cell that changes
// nothing writes nothing, and a restart restores them in the worker. The law of the unit "kernel snapshot writes are
// bounded". It judges what the host itself does, which a busy machine does not change: the bytes of the frames between
// the host and the worker (the cell-ended line's `crossed`) and the CPU time of this process, which is the host's
// (the worker is a process of its own). The loop's widest gap is a wall-clock time that other processes stretch, so it
// is reported, never judged.
import { BunServices } from "@effect/platform-bun"
import { describe, expect } from "bun:test"
import { Clock, Effect, Fiber, Logger, Ref } from "effect"
import { it } from "effect-bun-test"
import { start } from "./host.fixture.ts"

const KiB = 1024
const MiB = 1024 * KiB

/** The bindings of each side: as many of them, so the names and counts that cross are the same, of different sizes. */
const COUNT = 100
const SMALL = 10 * KiB
const LARGE = MiB

/** A cell that binds COUNT strings of `size` bytes each, every one its own. */
const binding = (size: number) => `${Array.from({ length: COUNT }, (_, i) => `var b${i} = "${i}".padEnd(${size}, "x")`).join("\n")}\n0`

/** How many bytes the frames of a cell may differ by between 1 MiB and 100 MiB of bindings: a few numbers' digits. */
const CROSSED_WITHIN = 256
/**
 * How much more of the host's CPU a cell may take at 100 MiB than at 1 MiB, in ms. Before the files the host parsed,
 * encoded and stored the whole snapshot at each cell's end, and encoded the whole restore at a restart: tens of ms of
 * its CPU at 100 MiB.
 */
const CPU_WITHIN_MS = 15
/** The runs of the same work a cost is judged by. */
const RUNS = [1, 2, 3, 4, 5]

/** The ms since the clock's origin, to the microsecond. */
const now = Clock.currentTimeNanos.pipe(Effect.map((nanos) => Number(nanos) / 1e6))

/** The CPU time this process spent, user and system, in ms. */
const cpu = Effect.sync(() => {
  const used = process.cpuUsage()
  return (used.user + used.system) / 1000
})

/** The cell-ended lines the plugin logs, kept as they come, beside the loggers already there. */
const endLines = Effect.gen(function* () {
  const lines: Array<string> = []
  const capture = Logger.make(({ message }) => {
    const text = String(message)
    if (text.startsWith("kernel: cell ended")) lines.push(text)
  })
  const loggers = new Set([...(yield* Logger.CurrentLoggers), capture])
  /** The `crossed` of the last cell-ended line. */
  const crossed = Effect.sync(() => Number(/ crossed=(\d+)/.exec(lines.at(-1) ?? "")?.[1] ?? -1))
  return { loggers, crossed }
})

/** `work`'s value, the CPU time this process spent on it, and the `crossed` of the cell it ended. */
const costOf = <A, E, R>(work: Effect.Effect<A, E, R>, crossed: Effect.Effect<number>) =>
  Effect.gen(function* () {
    const began = yield* cpu
    const value = yield* work
    return { value, cpuMs: (yield* cpu) - began, crossed: yield* crossed }
  })

/**
 * `work`'s value, and the longest the loop went without a turn while it ran, in ms: a fiber that yields to the
 * scheduler without end, and the widest gap between two of its turns. Reported only: a busy machine widens it.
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

/** The least of `values`: other work (a busy machine, this process's collector) only adds CPU to a run, a cost of the bindings is in each. */
const least = (values: ReadonlyArray<number>) => values.reduce((low, value) => Math.min(low, value), Number.POSITIVE_INFINITY)

/** The middle of `values`. */
const median = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

/** A small cell's end after binding COUNT strings of `size`: the median `crossed` and the least CPU of its runs, and one loop gap. */
const smallCellEnd = (size: number, crossed: Effect.Effect<number>) =>
  Effect.gen(function* () {
    const { call } = yield* start()
    expect(yield* call(binding(size))).toContain("0")
    const runs = yield* Effect.forEach(RUNS, () => costOf(call("1 + 1"), crossed))
    const gap = yield* blocked(call("1 + 1"))
    return { crossed: median(runs.map((run) => run.crossed)), cpuMs: least(runs.map((run) => run.cpuMs)), gapMs: gap.ms }
  })

/** A restarted plugin's first cell, which restores COUNT strings of `size`: its answers, the median `crossed` and the least CPU of its runs, and one loop gap. */
const restartedCell = (size: number, crossed: Effect.Effect<number>) =>
  Effect.gen(function* () {
    const before = yield* start()
    yield* before.call(binding(size))
    // A plugin started again on the same storage, as after a server restart: its first cell starts a worker that restores.
    const restarted = Effect.flatMap(start({}, {}, new Map(), before.entries), (after) => after.call(`b${COUNT - 1}.length`))
    const runs = yield* Effect.forEach(RUNS, () => costOf(restarted, crossed))
    const gap = yield* blocked(restarted)
    return { values: runs.map((run) => run.value), crossed: median(runs.map((run) => run.crossed)), cpuMs: least(runs.map((run) => run.cpuMs)), gapMs: gap.ms }
  })

/** One line of what was measured: the judged bytes and CPU, and the loop's gap as reported. */
const report = (what: string, small: { crossed: number; cpuMs: number; gapMs: number }, large: { crossed: number; cpuMs: number; gapMs: number }) =>
  Effect.logInfo(
    `${what}: 1 MiB crossed=${small.crossed} cpuMs=${small.cpuMs.toFixed(1)} loopGapMs=${small.gapMs.toFixed(1)}; 100 MiB crossed=${large.crossed} cpuMs=${large.cpuMs.toFixed(1)} loopGapMs=${large.gapMs.toFixed(1)}`,
  )

describe("a kernel cell's end", () => {
  it.scopedLive.layer(BunServices.layer)(
    "crosses the same bytes to the host and costs it the same CPU at 1 MiB and at 100 MiB of unchanged bindings",
    () =>
      Effect.gen(function* () {
        const log = yield* endLines
        const small = yield* smallCellEnd(SMALL, log.crossed).pipe(Effect.provideService(Logger.CurrentLoggers, log.loggers))
        const large = yield* smallCellEnd(LARGE, log.crossed).pipe(Effect.provideService(Logger.CurrentLoggers, log.loggers))
        yield* report("a small cell's end", small, large)
        expect(small.crossed).toBeGreaterThan(0)
        expect(Math.abs(large.crossed - small.crossed)).toBeLessThanOrEqual(CROSSED_WITHIN)
        expect(large.cpuMs).toBeLessThan(small.cpuMs + CPU_WITHIN_MS)
      }),
    120_000,
  )

  it.scopedLive.layer(BunServices.layer)(
    "after a restart, restores 100 MiB of bindings at their latest values, crossing the same bytes and costing the host the same CPU as 1 MiB",
    () =>
      Effect.gen(function* () {
        const log = yield* endLines
        const small = yield* restartedCell(SMALL, log.crossed).pipe(Effect.provideService(Logger.CurrentLoggers, log.loggers))
        const large = yield* restartedCell(LARGE, log.crossed).pipe(Effect.provideService(Logger.CurrentLoggers, log.loggers))
        yield* report("a restart's first cell", small, large)
        for (const value of small.values) expect(value).toEndWith(String(SMALL))
        for (const value of large.values) expect(value).toEndWith(String(LARGE))
        for (const value of large.values) expect(value).not.toContain("lost")
        expect(small.crossed).toBeGreaterThan(0)
        expect(Math.abs(large.crossed - small.crossed)).toBeLessThanOrEqual(CROSSED_WITHIN)
        expect(large.cpuMs).toBeLessThan(small.cpuMs + CPU_WITHIN_MS)
      }),
    120_000,
  )

  it.scopedLive.layer(BunServices.layer)("names how much the kernel holds when it is over 20 MB, and the largest bindings, so the session can drop them", () =>
    Effect.gen(function* () {
      const { call } = yield* start()
      expect(yield* call(`var b0 = "0".padEnd(${MiB}, "x")`)).not.toContain("this kernel holds")
      yield* call(`var huge = "h".padEnd(${15 * MiB}, "x"); var large = "l".padEnd(${10 * MiB}, "x")`)
      expect(yield* call("1 + 1")).toMatch(/\[this kernel holds 3\d MB of bindings; the largest: huge, large, b0\]/)
      yield* call("huge = undefined; large = undefined")
      expect(yield* call("1 + 1")).not.toContain("this kernel holds")
    }),
  )
})
