// testbeds/reaper/start.ts: a test runner killed with SIGKILL mid-run (no finalizer, no exit hook) leaves nothing it
// started. tests/reaper/runner.ts imports the reaper as tests/owned.ts and tests/service.ts do, starts a process
// handed to pid 1 (a `service start` daemon), one leading a group of its own (an opencode-drive TUI) and one that
// starts another when told to stop (a TUI whose service ends), and is killed once its reaper has seen them; all
// end within the reaper's sample, nothing new starts, and the reaper ends too. And a process that ends before its
// reaper starts leaves no reaper behind. Batch cx found two reconnect tests' services and a wake test's TUI under
// pid 1 a day after their runs.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Clock, Effect, FileSystem, Option, Path, Schedule, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcessSpawner } from "effect/process"
import { type Proc, signal, stop, survivors, table } from "../scripts/leaks.ts"
import { checkoutBunCommand, reaperEnvironment } from "./scratch-child.ts"
import { matchingInput, scratchInput } from "./read-path.ts"
import { hangGuard } from "./hang-guard.ts"

/** The pid a `<label> <pid>` line of the runner names; 0 when none does. */
const pidOf = (lines: ReadonlyArray<string>, label: string) =>
  Option.getOrElse(
    Option.map(
      Arr.findFirst(lines, (line) => line.startsWith(`${label} `)),
      (line) => Number(line.slice(label.length + 1)),
    ),
    () => 0,
  )

/** `check` every 100 ms until it holds or 10 s (the reaper's sample and a margin) went by; its last answer. */
const within = <A, R>(check: Effect.Effect<A, never, R>, holds: (value: A) => boolean) =>
  Effect.repeat(check, { until: holds, schedule: Schedule.spaced("100 millis"), times: 100 })

/** A process's command line and environment, as `ps` lists them (BSD and procps `e`); "" once it is gone. */
const environ = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const ps = yield* spawner.spawn(reaperEnvironment(pid))
    return yield* ps.stdout.pipe(Stream.decodeText(), Stream.mkString)
  }).pipe(Effect.scoped, Effect.orElseSucceed(() => ""))

/** The reapers running whose environment names `seen` (`REAPER_SEEN`): this case's, none of another run's. */
const reapersOf = (seen: string) =>
  Effect.sync(() => table().filter((row) => row.args.includes("testbeds/reaper/run.ts"))).pipe(
    Effect.flatMap((rows) => Effect.filter(rows, (row) => Effect.map(environ(row.pid), (text) => text.includes(`REAPER_SEEN=${seen}`)))),
  )

/** `bun <script>` with `REAPER_SEEN` naming `seen`. */
const reaperEnv = (dir: string, seen: string) => ({
  REAPER_SEEN: seen, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir,
  XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir,
})
const LIFE = { detached: true, stderr: "inherit", forceKillAfter: "1 second" } as const

/** A scratch file for a case's reaper to name what it sees: its path also tells this case's reapers apart. */
const seenFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "reaper-" })
  return { dir, seen: scratchInput(path.join(dir, "seen")) }
})

/** Strips line and block comments so static checks inspect code, not explanations. */
const stripComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")

/** Spawns one runner and reads its daemon, respawner and child PIDs. */
const spawnRunner = (dir: string, seen: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(checkoutBunCommand("tests/reaper/runner.ts", {
      scratch: reaperEnv(dir, seen), external: {}, values: {},
    }, LIFE))
    const lines = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.takeUntil((line) => line.startsWith("child ")),
      Stream.runCollect,
    )
    const pids = [pidOf(lines, "daemon"), pidOf(lines, "fastdaemon"), pidOf(lines, "respawner"), pidOf(lines, "child")]
    return { child, pids, started: table().filter((row) => pids.includes(row.pid)) }
  })

describe("the reaper of a test process", () => {
  it.live.layer(BunServices.layer)(
    "a runner killed with SIGKILL mid-run leaves no process it started: a daemon handed to pid 1, a child in its own group, one that starts another on SIGTERM, the reaper",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { dir, seen } = yield* seenFile
        // Its own group: the kill below is for the runner alone, as a SIGKILL of a test process is.
        const { child, pids, started } = yield* spawnRunner(dir, seen)
        expect(started.length).toBe(4)
        // The kill once the reaper has seen them all (or, with no reaper, once it would have).
        const named = fs.readFileString(scratchInput(seen)).pipe(Effect.orElseSucceed(() => ""))
        yield* within(named, (text) => pids.every((pid) => text.split("\n").includes(`${pid}`)))
        const reapers = yield* reapersOf(seen)
        const killedAt = yield* Clock.currentTimeMillis
        yield* child.kill({ killSignal: "SIGKILL" })
        const orphans: ReadonlyArray<Proc> = yield* within(
          Effect.sync(() => survivors([...started, ...reapers], table())),
          (alive) => alive.length === 0,
        )
        const reapedInMs = (yield* Clock.currentTimeMillis) - killedAt
        // Whatever a failed run left, the test stops: it started them. SIGKILL, not a SIGTERM the respawner would
        // answer with one more; and the one a reaper's SIGTERM made it start, named in its file, goes too.
        yield* Effect.sync(() => signal(orphans, "SIGKILL"))
        const respawned = Number((yield* fs.readFileString(scratchInput(`${seen}.respawned`)).pipe(Effect.orElseSucceed(() => ""))).trim())
        const spawned = table().filter((row) => row.pid === respawned && row.args === "sleep 122")
        yield* Effect.sync(() => signal(spawned, "SIGKILL"))
        expect([reapers.length, orphans.map((proc) => proc.args)]).toEqual([1, []])
        expect(reapedInMs).toBeLessThan(1000)
        // The respawner was never told to stop: it started nothing on its way out.
        expect(spawned.map((row) => row.args)).toEqual([])
      }).pipe(Effect.scoped),
    hangGuard("readiness-fixture"),
  )

  it.live.layer(BunServices.layer)(
    "N test processes started together leave exactly one reaper process, and it exits once all of them do",
    () =>
      Effect.gen(function* () {
        const { dir, seen } = yield* seenFile
        const runners = yield* Effect.forEach([1, 2, 3, 4], () => spawnRunner(dir, seen), { concurrency: 4 })
        const reapers = yield* reapersOf(seen)
        const [first, ...rest] = runners
        const firstStarted = Option.getOrElse(Option.map(Option.fromUndefinedOr(first), (each) => each.started), (): ReadonlyArray<Proc> => [])
        const restStarted = rest.flatMap((each) => each.started)
        const allStarted = runners.flatMap((each) => each.started)
        // Killing one owner reaps only its children and keeps the single reaper and other owners' children alive.
        yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(first)), (each) => each.child.kill({ killSignal: "SIGKILL" }))
        const firstLeft: ReadonlyArray<Proc> = yield* within(
          Effect.sync(() => survivors(firstStarted, table())),
          (alive) => alive.length === 0,
        )
        const stillAliveAfterFirst = survivors([...restStarted, ...reapers], table())
        yield* Effect.forEach(rest, (each) => each.child.kill({ killSignal: "SIGKILL" }), { concurrency: 3 })
        const left: ReadonlyArray<Proc> = yield* within(
          Effect.sync(() => survivors([...allStarted, ...reapers], table())),
          (alive) => alive.length === 0,
        )
        yield* Effect.sync(() => signal(left, "SIGKILL"))
        expect([reapers.length, firstLeft.length, stillAliveAfterFirst.length, left.map((proc) => proc.args)]).toEqual([
          1,
          0,
          restStarted.length + 1,
          [],
        ])
      }).pipe(Effect.scoped),
    hangGuard("readiness-fixture"),
  )

  it.live.layer(BunServices.layer)(
    "the reaper source has no setInterval/sleep loop reading ps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const runSource = stripComments(yield* fs.readFileString(matchingInput("testbeds/reaper/run.ts")))
        const startSource = stripComments(yield* fs.readFileString(matchingInput("testbeds/reaper/start.ts")))
        const timerOrSleep = /\b(?:setInterval|setTimeout|sleepSync|sleep|Effect\.sleep|Effect\.delay|Schedule\.(?:spaced|fixed|exponential|windowed)|Effect\.repeat|Atomics\.wait)\b/
        expect(runSource.match(timerOrSleep)).toBeNull()
        expect(startSource.match(timerOrSleep)).toBeNull()
        expect(startSource.match(/\b(?:table\s*\(|parseTable|\bps\b)/)).toBeNull()
      }),
  )

  it.live.layer(BunServices.layer)(
    "prints one line on stderr naming the cause when REAPER_DIR cannot hold a socket",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const { dir, seen } = yield* seenFile
        const notADir = scratchInput(path.join(dir, "file-not-dir"))
        yield* fs.writeFileString(notADir, "occupied")
        const child = yield* spawner.spawn(
          checkoutBunCommand(
            "tests/reaper/quick.ts",
            { scratch: { ...reaperEnv(dir, seen), REAPER_DIR: notADir }, external: {}, values: {} },
            { detached: true, stderr: "pipe", forceKillAfter: "1 second" },
          ),
        )
        const stderr = yield* child.stderr.pipe(Stream.decodeText(), Stream.mkString)
        const code = yield* child.exitCode
        const lines = stderr.trim().split("\n").filter((line) => line.length > 0)
        expect(Number(code)).toBe(0)
        expect(lines.length).toBe(1)
        expect(lines[0]).toMatch(/reaper:.*(?:ENOTDIR|EEXIST|not a directory|file exists|failed)/i)
      }).pipe(Effect.scoped),
    hangGuard("readiness-fixture"),
  )

  it.live.layer(BunServices.layer)(
    "the reaper of a process that ended before it started (its owner read as pid 1) ends too, and a plain bun script that starts one is not held open by it",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const { dir, seen } = yield* seenFile
        const quick = checkoutBunCommand("tests/reaper/quick.ts", {
          scratch: reaperEnv(dir, seen), external: {}, values: {},
        }, LIFE)
        for (const _ of [1, 2, 3, 4, 5]) {
          const child = yield* spawner.spawn(quick)
          expect(Option.map(yield* child.exitCode.pipe(Effect.timeoutOption("5 seconds")), Number)).toEqual(Option.some(0))
        }
        const left = yield* within(reapersOf(seen), (rows) => rows.length === 0)
        yield* Effect.promise(() => stop(left))
        expect(left.map((row) => row.args)).toEqual([])
      }).pipe(Effect.scoped),
    hangGuard("readiness-fixture"),
  )
})
