// `bun sim/calibrate.ts`: this host's CPU-budget calibration (sim/calibration.ts). It runs the reference workload
// (sim/reference.ts) `RUNS` times, each in a fresh process through the seed runner, as a simulated file runs its
// seeds in a fresh `bun test` process (cold code, a heap that grows over the seeds), takes the least CPU time, and
// prints the calibration's line, then `SIM_CPU_CALIBRATION=<measured>/<reference>`. `--record` prints only the
// least CPU time, ms, the number `REFERENCE.cpuMs` holds when measured on the reference host; `--runs` adds each
// run's; `--once` is one run, in this process. It fails on a host too slow to judge. Measured on a loaded host (the
// load the CPU budget judges under, sim/seed.ts `cpuVerdict`), it scales nothing: factor 1.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Console, Effect, Match, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Calibration, calibrate, calibrationLine, encode, ENV, RUNS, tooSlow } from "./calibration.ts"
import { REFERENCE_SEEDS, reference } from "./reference.ts"
import { hostLoad, once, SETTLED_SHARE } from "./seed.ts"

/**
 * A measurement as it may be used: on a loaded host (its 1-minute load at three quarters of the cores or past, before
 * or after the runs: `cpuVerdict`'s line) the runs land on slower cores and read high, so it scales nothing.
 */
export const settled = (calibration: Calibration, load: number, cores: number): Calibration => {
  if (load < cores * SETTLED_SHARE) return calibration
  return Calibration.Scaled({ factor: 1, measuredMs: calibration.measuredMs, referenceMs: calibration.referenceMs })
}

/** One run of the workload in this process: its CPU time, ms. Each seed's world is kept to the end, as a file's heap grows. */
const run = Effect.gen(function* () {
  const spent = { cpu: 0, wall: 0 }
  const kept: Array<unknown> = []
  yield* Effect.forEach(REFERENCE_SEEDS, (seed) =>
    once("sim/reference.ts", spent, "reference", seed, () => Effect.map(reference(seed), (world) => void kept.push(world)), Number.POSITIVE_INFINITY),
  )
  return spent.cpu
})

/** One run in a fresh process (`--once`): its CPU time, ms. */
const fresh = Effect.gen(function* () {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const script = yield* path.fromFileUrl(new URL("./calibrate.ts", import.meta.url))
  const out = yield* spawner.string(ChildProcess.make("bun", [script, "--once"], { stdin: "ignore", forceKillAfter: "5 seconds" }))
  return yield* Schema.decodeUnknownEffect(Schema.NumberFromString)(out.trim())
})

/** `RUNS` fresh runs, and what they say: the calibration's lines, or the least alone (`--record`). */
const measure = (record: boolean, listed: boolean) =>
  Effect.gen(function* () {
    const before = yield* hostLoad
    const runs = yield* Effect.forEach(Array.from({ length: RUNS }, (_, index) => index), () => fresh)
    const after = yield* hostLoad
    if (record) return yield* Console.log(Math.min(...runs).toFixed(1))
    const calibration = settled(calibrate(runs), Math.max(before.load, after.load), after.cores)
    yield* Console.log(calibrationLine(calibration))
    yield* Console.log(`${ENV}=${encode(calibration)}`)
    if (listed) yield* Console.log(`runs: ${runs.map((ms) => ms.toFixed(1)).join(" ")}`)
    if (Calibration.$is("TooSlow")(calibration)) return yield* Effect.fail(tooSlow(calibration))
  })

const command = Command.make(
  "calibrate",
  { once: Flag.Boolean("once").pipe(Flag.withDefault(false)), record: Flag.Boolean("record").pipe(Flag.withDefault(false)), runs: Flag.Boolean("runs").pipe(Flag.withDefault(false)) },
  (flags) =>
    Match.value(flags).pipe(
      Match.when({ once: true }, () => Effect.flatMap(run, (ms) => Console.log(ms.toFixed(1)))),
      Match.orElse(() => measure(flags.record, flags.runs)),
    ),
)

if (import.meta.main) BunRuntime.runMain(Command.run(command, { version: "1.0.0" }).pipe(Effect.provide(BunServices.layer)))
