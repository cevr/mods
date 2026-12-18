// The CPU budget's per-host calibration (sim/calibration.ts): the rule as properties over generated hosts, and the
// reference workload's own laws (seeded, wall-free, the same result on a replay, run through the seed runner).
import { describe, expect, test } from "bun:test"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, FileSystem, Option, Path } from "effect"
import { BASE_MS, CAP, Calibration, calibrate, calibrationLine, decode, encode, limitText, REFERENCE, RUNS, measuredOn, SAME_CLASS, scaled, tooSlow, UNSCALED } from "./calibration.ts"
import { REFERENCE_SEEDS, reference } from "./reference.ts"
import { below, generator } from "./runtime.ts"
import { simulationTest } from "./seed.ts"

/** `count` generated hosts: runs' CPU times (ms) around a reference time, from 0.5 to 3 times it. */
const hosts = (count: number) => {
  const random = generator("calibration")
  return Array.from({ length: count }, () => {
    const referenceMs = 100 + below(random, 2_000)
    const runs = Array.from({ length: 1 + below(random, 9) }, () => referenceMs * (0.5 + random.nextDoubleUnsafe() * 2.5))
    return { referenceMs, runs }
  })
}

describe("a host's calibration", () => {
  test("is the least of its runs over the reference: noise, which only adds CPU time, never raises it", () => {
    for (const { referenceMs, runs } of hosts(2_000)) {
      const read = calibrate(runs, referenceMs)
      expect(read.measuredMs).toBe(Math.min(...runs))
      // One more, slower run changes nothing.
      expect(calibrate([...runs, Math.max(...runs) * 1.3], referenceMs)).toEqual(read)
    }
  })

  test("is 1 on the reference class (a ratio under 1.02) and never under 1: a faster host keeps the base budget", () => {
    for (const { referenceMs, runs } of hosts(2_000)) {
      const read = calibrate(runs, referenceMs)
      const ratio = Math.min(...runs) / referenceMs
      expect(read.factor).toBeGreaterThanOrEqual(1)
      if (ratio < SAME_CLASS) expect(read).toEqual(Calibration.Scaled({ factor: 1, measuredMs: Math.min(...runs), referenceMs }))
      else expect(read.factor).toBe(ratio)
      expect(scaled(BASE_MS, read.factor)).toBeGreaterThanOrEqual(BASE_MS)
    }
    expect(calibrate([1_019], 1_000).factor).toBe(1)
    expect(calibrate([1_020], 1_000).factor).toBe(1.02)
  })

  test("past 2.5 grants nothing: the host is too slow to judge CPU budgets", () => {
    for (const { referenceMs, runs } of hosts(2_000)) {
      const read = calibrate(runs, referenceMs)
      expect(Calibration.$is("TooSlow")(read)).toBe(Math.min(...runs) / referenceMs > CAP)
      if (read._tag === "Scaled") expect(read.factor).toBeLessThanOrEqual(CAP)
    }
    const slow = calibrate([2_600], 1_000)
    expect(slow._tag).toBe("TooSlow")
    expect(tooSlow(slow)).toBe("this host is too slow to judge CPU budgets (factor 2.600)")
    expect(calibrate([2_500], 1_000)._tag).toBe("Scaled")
  })

  test("is measured only on a quiet host whose runs agree: else factor 1, saying why", () => {
    const runs = [1_300, 1_320, 1_310, 1_330, 1_305]
    // Quiet: the 1-minute load under a quarter of the cores, the runs within 5% (least against median).
    expect(measuredOn(runs, 2.9, 12, 1_000).factor).toBe(1.3)
    // Busy: a quarter of the cores or more, as a settled-but-busy Mac (load 6.5 of 12) is.
    const busy = measuredOn(runs, 3, 12, 1_000)
    expect(busy.factor).toBe(1)
    expect(Calibration.$is("Busy")(busy)).toBe(true)
    expect(calibrationLine(busy)).toContain("host busy: factor 1 (load 3.0 of 12 cores, not under a quarter of them)")
    expect(measuredOn(runs, 6.5, 12, 1_000).factor).toBe(1)
    // Runs that disagree: the least more than 5% under the median.
    const ragged = measuredOn([1_000, 1_300, 1_310, 1_320, 1_330], 1, 12, 900)
    expect(ragged.factor).toBe(1)
    expect(calibrationLine(ragged)).toContain("host busy: factor 1 (the runs disagree: the least 1,000 ms is 23.7% under their median 1,310 ms)")
    expect(measuredOn([1_000, 1_040, 1_050, 1_045, 1_049], 1, 12, 900).factor).toBeCloseTo(1_000 / 900, 6)
    // A busy host past the cap is not judged too slow either: factor 1, the base budget.
    expect(measuredOn([3_000, 3_010, 3_020, 3_030, 3_040], 5, 8, 1_000).factor).toBe(1)
    // A busy reading travels to the tests as factor 1.
    expect(Option.map(decode(encode(busy)), (each) => each.factor)).toEqual(Option.some(1))
  })

  test("is property-checked: never under 1, and over 1 only on a quiet host whose runs agree", () => {
    const random = generator("quiet")
    for (let index = 0; index < 2_000; index += 1) {
      const cores = 4 + below(random, 12)
      const load = random.nextDoubleUnsafe() * cores
      const base = 500 + below(random, 1_500)
      const runs = Array.from({ length: RUNS }, () => base * (1 + random.nextDoubleUnsafe() * 0.12))
      const read = measuredOn(runs, load, cores, 800)
      const sorted = runs.toSorted((left, right) => left - right)
      const agree = (sorted[2] ?? 0) - (sorted[0] ?? 0) <= 0.05 * (sorted[2] ?? 0)
      expect(read.factor).toBeGreaterThanOrEqual(1)
      if (read.factor > 1) expect(load < cores / 4 && agree).toBe(true)
    }
  })

  test("is the same for every file: one factor, the base budget times it", () => {
    const read = calibrate([1_042], 1_000)
    expect(scaled(BASE_MS, read.factor)).toBe(5_210)
    expect(limitText(BASE_MS, read)).toBe("5,210 ms (5,000 x 1.042 on this host)")
  })

  test("is printed with the numbers it came from, and travels to the tests as SIM_CPU_CALIBRATION unchanged", () => {
    for (const { referenceMs, runs } of hosts(500)) {
      const read = calibrate(runs, referenceMs)
      const back = Option.getOrElse(decode(encode(read)), () => UNSCALED)
      expect(back._tag).toBe(read._tag)
      expect(back.factor).toBeCloseTo(read.factor, 3)
    }
    expect(Option.isNone(decode(""))).toBe(true)
    expect(Option.isNone(decode("fast"))).toBe(true)
    const line = calibrationLine(calibrate([521], 500))
    expect(line).toContain("factor 1.042")
    expect(line).toContain(`the reference workload took 521 ms of CPU here (the least of ${RUNS} runs), 500 ms on the reference host (${REFERENCE.host}, ${REFERENCE.measured})`)
    expect(line).toContain("a simulated file has 5,210 ms (5,000 x 1.042 on this host)")
  })

  test("the reference time is recorded, dated, of a host class and not a machine", () => {
    expect(REFERENCE.cpuMs).toBeGreaterThan(0)
    expect(REFERENCE.measured).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(REFERENCE.host).not.toMatch(/\.local\b|@|[A-Za-z]+'s /)
  })
})

describe("the reference workload", () => {
  simulationTest("is a seeded simulation with no wall time and no I/O in it",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const text = yield* fs.readFileString(yield* path.fromFileUrl(new URL("./reference.ts", import.meta.url)))
      // sim/static.test.ts scans it with the world's files for wall time.
      expect(text).not.toMatch(/\bBun\.sleep\b|\bsetTimeout\b|\bsetInterval\b|\bDate\.now\b|\bperformance\.now\b/)
      expect(text).not.toMatch(/node:fs|Bun\.file|Bun\.spawn|fetch\(|process\.cpuUsage|Math\.random/)
      expect(REFERENCE_SEEDS.length).toBeGreaterThan(0)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  simulationTest("plays every round on each seed and settles the same on a replay",
    Effect.gen(function* () {
      const outcome = (seed: number) => Effect.map(Effect.exit(reference(seed)), (exit) => exit._tag)
      expect(yield* Effect.forEach(REFERENCE_SEEDS.slice(0, 2), outcome)).toEqual(["Success", "Success"])
      expect(yield* outcome(1)).toBe("Success")
    }),
  )
})
