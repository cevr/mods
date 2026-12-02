// The kept-scenario runner (scenarios/runner/main.ts) on a fake scenario set (scenarios/runner/fake-set.ts): a failing
// scenario makes the run exit 1 and is named; `--changed` picks the scenarios whose paths the diff touches, and the
// always ones; a run stopped with SIGINT leaves no process it started and no scratch folder.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option, Path, Schedule, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { initScratchGit, spawnScratchGitSync } from "../tests/scratch-child.ts"
import { hangGuard } from "../tests/hang-guard.ts"
import { pick } from "../scenarios/runner/scenario.ts"
import { FAKE_SET, STRAY } from "../scenarios/runner/fake-set.ts"
import { table } from "./leaks.ts"

/** The fake set's entry. */
const fixture = Effect.gen(function* () {
  const path = yield* Path.Path
  return yield* path.fromFileUrl(new URL("../scenarios/runner/fake-set.ts", import.meta.url))
})
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" }
const FORK = "/nonexistent/loop-probe-x/fork"

/** One run of the fake set to its end: its exit code and its output. */
const runOnce = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [yield* fixture, "--fork", FORK, ...args], { stdin: "ignore", forceKillAfter: "3 seconds" }))
    const [said, code] = yield* Effect.all([handle.all.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], { concurrency: 2 })
    return { code: Number(code), said }
  }).pipe(Effect.scoped)

const git = (repo: string, ...args: ReadonlyArray<string>) => Effect.sync(() => spawnScratchGitSync(repo, args, IDENTITY).stdout.toString().trim())

const strays = Effect.sync(() => table().filter((proc) => proc.args.includes(STRAY)).length)

describe("the kept-scenario runner", () => {
  it.live.layer(BunServices.layer)("a failing scenario fails the run and is named; the rest pass; the scratch goes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-runner-" })
      const ran = yield* runOnce(["--run", `${dir}/run`, "--only", "passes,fails,always"])
      const lines = ran.said.trim().split("\n")
      expect(ran.code).toBe(1)
      expect(lines.find((line) => line.startsWith("FAIL fails"))).toEndWith(`[evidence: ${dir}/run/evidence/fails.txt] [kept: ${dir}/run/evidence/fails-kept]`)
      const passed = lines.find((line) => line.startsWith("PASS passes"))
      expect(passed).toMatch(/^PASS passes \([\d.]+s\)$/)
      expect(lines.at(-1)).toBe("scenarios: 2 pass, 1 fail")
      expect(yield* fs.readFileString(`${dir}/run/evidence/fails.txt`)).toContain("FAIL the fake check of fails")
      expect(yield* fs.exists(`${dir}/run/s`)).toBe(false)
      const unknown = yield* runOnce(["--run", `${dir}/run2`, "--only", "nope"])
      expect([unknown.code, unknown.said]).toEqual([2, "scenarios: no scenario named nope\n"])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(BunServices.layer)("--changed takes the scenarios whose paths the diff touches, and the always ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-runner-repo-" })
      yield* Effect.sync(() => initScratchGit(repo, ["-q", "-b", "main"], IDENTITY))
      yield* git(repo, "commit", "-q", "--allow-empty", "-m", "base")
      const base = yield* git(repo, "rev-parse", "HEAD")
      yield* fs.makeDirectory(`${repo}/mods/a`, { recursive: true })
      yield* fs.writeFileString(`${repo}/mods/a/x.ts`, "export {}\n")
      yield* git(repo, "add", "-A")
      yield* git(repo, "commit", "-q", "-m", "touch a")
      const head = yield* git(repo, "rev-parse", "HEAD")
      const ran = yield* runOnce(["--run", `${repo}/.run`, "--repo", repo, "--changed", `${base}..${head}`, "--only", "passes,fails,always"])
      expect(ran.code).toBe(0)
      expect(ran.said).toContain("PASS passes")
      expect(ran.said).toContain("PASS always")
      expect(ran.said).not.toContain("fails")
      expect(ran.said.trim().split("\n").at(-1)).toBe("scenarios: 2 pass, 0 fail")
      expect(pick(FAKE_SET, [], Option.some(["mods/b/y.ts"])).map((each) => each.name)).toEqual(["fails", "always"])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(BunServices.layer)("SIGINT stops every process the run started and removes its scratch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-runner-int-" })
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [yield* fixture, "--fork", FORK, "--run", `${dir}/run`, "--only", "hang"], { stdin: "ignore", forceKillAfter: "3 seconds" }))
      yield* fs.exists(`${dir}/run/s/hang/started`).pipe(
        Effect.filterOrFail((there) => there),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
      )
      expect(yield* strays).toBeGreaterThan(0)
      yield* handle.kill({ killSignal: "SIGINT" })
      const code = yield* handle.exitCode
      expect(code).not.toBe(0)
      // The run stops what it started on its way out: the stray is gone within its stop's grace.
      const left = yield* strays.pipe(
        Effect.filterOrFail((count) => count === 0),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
        Effect.catch(() => strays),
      )
      expect([left, table().filter((proc) => proc.args.includes(STRAY) || proc.args.includes("fake-set")).map((proc) => `${proc.pid} ${proc.ppid} ${proc.pgid} ${proc.args}`)]).toEqual([0, []])
      expect(yield* fs.exists(`${dir}/run/s`)).toBe(false)
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})
