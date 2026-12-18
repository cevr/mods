// `bun sim/calibrate.ts`: this host's CPU-budget calibration (sim/calibration.ts). It runs the reference workload
// (sim/reference.ts) `RUNS` times, each in a fresh process through the seed runner, as a simulated file runs its
// seeds in a fresh `bun test` process (cold code, a heap that grows over the seeds), takes the least CPU time, and
// prints the calibration's line, then `SIM_CPU_CALIBRATION=<measured>/<reference>`. `--record` prints only the
// least CPU time, ms, the number `REFERENCE.cpuMs` holds when measured on the reference host; `--runs` adds each
// run's. Exit 1 on a host too slow to judge.
import { Effect } from "effect"
import { calibrate, calibrationLine, encode, ENV, RUNS } from "./calibration.ts"
import { REFERENCE_SEEDS, reference } from "./reference.ts"
import { once } from "./seed.ts"

/** One run of the workload in this process: its CPU time, ms. Each seed's world is kept to the end, as a file's heap grows. */
const run = Effect.gen(function* () {
  const spent = { cpu: 0, wall: 0 }
  const kept: Array<unknown> = []
  yield* Effect.forEach(REFERENCE_SEEDS, (seed) =>
    once("sim/reference.ts", spent, "reference", seed, () => Effect.map(reference(seed), (world) => void kept.push(world)), Number.POSITIVE_INFINITY),
  )
  return spent.cpu
})

/** One run in a fresh process: its CPU time, ms. */
const fresh = () => {
  const child = Bun.spawnSync([process.execPath, import.meta.path, "--once"], { stdout: "pipe", stderr: "inherit" })
  const ms = Number(child.stdout.toString().trim())
  if (child.exitCode !== 0 || !Number.isFinite(ms)) throw new Error(`sim/calibrate.ts: a run of the reference workload failed (exit ${child.exitCode})`)
  return ms
}

if (process.argv.includes("--once")) {
  console.log((await Effect.runPromise(run)).toFixed(1))
} else {
  const runs = Array.from({ length: RUNS }, fresh)
  if (process.argv.includes("--record")) {
    console.log(Math.min(...runs).toFixed(1))
  } else {
    const calibration = calibrate(runs)
    console.log(calibrationLine(calibration))
    console.log(`${ENV}=${encode(calibration)}`)
    if (process.argv.includes("--runs")) console.log(`runs: ${runs.map((ms) => ms.toFixed(1)).join(" ")}`)
    process.exitCode = calibration._tag === "TooSlow" ? 1 : 0
  }
}
