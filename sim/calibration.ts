// The CPU budget's per-host calibration: a simulated file's `BASE_MS` of CPU (sim/seed.ts `BUDGET_MS`) is scaled
// by how much slower this host runs a fixed reference workload (sim/reference.ts) than the reference host did, so a
// budget means the same work on every host.
//
// - factor = this host's CPU time on the workload, the MINIMUM of `RUNS` runs, each in a fresh process as a file's
//   seeds run (noise only ever adds CPU time),
//   over `REFERENCE.cpuMs`, the reference host's, recorded below with its date and host class.
// - It is measured only on a quiet host (`measuredOn`): the 1-minute load under a quarter of the cores (`QUIET_SHARE`)
//   and the runs agreeing, the least within 5% of their median (`AGREEMENT`). Else it is 1 for that run and its line
//   says why ("host busy: factor 1"): a busy host's runs land on slower cores and read high, and a busy host is held
//   to the base budget, as before the factor.
// - On the reference class the factor is 1 by construction: a ratio under `SAME_CLASS` (1.02) is 1. It never goes
//   under 1: a faster host keeps the base budget, nothing is loosened there and nothing turns red.
// - Past `CAP` (2.5) no budget is granted: the host is too slow to judge CPU budgets, and that fails.
// - No file is exempt and no file has its own number: every file's limit is `BASE_MS` x the factor.
// - The load rule (sim/seed.ts `cpuVerdict`) applies first, at the base: past it on a loaded host a file is
//   reported, not judged, as without the factor; on a settled host it is judged against the scaled limit.
//
// `bun sim/calibrate.ts` measures this host and prints its line; `--record` prints the workload's CPU time to
// record here as the reference. The gate (scripts/gate.ts) measures once a run, before its checks and tests, and hands its tests the result in
// `SIM_CPU_CALIBRATION`; a test run without it measures once, in a child, the first time a file passes the base.

import { Data, Option } from "effect"

/** CPU time a simulated file's seeds may take together, ms, on the reference host. */
export const BASE_MS = 5_000
/** The reference host's CPU time on the workload (`bun sim/calibrate.ts --record`), the minimum of `RUNS` runs. */
export const REFERENCE = { cpuMs: 905.9, measured: "2026-12-18", host: "Apple M4 Pro laptop, macOS 27, bun 1.4.4" } as const
/** Runs of the workload a measurement takes the minimum of. */
export const RUNS = 5
/** A ratio under this is the reference class: factor 1. */
export const SAME_CLASS = 1.02
/** A factor past this is a host too slow to judge CPU budgets. */
export const CAP = 2.5
/** The share of the cores the 1-minute load stays under on a quiet host, the only one a factor is measured on. */
export const QUIET_SHARE = 0.25
/** How far under their median the least run may be on a quiet host. */
export const AGREEMENT = 0.05
/** The variable the gate hands its tests a calibration in: `<measured ms>/<reference ms>`. */
export const ENV = "SIM_CPU_CALIBRATION"

/** What a calibration came from: the factor, this host's least CPU time on the workload and the reference host's. */
interface Reading {
  readonly factor: number
  readonly measuredMs: number
  readonly referenceMs: number
}

/** A host's calibration: its factor and the numbers it came from, or a host too slow to judge. */
export type Calibration = Data.TaggedEnum<{ Scaled: Reading; TooSlow: Reading; Busy: Reading & { readonly reason: string } }>
export const Calibration = Data.taggedEnum<Calibration>()

/** The reference host's own: factor 1, nothing measured (a calibration that could not be read is this one). */
export const UNSCALED: Calibration = Calibration.Scaled({ factor: 1, measuredMs: 0, referenceMs: 0 })

/** The calibration of runs' CPU times (ms) against `referenceMs`: their minimum over it, 1 under `SAME_CLASS`. */
export const calibrate = (runsMs: ReadonlyArray<number>, referenceMs: number = REFERENCE.cpuMs): Calibration => {
  const measuredMs = Math.min(...runsMs)
  const ratio = measuredMs / referenceMs
  if (!Number.isFinite(ratio) || ratio < SAME_CLASS) return Calibration.Scaled({ factor: 1, measuredMs, referenceMs })
  if (ratio > CAP) return Calibration.TooSlow({ factor: ratio, measuredMs, referenceMs })
  return Calibration.Scaled({ factor: ratio, measuredMs, referenceMs })
}

/** The median of runs' CPU times. */
const median = (runsMs: ReadonlyArray<number>) => {
  const sorted = runsMs.toSorted((left, right) => left - right)
  return ((sorted[Math.floor((sorted.length - 1) / 2)] ?? 0) + (sorted[Math.ceil((sorted.length - 1) / 2)] ?? 0)) / 2
}

/** Runs' calibration as measured at the 1-minute `load` on `cores`: `calibrate`'s on a quiet host whose runs agree, else factor 1, saying why. */
export const measuredOn = (runsMs: ReadonlyArray<number>, load: number, cores: number, referenceMs: number = REFERENCE.cpuMs): Calibration => {
  const measuredMs = Math.min(...runsMs)
  const middle = median(runsMs)
  if (load >= cores * QUIET_SHARE)
    return Calibration.Busy({ factor: 1, measuredMs, referenceMs, reason: `load ${load.toFixed(1)} of ${cores} cores, not under a quarter of them` })
  if (middle - measuredMs > AGREEMENT * middle)
    return Calibration.Busy({
      factor: 1,
      measuredMs,
      referenceMs,
      reason: `the runs disagree: the least ${grouped(measuredMs)} ms is ${(((middle - measuredMs) / middle) * 100).toFixed(1)}% under their median ${grouped(middle)} ms`,
    })
  return calibrate(runsMs, referenceMs)
}

/** `budgetMs` on a host scaled by `factor`, whole ms. */
export const scaled = (budgetMs: number, factor: number) => Math.round(budgetMs * factor)

/** 5137 as "5,137". */
export const grouped = (ms: number) => String(Math.round(ms)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")

/** "5,210 ms (5,000 x 1.042 on this host)": a limit with what it came from. */
export const limitText = (budgetMs: number, calibration: Calibration) =>
  `${grouped(scaled(budgetMs, calibration.factor))} ms (${grouped(budgetMs)} x ${calibration.factor.toFixed(3)} on this host)`

/** The failure of a host past `CAP`. */
export const tooSlow = (calibration: Calibration) => `this host is too slow to judge CPU budgets (factor ${calibration.factor.toFixed(3)})`

/** The line a measurement prints: the factor and the numbers it came from. */
export const calibrationLine = (calibration: Calibration) =>
  `sim-cpu-calibration: factor ${calibration.factor.toFixed(3)}${Calibration.$match(calibration, { Scaled: () => "", TooSlow: (slow) => ` (${tooSlow(slow)})`, Busy: (busy) => ` (host busy: factor 1 (${busy.reason}))` })}: the reference workload took ${Math.round(calibration.measuredMs)} ms of CPU here (the least of ${RUNS} runs), ${Math.round(calibration.referenceMs)} ms on the reference host (${REFERENCE.host}, ${REFERENCE.measured}); a simulated file has ${limitText(BASE_MS, calibration)}`

/** The value `ENV` holds for a busy host's calibration: factor 1. */
const BUSY = "busy"

/** A calibration as `ENV` holds it: `<measured>/<reference>`, or `busy`. */
export const encode = (calibration: Calibration) =>
  Calibration.$match(calibration, {
    Busy: () => BUSY,
    Scaled: (each) => `${each.measuredMs.toFixed(1)}/${each.referenceMs.toFixed(1)}`,
    TooSlow: (each) => `${each.measuredMs.toFixed(1)}/${each.referenceMs.toFixed(1)}`,
  })

/** `ENV`'s value read back, none when it is not one. */
export const decode = (text: string): Option.Option<Calibration> => {
  if (text.trim() === BUSY) return Option.some(Calibration.Busy({ factor: 1, measuredMs: 0, referenceMs: REFERENCE.cpuMs, reason: "the gate's host was busy" }))
  return Option.map(Option.fromNullishOr(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(text.trim())), (match) => calibrate([Number(match[1])], Number(match[2])))
}
