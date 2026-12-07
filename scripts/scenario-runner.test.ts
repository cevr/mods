// The kept-scenario runner (scenarios/runner/main.ts) on a fake scenario set (scenarios/runner/fake-set.ts): a failing
// scenario makes the run exit 1 and is named; `--changed` picks the scenarios whose paths the diff touches, and the
// always ones; a run stopped with SIGINT leaves no process it started and no scratch folder; a scenario's skills are in
// the scratch home before the server starts, and no kept scenario links one itself.
// @reads scenarios/kept/*.ts
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer"
import { Effect, FileSystem, Layer, Match, Option, Path, Ref, Schedule, Stream } from "effect"
import type { Socket } from "effect/socket"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { initScratchGit, spawnScratchGitSync } from "../tests/scratch-child.ts"
import { hangGuard } from "../tests/hang-guard.ts"
import { pick } from "../scenarios/runner/scenario.ts"
import { FAKE_SET, STRAY } from "../scenarios/runner/fake-set.ts"
import { table } from "./leaks.ts"
import { KEPT } from "../scenarios/kept/index.ts"
import { causeChain, freshSocket, linkSkills } from "../scenarios/runner/server.ts"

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
      // The run stops what it started on its way out: the stray is gone within its stop's grace. The run is told by the
      // fork path it was given (no other process names it); a path in any process's argv (another lane's lint lists
      // fake-set.ts) is not the run.
      const left = yield* strays.pipe(
        Effect.filterOrFail((count) => count === 0),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
        Effect.catch(() => strays),
      )
      expect([left, table().filter((proc) => proc.args.includes(STRAY) || proc.args.includes(FORK)).map((proc) => `${proc.pid} ${proc.ppid} ${proc.pgid} ${proc.args}`)]).toEqual([0, []])
      expect(yield* fs.exists(`${dir}/run/s`)).toBe(false)
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  // A skill linked into the home after the server started was never listed (pin-04857dae, 2026-12-02: 0 of 3 within
  // 45 s, the skills folder absent at the start, or present but unscanned since); one in place at the start was listed
  // at once. So the runner links a scenario's skills before the start, and a scenario never links one after.
  it.live.layer(BunServices.layer)("a scenario's skills are linked into the scratch home before the server's start, and no kept scenario links one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const owner = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-runner-owner-" })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-runner-home-" })
      yield* fs.makeDirectory(`${owner}/.claude/skills/orchestrate`, { recursive: true })
      yield* linkSkills(home, { owner, names: ["orchestrate"] })
      expect(yield* fs.readLink(`${home}/.claude/skills/orchestrate`)).toBe(`${owner}/.claude/skills/orchestrate`)
      const needs = (name: string) => KEPT.find((scenario) => scenario.name === name)?.skills ?? []
      expect([needs("verify-dock"), needs("verify-origin")]).toEqual([["orchestrate"], ["orchestrate"]])
      const kept = yield* path.fromFileUrl(new URL("../scenarios/kept/", import.meta.url))
      const files = (yield* fs.readDirectory(kept)).filter((name) => name.endsWith(".ts"))
      const linking = yield* Effect.filter(files, (name) => Effect.map(fs.readFileString(path.join(kept, name)), (text) => text.includes(".claude/skills")))
      expect(linking).toEqual([])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  // A request the runner's client failed below HTTP said only "Transport error" (go-meters, fork a315cb00, 2026-12-07):
  // the fetch error under it, with its code, is what tells a refused or reset socket from a timeout.
  it.live.layer(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))("a transport failure says its own cause and code", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const error = yield* Effect.flip(client.execute(HttpClientRequest.post("http://127.0.0.1:1/api/x")))
      expect(error.message).toContain("Transport error")
      expect(causeChain(error)).toContain("ECONNREFUSED")
    }),
    hangGuard("local-fixture"),
  )

  // The scratch server closes a kept socket after ~6 s idle, the bound a scenario's wait ends on; a request sent then on
  // the kept socket was reset unanswered (go-meters, 1 in 60). So each runner request takes a socket of its own.
  it.live.layer(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))("each runner request rides a socket of its own, never a kept one", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      // A bare TCP server that answers every request it reads, counting the connections it is given.
      const connections = yield* Ref.make(0)
      const server = yield* BunSocketServer.make({ host: "127.0.0.1", port: 0 })
      const answer = (socket: Socket.Socket) =>
        Effect.gen(function* () {
          yield* Ref.update(connections, (count) => count + 1)
          const reader = yield* socket.reader
          const writer = yield* socket.writer
          yield* reader.pull.pipe(Effect.andThen(writer.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")), Effect.forever)
        }).pipe(Effect.scoped, Effect.ignore)
      yield* Effect.forkScoped(server.run(answer))
      const port = Match.value(server.address).pipe(Match.tag("UnixPathAddress", () => 0), Match.orElse((inet) => inet.port))
      const url = `http://127.0.0.1:${port}/api/x`
      const send = (effect: typeof plain) => Effect.flatMap(effect, (response) => response.text)
      const plain = client.execute(HttpClientRequest.post(url))
      yield* Effect.all([send(plain), send(plain)], { discard: true })
      expect(yield* Ref.get(connections)).toBe(1)
      yield* Effect.all([send(freshSocket(plain)), send(freshSocket(plain))], { discard: true })
      expect(yield* Ref.get(connections)).toBe(3)
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})
