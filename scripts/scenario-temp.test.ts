// The kept-scenario runner's own temp folders (scenarios/runner/temp-run.ts), on the fake set
// (scenarios/runner/fake-set.ts) with TMPDIR a scratch dir: a run without `--run` leaves no scenarios-* folder after it
// passes, fails or is stopped with SIGTERM (a time limit's kill); the next run's start sweeps a folder whose recorded
// pid is dead, and one with no pid file past six hours, and keeps one whose pid lives; a caller's `--run` folder stays.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Effect, FileSystem, Option, Path, Schedule, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hangGuard } from "../tests/hang-guard.ts"
import { OWNER } from "../scenarios/runner/temp-run.ts"

const FORK = "/nonexistent/loop-probe-x/fork"

const fixture = Effect.flatMap(Path.Path, (path) => path.fromFileUrl(new URL("../scenarios/runner/fake-set.ts", import.meta.url)))

/** The fake set run with `tmp` as its temp dir. */
const start = (tmp: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.spawn(ChildProcess.make(process.execPath, [yield* fixture, "--fork", FORK, ...args], { stdin: "ignore", env: { TMPDIR: tmp }, extendEnv: true, forceKillAfter: "3 seconds" }))
  })

const runOnce = (tmp: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const handle = yield* start(tmp, args)
    const [said, code] = yield* Effect.all([handle.all.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], { concurrency: 2 })
    return { code: Number(code), said }
  }).pipe(Effect.scoped)

const runFolders = (tmp: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.map(fs.readDirectory(tmp), (names) => names.filter((name) => name.startsWith("scenarios-")).sort()))

describe("the scenario runner's temp folders", () => {
  it.live.layer(BunServices.layer)("a pass, a fail and a SIGTERM leave none; the start sweeps only dead makers' folders; --run stays", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-temp-" })

      const passed = yield* runOnce(tmp, ["--only", "passes"])
      expect([passed.code, yield* runFolders(tmp)]).toEqual([0, []])
      const failed = yield* runOnce(tmp, ["--only", "fails"])
      expect(failed.said).toContain("FAIL fails")
      expect([failed.code, yield* runFolders(tmp)]).toEqual([1, []])

      const hung = yield* start(tmp, ["--only", "hang"])
      yield* runFolders(tmp).pipe(
        Effect.flatMap((names) => Effect.forEach(names, (name) => fs.exists(`${tmp}/${name}/s/hang/started`))),
        Effect.filterOrFail((seen) => seen.includes(true)),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
      )
      yield* hung.kill({ killSignal: "SIGTERM" })
      expect(yield* hung.exitCode).not.toBe(0)
      expect(yield* runFolders(tmp)).toEqual([])

      // Left behind: one by a maker that has ended, one from before the pid file and old; kept: one whose maker runs,
      // and one from before the pid file and young.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const ended = yield* spawner.spawn(ChildProcess.make("/usr/bin/true", [], { stdin: "ignore", forceKillAfter: "1 second" }))
      yield* ended.exitCode
      const live = yield* spawner.spawn(ChildProcess.make("/bin/sleep", ["600"], { stdin: "ignore", forceKillAfter: "1 second" }))
      const make = (name: string, pid: Option.Option<number>) =>
        fs.makeDirectory(`${tmp}/${name}/s`, { recursive: true }).pipe(Effect.andThen(Effect.forEach(Option.toArray(pid), (each) => fs.writeFileString(`${tmp}/${name}/${OWNER}`, `${each}\n`))))
      yield* make("scenarios-dead", Option.some(ended.pid))
      yield* make("scenarios-live", Option.some(live.pid))
      yield* make("scenarios-old", Option.none())
      yield* make("scenarios-young", Option.none())
      // Seven hours back, in seconds as utimes takes a number.
      const old = (yield* Clock.currentTimeMillis) / 1000 - 7 * 3600
      yield* fs.utimes(`${tmp}/scenarios-old`, old, old)
      const mine = `${tmp}/scenarios-mine`
      const given = yield* runOnce(tmp, ["--only", "passes", "--run", mine])
      expect(given.code).toBe(0)
      expect(yield* runFolders(tmp)).toEqual(["scenarios-live", "scenarios-mine", "scenarios-young"])
      expect(yield* fs.exists(`${mine}/verdicts.json`)).toBe(true)
      // A caller's folder stays however old it gets.
      yield* fs.utimes(mine, old, old)

      // Once its maker ends, the live one goes at the next start.
      yield* live.kill({ killSignal: "SIGTERM" })
      yield* Effect.ignore(live.exitCode)
      expect((yield* runOnce(tmp, ["--only", "passes"])).code).toBe(0)
      expect(yield* runFolders(tmp)).toEqual(["scenarios-mine", "scenarios-young"])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})
