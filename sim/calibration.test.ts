// The CPU budget's per-host calibration (sim/calibration.ts): the rule as properties over generated hosts, and the
// reference workload's own laws (seeded, wall-free, the same result on a replay, run through the seed runner).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { BASE_MS, CAP, calibrate, calibrationLine, decode, encode, limitText, REFERENCE, RUNS, SAME_CLASS, scaled, tooSlow } from "./calibration.ts"
import { REFERENCE_SEEDS, reference } from "./reference.ts"
import { below, generator } from "./runtime.ts"

/** `count` generated hosts: runs' CPU times (ms) around a reference time, from 0.5 to 2 times it. */
const hosts = (count: number) => {
  const random = generator("calibration")
  return Array.from({ length: count }, () => {
    const referenceMs = 100 + below(random, 2_000)
    const runs = Array.from({ length: 1 + below(random, 9) }, () => referenceMs * (0.5 + random.nextDoubleUnsafe() * 1.5))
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
      if (ratio < SAME_CLASS) expect(read).toEqual({ _tag: "Scaled", factor: 1, measuredMs: Math.min(...runs), referenceMs })
      else expect(read.factor).toBe(ratio)
      expect(scaled(BASE_MS, read.factor)).toBeGreaterThanOrEqual(BASE_MS)
    }
    expect(calibrate([1_019], 1_000).factor).toBe(1)
    expect(calibrate([1_020], 1_000).factor).toBe(1.02)
  })

  test("past 1.5 grants nothing: the host is too slow to judge CPU budgets", () => {
    for (const { referenceMs, runs } of hosts(2_000)) {
      const read = calibrate(runs, referenceMs)
      expect(read._tag).toBe(Math.min(...runs) / referenceMs > CAP ? "TooSlow" : "Scaled")
      if (read._tag === "Scaled") expect(read.factor).toBeLessThanOrEqual(CAP)
    }
    const slow = calibrate([1_600], 1_000)
    expect(slow._tag).toBe("TooSlow")
    expect(tooSlow(slow)).toBe("this host is too slow to judge CPU budgets (factor 1.600)")
    expect(calibrate([1_500], 1_000)._tag).toBe("Scaled")
  })

  test("is the same for every file: one factor, the base budget times it", () => {
    const read = calibrate([1_042], 1_000)
    expect(scaled(BASE_MS, read.factor)).toBe(5_210)
    expect(limitText(BASE_MS, read)).toBe("5,210 ms (5,000 x 1.042 on this host)")
  })

  test("is printed with the numbers it came from, and travels to the tests as SIM_CPU_CALIBRATION unchanged", () => {
    for (const { referenceMs, runs } of hosts(500)) {
      const read = calibrate(runs, referenceMs)
      const back = decode(encode(read))
      expect(back?._tag).toBe(read._tag)
      expect(back?.factor).toBeCloseTo(read.factor, 3)
    }
    expect(decode("")).toBeUndefined()
    expect(decode("fast")).toBeUndefined()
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
  test("is a seeded simulation with no wall time and no I/O in it", async () => {
    const text = await Bun.file(new URL("./reference.ts", import.meta.url)).text()
    // sim/static.test.ts scans it with the world's files for wall time.
    expect(text).not.toMatch(/\bBun\.sleep\b|\bsetTimeout\b|\bsetInterval\b|\bDate\.now\b|\bperformance\.now\b/)
    expect(text).not.toMatch(/node:fs|Bun\.file|Bun\.spawn|fetch\(|process\.cpuUsage|Math\.random/)
    expect(REFERENCE_SEEDS.length).toBeGreaterThan(0)
  })

  test("plays every round on each seed and settles the same on a replay", async () => {
    const outcome = (seed: number) => Effect.runPromise(Effect.exit(reference(seed)).pipe(Effect.map((exit) => exit._tag)))
    expect(await Promise.all(REFERENCE_SEEDS.slice(0, 2).map(outcome))).toEqual(["Success", "Success"])
    expect(await outcome(REFERENCE_SEEDS[0] ?? 1)).toBe("Success")
  })
})
