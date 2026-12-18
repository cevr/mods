// `bun sim/calibrate.ts`: this host's CPU-budget calibration (sim/calibration.ts). It runs the reference workload
// (sim/reference.ts) `RUNS` times through the seed runner, takes the least CPU time, and prints the calibration's
// line, then `SIM_CPU_CALIBRATION=<measured>/<reference>`. `--record` prints only the least CPU time, ms, the
// number `REFERENCE.cpuMs` holds when measured on the reference host. Exit 1 on a host too slow to judge.
import { Effect } from "effect"
import { calibrate, calibrationLine, encode, ENV, RUNS } from "./calibration.ts"
import { REFERENCE_SEEDS, reference } from "./reference.ts"
import { once } from "./seed.ts"

/** One run of the workload, its process CPU time, ms. */
const run = Effect.gen(function* () {
  const spent = { cpu: 0, wall: 0 }
  yield* Effect.forEach(REFERENCE_SEEDS, (seed) => once("sim/reference.ts", spent, "reference", seed, () => reference(seed), Number.POSITIVE_INFINITY))
  return spent.cpu
})

const runs = await Effect.runPromise(Effect.forEach(Array.from({ length: RUNS }, (_, index) => index), () => run))
if (process.argv.includes("--record")) {
  console.log(Math.min(...runs).toFixed(1))
} else {
  const calibration = calibrate(runs)
  console.log(calibrationLine(calibration))
  console.log(`${ENV}=${encode(calibration)}`)
  if (process.argv.includes("--runs")) console.log(`runs: ${runs.map((ms) => ms.toFixed(1)).join(" ")}`)
  process.exitCode = calibration._tag === "TooSlow" ? 1 : 0
}
