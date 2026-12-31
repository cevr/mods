// The kept-scenario runner (scenarios/runner/main.ts) on a fake scenario set (scenarios/runner/fake-set.ts): a failing
// scenario makes the run exit 1 and is named; `--changed` picks the scenarios whose paths the diff touches, and the
// always ones; a run stopped with SIGINT leaves no process it started and no scratch folder; neither the runner nor a
// kept scenario links a skill (or anything else) from the owner's home into the scratch server's.
// @reads scenarios/kept/*.ts
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer"
import { Effect, Exit, FileSystem, Layer, Match, Option, Path, Ref, Schedule, Scope, Stream } from "effect"
import type { Socket } from "effect/socket"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { initScratchGit, spawnScratchGitSync } from "../tests/scratch-child.ts"
import { hangGuard } from "../tests/hang-guard.ts"
import { pick } from "../scenarios/runner/scenario.ts"
import { FAKE_SET, STRAY } from "../scenarios/runner/fake-set.ts"
import { table } from "./leaks.ts"
import { causeChain, freshSocket, onlyAnswers, placesOf, startServer } from "../scenarios/runner/server.ts"

/** The fake set's entry. */
const fixture = Effect.gen(function* () {
  const path = yield* Path.Path
  return yield* path.fromFileUrl(new URL("../scenarios/runner/fake-set.ts", import.meta.url))
})
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" }
const FORK = "/nonexistent/loop-probe-x/fork"

/** One run of the fake set to its end: its exit code and its output. Its TMPDIR is a scratch one: a run's start sweeps the temp dir. */
const runOnce = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const tmp = yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix: "scenario-runner-tmp-" }))
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [yield* fixture, "--fork", FORK, ...args], { stdin: "ignore", env: { TMPDIR: tmp }, extendEnv: true, forceKillAfter: "3 seconds" }))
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
      // A run stopped before any scenario (here a bad range; the disk floor and a compile running elsewhere stop it the
      // same way) says why, not only exit 2.
      const stopped = yield* runOnce(["--run", `${dir}/run3`, "--changed", "nope"])
      expect([stopped.code, stopped.said]).toEqual([2, "scenarios: stopped at changed: --changed takes <base>..<head>, not nope\n"])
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
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [yield* fixture, "--fork", FORK, "--run", `${dir}/run`, "--only", "hang"], { stdin: "ignore", env: { TMPDIR: dir }, extendEnv: true, forceKillAfter: "3 seconds" }))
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

  // The root's rules are its agent section (mods/orchestrate/orchestrator.md, written into agents.json), not a skill:
  // a scratch server whose home links the owner's ~/.claude/skills/orchestrate read the owner's dotfiles, and that dir
  // has no SKILL.md there, so the skill was never listed (orchestrate-latency, 2026-12-08). Nothing under scenarios/
  // names the owner's skill folder: the runner links none, and no kept scenario asks for one.
  it.live.layer(BunServices.layer)("neither the runner nor a kept scenario reads the owner's skill folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const roots = yield* Effect.forEach(["runner", "kept"], (name) => path.fromFileUrl(new URL(`../scenarios/${name}/`, import.meta.url)), { concurrency: 2 })
      const files = yield* Effect.forEach(roots, (root) => Effect.map(fs.readDirectory(root), (names) => names.filter((name) => name.endsWith(".ts")).map((name) => path.join(root, name))), { concurrency: 2 })
      const linking = yield* Effect.filter(files.flat(), (file) => Effect.map(fs.readFileString(file), (text) => text.includes(".claude/skills")))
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

  // A wait reads again on each sign, and the server logs each read it answers: that line taken as a sign woke the next
  // read, about a thousand in one short wait (ledger-children, 2026-12-31).
  it.effect("output that says only that requests were answered is no sign; any other line is", () => Effect.sync(() => {
    const at = "timestamp=2026-12-31T06:59:03.544Z level=INFO run=374ac92d message="
    const answered = `${at}"Sent HTTP response" http.span=1 role=server http.method=POST http.url=/api/rpc/x/y http.status=400\n`
    expect(onlyAnswers(answered + answered)).toBe(true)
    expect(onlyAnswers(`${answered}${at}"location services booted" role=server\n`)).toBe(false)
    expect(onlyAnswers("server listening on http://127.0.0.1:1\n")).toBe(false)
    expect(onlyAnswers("")).toBe(false)
  }))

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

  // A start plans its ports before anything binds them and lets them go when it ends (server.ts `hold`). The run's
  // register kept every number it ever held, so a later start whose listener the OS handed one back could not start:
  // "port 50606 is held by another start of this run" (retention-no-origin and ledger-retention, 2026-12-07).
  it.live.layer(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))("a start that ended holds no port: the run's register is empty again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-ports-" })
      const ports = yield* Ref.make<ReadonlySet<number>>(new Set())
      const nowhere = { binary: `${root}/none/opencode`, tree: `${root}/none/tree`, bun: `${root}/none/bun`, forkHead: "0".repeat(40), modsHead: "0".repeat(40) }
      // A start fails at its tree (a folder with no config), after it has planned its ports and bound its listeners.
      const one = (n: number) =>
        Effect.gen(function* () {
          const places = placesOf(path, `${root}/server-${n}`, `${root}/logs-${n}`)
          const ended = yield* Effect.exit(Effect.scoped(startServer(nowhere, places, Option.none(), ports, Effect.void)))
          expect(ended._tag).toBe("Failure")
          return [...(yield* Ref.get(ports))]
        })
      expect(yield* one(1)).toEqual([])
      expect(yield* one(2)).toEqual([])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  // The register's law: three jobs take a generated schedule each of starts, restarts and ends at once; no two live
  // starts hold one port, no start is refused the number it planned, and a number a finished start held is free again.
  // The register is loaded when this runs so the file also loads against a runner without it (there the law is red: a
  // finished start's numbers stay held for the whole run).
  it.live.layer(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))("three jobs' generated starts, restarts and ends never plan one port twice, and a finished start's port is free", () =>
    Effect.gen(function* () {
      const runner = yield* Effect.promise(() => import("../scenarios/runner/server.ts"))
      type Step = "start" | "restart" | "end"
      const steps = (seed: number, length: number): ReadonlyArray<Step> => {
        let state = seed
        const next = () => (state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296
        return Array.from({ length }, () => (["start", "restart", "start", "end", "restart"] as const)[Math.floor(next() * 5)] ?? "start")
      }
      interface Held {
        readonly port: number
        /** The start: the run holds its number until this scope closes. */
        readonly start: Scope.Closeable
        /** The listener on that number: a restart closes it and binds the same number again. */
        readonly listener: Scope.Closeable
      }
      const parent = yield* Effect.scope
      const ports = yield* Ref.make<ReadonlySet<number>>(new Set())
      // Which live job holds which number, kept by the law itself, so a number the run gave twice is seen twice over.
      const liveByPort = yield* Ref.make<ReadonlyMap<number, string>>(new Map())
      const heldEver = yield* Ref.make<ReadonlyArray<number>>([])
      const bind = (port: number) =>
        Effect.gen(function* () {
          const listener = yield* Scope.fork(parent)
          yield* runner.listenerAt(port).pipe(Scope.provide(listener))
          return listener
        })
      const release = (live: Held) =>
        Effect.gen(function* () {
          yield* Scope.close(live.listener, Exit.void)
          yield* Scope.close(live.start, Exit.void)
          yield* Ref.update(liveByPort, (held) => {
            const next = new Map(held)
            next.delete(live.port)
            return next
          })
          // The run lets the number go with the start: nothing it holds names it any more.
          expect((yield* Ref.get(ports)).has(live.port)).toBe(false)
        })
      const job = (name: string, script: ReadonlyArray<Step>) =>
        Effect.gen(function* () {
          const mine = yield* Ref.make<Option.Option<Held>>(Option.none())
          yield* Effect.forEach(script, (step) => Effect.gen(function* () {
            const current = yield* Ref.get(mine)
            if (step === "end") {
              yield* Ref.set(mine, Option.none())
              yield* Option.match(current, { onNone: () => Effect.void, onSome: (live) => release(live) })
              return
            }
            if (Option.isSome(current)) {
              // A restart (a start asked for while the server is up): the same number, its listener bound again.
              const live = current.value
              yield* Scope.close(live.listener, Exit.void)
              const listener = yield* bind(live.port)
              yield* Ref.set(mine, Option.some({ ...live, listener }))
              // The restart keeps the number the start planned: the run still holds it, and no other job was given it.
              expect((yield* Ref.get(ports)).has(live.port)).toBe(true)
              return
            }
            // A start plans its number first and binds it after: nothing else in the run holds it in between.
            const start = yield* Scope.fork(parent)
            const port = yield* runner.freePort(ports).pipe(Scope.provide(start))
            expect((yield* Ref.get(liveByPort)).has(port)).toBe(false)
            expect((yield* Ref.get(ports)).has(port)).toBe(true)
            const listener = yield* bind(port)
            yield* Ref.update(liveByPort, (held) => new Map([...held, [port, name]]))
            yield* Ref.update(heldEver, (each) => [...each, port])
            yield* Ref.set(mine, Option.some({ port, start, listener }))
          }), { discard: true })
          const last = yield* Ref.getAndSet(mine, Option.none())
          yield* Option.match(last, { onNone: () => Effect.void, onSome: release })
        })
      yield* Effect.all([job("a", steps(7, 8)), job("b", steps(11, 8)), job("c", steps(13, 8))], { concurrency: 3 })
      // Every job ended: the run holds nothing, and every number a finished start held is free for a start of its own.
      expect([...(yield* Ref.get(ports))]).toEqual([])
      const finished = [...new Set(yield* Ref.get(heldEver))]
      expect(finished.length).toBeGreaterThan(0)
      yield* Effect.scoped(Effect.gen(function* () {
        yield* Effect.forEach(finished, (port) => runner.hold(ports, port), { discard: true })
        expect([...(yield* Ref.get(ports))].sort((one, other) => one - other)).toEqual(finished.sort((one, other) => one - other))
      }))
      expect([...(yield* Ref.get(ports))]).toEqual([])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})
