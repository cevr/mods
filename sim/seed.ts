// The seed runner: a simulated test runs once per seed, a failing seed names
// itself with the command that replays it, and a file's seeds share one CPU
// budget.
//
// - `SEEDS` (20) fixed seeds by default, then the file's past failing seeds
//   (`runner(file, { past })`). `SIM_SEED=<n>` runs that seed alone.
// - A failure fails with `SIM_SEED=<n> bun test <file>: <what failed>`.
// - A simulated file has `BUDGET_MS` (5 s) of CPU time for all its seeds
//   together, on the reference host; on a slower one, that times the host's
//   calibration factor (sim/calibration.ts: a fixed reference workload's CPU
//   time here over the reference host's, 1 on its class and never under 1,
//   capped at 2.5, past which the host is too slow to judge and the file
//   fails). The test that passes it fails, saying the CPU and wall time the
//   file took and the limit with its factor. A file within `BUDGET_MS` never
//   needs the factor; the first that passes it reads it (`hostCalibration`).
//   The load rule below applies first, at the base budget: past it on a
//   loaded host a file is reported, not judged, whatever the factor; on a
//   settled host it is judged against the scaled limit. CPU, not wall: a simulated file waits on no real clock
//   (sim/static.test.ts), so on a quiet host its wall time is its CPU time,
//   and on a loaded one (the gate runs every file at once, at a load past the
//   cores) the wall time is the host's, not the file's. The wall time is
//   reported beside it, never judged.
// - CPU time is judged only on a settled host, its 1-minute load under three
//   quarters of the cores (`cpuVerdict`, `SETTLED_SHARE`): near and past them
//   the process's threads wait their turn on slower cores and the same work
//   takes more CPU (a sim-tui boot measured 2.7-3.0 s of CPU at load 8 on 12
//   cores, 3.4-3.8 s at load 12-55, and 4.0-4.3 s in a deep run at load
//   40-51; orch-tools' seeds up to 11% more at load 11.5 than at 5.5). Past its budget on a loaded host a
//   file passes, printing `sim-unjudged <file> <what>` (`UNJUDGED`): the
//   acceptance run reads that line and owes the file, `waits for a settled
//   host`, so its closing line counts it and a real slowdown cannot hide
//   behind a host that is always busy.
// - A test (`seeded`, and `effect`) has `TIMEOUT_MS` of wall time, the
//   runner's own, with bun's timeout `TIMEOUT_GRACE_MS` past it. The body runs
//   raced against the runner's timeout, so a test past it is
//   interrupted where it stands, mid-seed too, and stops playing seeds; it
//   fails naming its timeout, and the next test never sees its seeds run.
//   Without it, bun would fail the test and move on while the body went on
//   against a shared world. The timeout is another process's wall time
//   (`wall-clock.ts`): a seed may hold bun's fake timers (sim-tui's TUI files
//   hold them from their boot on), under which every timer of the process
//   fires on the test's virtual advances, not on wall time.
// - Each body gets `expect`, which counts its calls. With `SIM_EXPECTS=1` the
//   runner runs one seed and prints `sim-expects <file> <test name> <calls>`
//   after each test, which scripts/accept-parity.test.ts reads.
//
// - Every run also replays the seeds `sim/seeds.json` holds for the file
//   (seeds a swarm once found failing, added with their fix).
// - A swarm (`SIM_SWARM=<first seed>`, `SIM_SWARM_MS=<box>`, set by
//   scripts/accept.ts): each seeded test plays the seeds from the first on, one
//   after another, until its share of the box (the box over the file's seeded
//   tests) has passed in wall time, `wall-clock.ts`'s, at least one seed. It
//   prints `sim-swarm <file> <seed>` after each seed that passed, and a failing
//   seed fails as any does, naming `SIM_SEED=<n> bun test <file>`. The box, not
//   the CPU budget, bounds a swarm.
//
// The runner reads wall time, through Effect's live clock, and the process's
// CPU time, to hold the budget; a simulated file itself never does
// (sim/static.test.ts). `bun test` runs a file's tests one at a time, and
// `--parallel` gives each file its own process, so the process's CPU time over
// a seed is that seed's.
import { expect as bunExpect, test } from "bun:test"
import { availableParallelism, loadavg } from "node:os"
import { Array as Arr, Cause, Clock, Config, Console, Data, Effect, Exit, Fiber, Option, Path } from "effect"
import { simulationBudget, simulationRunnerCapOf } from "./budget.ts"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { BASE_MS, Calibration, decode, ENV, grouped, limitText, scaled, tooSlow, UNSCALED } from "./calibration.ts"
import found from "./seeds.json"
import { wallTime } from "./wall-clock.ts"

export const SEEDS = 20
/** CPU time a simulated file's seeds may take together. */
export const BUDGET_MS = BASE_MS
/**
 * Wall time a simulated test may take, seeds and all, before the runner stops it: far above the CPU budget, since a
 * loaded host (the gate's, at a load past the cores) stretches the wall time many times over.
 */
export const TIMEOUT_MS = 240_000
/** The prefix of the line each test prints under `SIM_EXPECTS`. */
export const EXPECTS = "sim-expects"
/** The prefix of the line a swarm prints after each seed that passed. */
export const SWARMED = "sim-swarm"
/** The prefix of the line a CPU budget past its limit on a loaded host prints: `sim-unjudged <file> <what>` (`unjudgedLine`). */
export const UNJUDGED = "sim-unjudged"

/**
 * This host's calibration measured in a child, its line printed; none when it cannot be read. The child is the
 * package's own command (`bun run calibrate`, as the gate's calibration step is): it measures the host on the world's
 * reference workload, which no suite the runner runs loads.
 */
const measuredCalibration = Effect.gen(function* () {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const cwd = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const lines = (yield* spawner.string(ChildProcess.make("bun", ["run", "--silent", "calibrate"], { cwd, stdin: "ignore", forceKillAfter: "5 seconds" }))).split("\n")
  yield* Effect.forEach(lines.slice(0, 1), (line) => Console.log(line), { discard: true })
  return Option.flatMap(Arr.findFirst(lines, (line) => line.startsWith(`${ENV}=`)), (line) => decode(line.slice(ENV.length + 1)))
}).pipe(Effect.provide(NodeServices.layer), Effect.orElseSucceed(() => Option.none<Calibration>()))

/**
 * This host's CPU-budget calibration (sim/calibration.ts), read once a process: the gate's, in `SIM_CPU_CALIBRATION`,
 * else measured in a child. One that cannot be read is factor 1: the base budget, unloosened.
 */
export const hostCalibration: Effect.Effect<Calibration> = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const given = Option.flatMap(yield* Config.option(Config.String(ENV)), decode)
      const read = yield* Option.match(given, { onSome: (each) => Effect.succeed(Option.some(each)), onNone: () => measuredCalibration })
      return Option.getOrElse(read, () => UNSCALED)
    }).pipe(Effect.orElseSucceed(() => UNSCALED)),
  ),
)

/** The host's 1-minute load and its cores, as a CPU budget reads them (`cpuVerdict`). */
export interface HostLoad {
  readonly load: number
  readonly cores: number
}
/** This host's load and cores. */
export const hostLoad: Effect.Effect<HostLoad> = Effect.sync(() => ({ load: loadavg()[0] ?? 0, cores: availableParallelism() }))

/** How a CPU budget holds: within its limit, past it on a settled host (judged: the test fails), or past it on a loaded one (reported, not judged). */
export type CpuVerdict = "within" | "over" | "unjudged"

/**
 * The share of the cores under which the 1-minute load leaves CPU time uninflated. Measured on 12 cores
 * (orch-tools.sim.test.ts, 5 runs a load band): 4731-5204 ms at load 5.3-6.0, 4849-5045 ms at 9.0-10.5, 4868-5512 ms
 * at 11.2-11.7; a sim-tui boot 2.7-3.0 s at load 8, 3.4-3.8 s at 12-55. Inflation starts short of the cores.
 */
export const SETTLED_SHARE = 0.75

/**
 * A CPU budget's verdict: `cpuMs` against `limitMs`, judged only when the 1-minute `load` (the highest read over what
 * was measured) is under `SETTLED_SHARE` of the host's `cores`; past the limit on a host at or past that load it is
 * reported, not judged.
 */
export const cpuVerdict = (cpuMs: number, limitMs: number, load: number, cores: number): CpuVerdict => {
  if (cpuMs <= limitMs) return "within"
  if (load < cores * SETTLED_SHARE) return "over"
  return "unjudged"
}

/** The line a budget past its limit on a loaded host prints, which scripts/accept-plan.ts `swarmRead` reads back. */
export const unjudgedLine = (file: string, what: string, host: HostLoad) =>
  `${UNJUDGED} ${file} ${what}, on a loaded host (load ${host.load.toFixed(1)}, ${host.cores} cores): reported, not judged`

/** The seeds a swarm once found failing, by file as `bun test` names it from opencode/ (`sim/seeds.json`). */
export const FOUND: Readonly<Record<string, ReadonlyArray<number>>> = found

/** A swarm: the first seed, and the box (wall ms) a file's seeded tests share. */
export interface Swarm {
  readonly first: number
  readonly boxMs: number
}

/** The swarm a run plays, none unless `SIM_SWARM` and `SIM_SWARM_MS` are set and `SIM_SEED` is not (a replay plays its one seed). */
export const swarmOf = Effect.gen(function* () {
  if (Option.isSome(yield* Config.option(Config.Int("SIM_SEED")))) return Option.none<Swarm>()
  const first = yield* Config.option(Config.Int("SIM_SWARM"))
  const boxMs = yield* Config.option(Config.Int("SIM_SWARM_MS"))
  return Option.zipWith(first, boxMs, (seed, ms): Swarm => ({ first: seed, boxMs: ms }))
})

/** A seed that failed, or a file past its budget. */
export class SeedFailed extends Data.TaggedError("SeedFailed")<{ readonly message: string }> {}

/**
 * The seeds a run uses: `SIM_SEED` alone, one under `SIM_EXPECTS`, else 1 to `SEEDS` (or the file's own fixed
 * seeds, `fixed`: a world so large that twenty would pass its CPU budget, which a swarm still explores past) and then
 * the file's past failing seeds (`past`), each once.
 */
export const seedsOf = (past: ReadonlyArray<number>, own?: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const one = yield* Config.option(Config.Int("SIM_SEED"))
    if (Option.isSome(one)) return [one.value]
    if (Option.isSome(yield* Config.option(Config.String("SIM_EXPECTS")))) return [1]
    return Option.match(Option.fromUndefinedOr(own), {
      onSome: (seeds) => [...new Set([...seeds, ...past])],
      onNone: () => {
        const fixed = Array.from({ length: SEEDS }, (_, index) => index + 1)
        return [...fixed, ...[...new Set(past)].filter((seed) => seed > SEEDS).sort((a, b) => a - b)]
      },
    })
  })

/** `seedsOf` a file with no past failing seeds. */
export const seeds = seedsOf([])

export interface Seeded {
  readonly seed: number
  /** Bun's `expect`, counted. */
  readonly expect: typeof bunExpect
}

/**
 * `body` run within `timeoutMs` of wall time, real or fake timers alike: raced against `wallTime(timeoutMs)`
 * (`wall-clock.ts`), so a body past it is interrupted where it stands and plays nothing more into the next test; the
 * test fails naming `label` and the timeout. bun's own timeout for the test sits `TIMEOUT_GRACE_MS` later, so the
 * runner's ends it first.
 */
export const bounded = <A, E>(label: string, timeoutMs: number, body: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromiseExit(
    Effect.raceFirst(
      body,
      wallTime(timeoutMs).pipe(Effect.andThen(Effect.fail(new SeedFailed({ message: timedOut(label, timeoutMs) })))),
    ),
  ).then((exit) => outcome(label, timeoutMs, exit))

/** The failure of a test past the runner's timeout. */
const timedOut = (label: string, timeoutMs: number) => `${label}: past its ${timeoutMs} ms timeout; its seeds were stopped`

/** A bounded body's exit as its test's outcome: an interrupt alone is the runner's timeout, named. */
const outcome = <A, E>(label: string, timeoutMs: number, exit: Exit.Exit<A, E>): Promise<A> =>
  Effect.runPromise(
    Exit.match(exit, {
      onSuccess: (value): Effect.Effect<A, E | SeedFailed> => Effect.succeed(value),
      onFailure: (cause): Effect.Effect<A, E | SeedFailed> => {
        if (!Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
        return Effect.fail(new SeedFailed({ message: timedOut(label, timeoutMs) }))
      },
    }),
  )

/** A bun test whose body is an Effect: the simulated suites' Effect test integration, within `TIMEOUT_MS`. */
export const simulationTest = <A, E>(name: string, body: Effect.Effect<A, E>, budget = simulationBudget(TIMEOUT_MS)) =>
  test(name, () => bounded(name, budget, Effect.asVoid(body)), simulationRunnerCapOf(budget))

/** The `expect` a body gets: bun's, each call counted. */
const counting = (count: { calls: number }): typeof bunExpect =>
  Object.assign(<T>(actual?: T, message?: string) => {
    count.calls += 1
    return bunExpect(actual, message)
  }, bunExpect)

/** The process's CPU time so far, user and system, ms. */
const cpuMs = Effect.sync(() => {
  const used = process.cpuUsage()
  return (used.user + used.system) / 1000
})

/** What a file's seeds have spent so far, ms; `unjudged` once they passed the budget on a loaded host, for the rest of the file. */
export interface Spent {
  cpu: number
  wall: number
  /** How many seed runs it holds. */
  seeds?: number
  unjudged?: boolean
}

/** The failure of a file past its budget: the CPU time judged, the wall time beside it. */
export const overBudget = (file: string, spent: Spent, budgetMs: number, calibration: Calibration) =>
  `${file}: its seeds took ${grouped(spent.cpu)} ms of CPU time (${grouped(spent.wall)} ms of wall time), past the ${limitText(budgetMs, calibration)} of CPU a simulated file has`

/**
 * One seed of a body, its time charged to `spent`: its expect calls, or the failure naming the seed, or the file's
 * once its seeds are past `budgetMs` x the host's `calibration` factor of CPU time on a settled `host`, or the host's own
 * once it is too slow to judge. Past `budgetMs` on a loaded host (`cpuVerdict` at the base) it is reported, the factor unread. Past it on a loaded host the
 * file is reported (`unjudgedLine`) and not judged again: its CPU time so far holds the load's.
 */
export const once = <E>(
  file: string,
  spent: Spent,
  name: string,
  seed: number,
  body: (run: Seeded) => Effect.Effect<void, E>,
  budgetMs = BUDGET_MS,
  host: Effect.Effect<HostLoad> = hostLoad,
  cpu: Effect.Effect<number> = cpuMs,
  calibration: Effect.Effect<Calibration> = hostCalibration,
) =>
  Effect.gen(function* () {
    const count = { calls: 0 }
    const began = yield* Clock.currentTimeMillis
    const cpuBegan = yield* cpu
    const exit = yield* Effect.exit(body({ seed, expect: counting(count) }))
    spent.cpu += (yield* cpu) - cpuBegan
    spent.wall += (yield* Clock.currentTimeMillis) - began
    spent.seeds = (spent.seeds ?? 0) + 1
    if (Exit.isFailure(exit))
      return yield* Effect.fail(new SeedFailed({ message: `SIM_SEED=${seed} bun test ${file}: ${name}\n${Cause.pretty(exit.cause)}` }))
    // The load rule first, at the base budget, as it always was: past it on a loaded host the file is reported, not
    // judged. On a settled host the factor then scales the limit the file is judged against.
    if (spent.cpu > budgetMs && !spent.unjudged) {
      const read = yield* host
      if (cpuVerdict(spent.cpu, budgetMs, read.load, read.cores) === "unjudged") {
        spent.unjudged = true
        yield* Console.log(unjudgedLine(file, `seeds: ${grouped(spent.cpu)} ms of CPU time, past the ${grouped(budgetMs)} ms a simulated file has`, read))
      } else {
        const factor = yield* calibration
        if (Calibration.$is("TooSlow")(factor)) return yield* Effect.fail(new SeedFailed({ message: `${file}: ${tooSlow(factor)}` }))
        if (spent.cpu > scaled(budgetMs, factor.factor)) return yield* Effect.fail(new SeedFailed({ message: overBudget(file, spent, budgetMs, factor) }))
      }
    }
    return count.calls
  })

/**
 * A file's runner (`file` as `bun test` names it from opencode/): `seeded(name, body)` registers a test that runs
 * `body` on every seed, within the file's budget. `past` holds the seeds past 1 to `SEEDS` that once failed the file
 * (a wider sweep found them): every run replays them too.
 */
export const simulationRunner = (
  file: string,
  options: { readonly past?: ReadonlyArray<number>; readonly budget?: ReturnType<typeof simulationBudget>; readonly seeds?: ReadonlyArray<number> } = {},
) => {
  const spent: Spent = { cpu: 0, wall: 0 }
  const runSeeds = seedsOf([...(options.past ?? []), ...(FOUND[file] ?? [])], options.seeds)
  const swarm = Effect.runSync(swarmOf)
  // The file's seeded tests, counted as they register (all before the first runs): a swarm's box is shared among them.
  const registered = { tests: 0 }
  const share = (each: Swarm) => Math.max(1, Math.floor(each.boxMs / Math.max(1, registered.tests)))
  // A swarm's test runs for its share, then past it by the runner's own timeout, as any test past its seeds would.
  const budget = simulationBudget((options.budget ?? TIMEOUT_MS) + Option.match(swarm, { onNone: () => 0, onSome: (each) => each.boxMs }))

  const seeded = <E>(name: string, body: (run: Seeded) => Effect.Effect<void, E>) => {
    registered.tests += 1
    return test(
      name,
      () =>
        bounded(
          `${file}: ${name}`,
          budget,
          Option.match(swarm, {
            onSome: (each) => swarmed(file, spent, name, each.first, share(each), body),
            onNone: () =>
              Effect.gen(function* () {
                const before = { cpu: spent.cpu, seeds: spent.seeds ?? 0 }
                const calls = yield* Effect.forEach(yield* runSeeds, (seed) => once(file, spent, name, seed, body))
                if (Option.isSome(yield* Config.option(Config.String("SIM_EXPECTS")))) yield* Console.log(`${EXPECTS} ${file} ${name} ${Math.max(0, ...calls)}`)
                if (Option.isSome(yield* Config.option(Config.String("SIM_CPU"))))
                  yield* Console.log(`${CPU_LINE} ${file} ${name}: ${(spent.seeds ?? 0) - before.seeds} seeds, cpu ${Math.round(spent.cpu - before.cpu)} ms; the file so far: ${budgetOf(spent, BUDGET_MS)}`)
              }),
          }),
        ),
      simulationRunnerCapOf(budget),
    )
  }
  return { seeded }
}

/** The prefix of each test's line under `SIM_CPU=1`: its seeds' CPU, and the file's so far against its budget. */
export const CPU_LINE = "sim-seeds"

/** `<n> seed runs, cpu <c> ms of its <b> ms (<p>%), wall <w> ms`: what a file's seeds spent so far against its budget. */
export const budgetOf = (spent: Spent, budgetMs: number) =>
  `${spent.seeds ?? 0} seed runs, cpu ${Math.round(spent.cpu)} ms of its ${budgetMs} ms (${Math.round((spent.cpu / budgetMs) * 100)}%), wall ${Math.round(spent.wall)} ms`

/**
 * A swarm's test: the seeds from `first` on, one after another, until `shareMs` of wall time has passed (at least
 * one seed), each that passed printed as `sim-swarm <file> <seed>`; the first that fails ends it, naming itself.
 */
export const swarmed = <E>(file: string, spent: Spent, name: string, first: number, shareMs: number, body: (run: Seeded) => Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    const count = yield* Config.option(Config.Int("SIM_SWARM_COUNT"))
    if (Option.isSome(count)) {
      let failures = 0
      for (let seed = first; seed < first + count.value; seed += 1) {
        const result = yield* Effect.exit(once(file, spent, name, seed, body, Number.POSITIVE_INFINITY))
        if (Exit.isFailure(result)) {
          failures += 1
          yield* Console.log(`sim-sweep-red ${seed} ${name}\n${Cause.pretty(result.cause)}`)
        }
      }
      yield* Console.log(`sim-sweep-count ${file} ${first}..${first + count.value - 1}: ${count.value} seeds, ${failures} red: ${name}`)
      if (failures > 0) return yield* Effect.fail(new SeedFailed({ message: `sim-sweep: ${failures} failing seeds: ${name}` }))
      return
    }
    const box = { over: false }
    const timer = yield* Effect.forkChild(Effect.andThen(wallTime(shareMs), Effect.sync(() => (box.over = true))))
    const seeds = Effect.gen(function* () {
      for (let seed = first; seed === first || !box.over; seed += 1) {
        yield* once(file, spent, name, seed, body, Number.POSITIVE_INFINITY)
        yield* Console.log(`${SWARMED} ${file} ${seed}`)
      }
    })
    yield* Effect.ensuring(seeds, Fiber.interrupt(timer))
  })
