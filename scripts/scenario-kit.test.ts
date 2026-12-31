// The scenario harness's pieces, each on its own (scenarios/runner/): the isolation proof, a scenario's kept module by
// its name, the no-wait ratchet, log lines past an offset, the first signal of each stop kind, a process's exit by the
// OS's event, `until` reading again only on a change, the release gate, the refusing proxy, and the project's origin
// registered while the server is stopped.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Database } from "bun:sqlite"
import { Context, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, PubSub, Queue, Ref, Scope } from "effect"
import { test } from "bun:test"
import { describe, expect, it } from "effect-bun-test"
import { FetchHttpClient, HttpClient, HttpServer, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hangGuard } from "../tests/hang-guard.ts"
import { until } from "../scenarios/runner/drive.ts"
import { fileOf, namesIn } from "../scenarios/runner/impact.ts"
import { isolationClashes } from "../scenarios/runner/isolation.ts"
import { cpuOf, cpuTimeMs, exitOf, firstSignal, gate, linesSince } from "../scenarios/runner/kit.ts"
import { ScenarioFailed, Scratch } from "../scenarios/runner/scenario.ts"
import { DEFAULT_KNOBS, exec, listener, portOf, refusingProxy } from "../scenarios/runner/server.ts"
import { gitEnv, projectOrigin, REPO } from "../scenarios/kept/project-origin.ts"
import { textAt } from "../mods/orchestrate/ledger-store.ts"
import { ledgerKnowsProjects, ledgerQuery } from "../tests/ledger.ts"
import { countWaits, tightened, verdictOf } from "./no-wait.ts"

const live = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))

/** A Scratch whose only live part is its change signal. */
const scratchWith = (changes: PubSub.PubSub<true>) =>
  Scratch.of({
    dir: "/nonexistent/loop-probe-x/dir",
    root: "/nonexistent/loop-probe-x",
    evidence: "/nonexistent/loop-probe-x/evidence",
    fork: "/nonexistent/loop-probe-x/fork",
    repo: "/nonexistent/loop-probe-x/repo",
    server: Effect.fail(new ScenarioFailed({ step: "server", reason: "none here" })),
    changes,
    another: () => Effect.fail(new ScenarioFailed({ step: "another", reason: "none here" })),
  })

describe("the isolation proof", () => {
  it.effect("apart: no clash; a shared home, store or port is named with the scenarios that shared it", () =>
    Effect.sync(() => {
      const a = { scenario: "a", home: "/h/a", store: "/s/a", ports: [1, 2] }
      const b = { scenario: "b", home: "/h/b", store: "/s/b", ports: [3, 4] }
      expect(isolationClashes([a, b, { ...a, ports: [5] }])).toEqual([])
      expect(isolationClashes([a, { ...b, ports: [2] }])).toEqual(["port 2 shared by a, b"])
      expect(isolationClashes([a, { ...b, home: "/h/a", store: "/s/a" }])).toEqual(["home /h/a shared by a, b", "store /s/a shared by a, b"])
    }),
  )
})

describe("a scenario's kept module", () => {
  it.effect("is the file naming it, a template's fixed parts matched", () =>
    Effect.sync(() => {
      const files = [
        ["scenarios/kept/one.ts", 'export const one = { name: "plugins-load" }'],
        ["scenarios/kept/two.ts", "const make = (seeds: number) => ({ name: `ledger-journal-cap-${seeds}` })"],
      ] as const
      expect(namesIn(files[1][1]).map((matcher) => matcher.test("ledger-journal-cap-11005"))).toEqual([true])
      expect(fileOf(files, "plugins-load")).toEqual(Option.some("scenarios/kept/one.ts"))
      expect(fileOf(files, "ledger-journal-cap-12000")).toEqual(Option.some("scenarios/kept/two.ts"))
      expect(fileOf(files, "nope")).toEqual(Option.none())
    }),
  )
})

describe("the no-wait ratchet", () => {
  it.effect("counts timed waits outside comments; a new one fails, a removed one asks the budget lowered; budgets only fall", () =>
    Effect.sync(() => {
      expect(countWaits("await Bun.sleep(5)\n// Effect.sleep(1)\n * setTimeout(x)\nEffect.repeat({ schedule: Schedule.spaced(\"1 second\") })")).toBe(2)
      expect(verdictOf({ "tests/a.ts": 2 }, { "tests/a.ts": 2 })).toEqual([])
      expect(verdictOf({ "tests/a.ts": 3 }, { "tests/a.ts": 2 })[0]).toContain("a new wait")
      expect(verdictOf({ "tests/a.ts": 1 }, { "tests/a.ts": 2 })[0]).toContain("lower its budget")
      expect(verdictOf({}, { "scenarios/kept/x.ts": 1 }).some((line) => line.includes("take no budget"))).toBe(true)
      expect(tightened({ "tests/a.ts": 1, "tests/b.ts": 9 }, { "tests/a.ts": 2, "tests/b.ts": 3, "tests/c.ts": 4 })).toEqual({ "tests/a.ts": 1, "tests/b.ts": 3 })
    }),
  )
})

describe("the kit's pure parts", () => {
  it.effect("log lines past an offset; each stop kind's first signal", () =>
    Effect.sync(() => {
      const logs = "a hit\nb\nc hit\nd hit"
      expect(linesSince(logs, logs.indexOf("b"), /hit/)).toEqual(["c hit", "d hit"])
      expect((["clean", "TERM", "INT", "KILL", "past-deadline"] as const).map(firstSignal)).toEqual(["TERM", "TERM", "INT", "KILL", "TERM"])
    }),
  )
})

describe("a process's exit", () => {
  it.live.layer(BunServices.layer)("is awaited by the OS's event: a gone pid at once, a live one answered as still running at the bound", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const done = yield* spawner.spawn(ChildProcess.make("/usr/bin/true", [], { stdin: "ignore", forceKillAfter: "1 second" }))
      yield* done.exitCode
      expect(yield* exitOf([done.pid], 5_000)).toEqual([])
      const running = yield* spawner.spawn(ChildProcess.make("/bin/cat", [], { stdin: "pipe", forceKillAfter: "1 second" }))
      expect(yield* exitOf([running.pid], 300)).toEqual([running.pid])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})

describe("until", () => {
  it.live.layer(BunServices.layer)("reads once, then once per change made since its last read, and ends on the change that makes it true", () =>
    Effect.gen(function* () {
      const changes = yield* PubSub.sliding<true>(4)
      const value = yield* Ref.make(0)
      // Each read is handed over as it happens, so a step follows the reader's own read, with no timer.
      const handed = yield* Queue.unbounded<number>()
      const read = Ref.get(value).pipe(Effect.tap((n) => Queue.offer(handed, n)))
      const waiting = yield* Effect.forkChild(until(read, (n) => n >= 3, 30_000).pipe(Effect.provideService(Scratch, scratchWith(changes))))
      const step = (n: number) => Queue.take(handed).pipe(Effect.andThen(Ref.set(value, n)), Effect.andThen(PubSub.publish(changes, true)))
      yield* Effect.forEach([1, 2, 3], step, { discard: true })
      const seen = yield* Fiber.join(waiting)
      expect(seen).toEqual({ held: true, value: 3 })
      // The first read, then one per change: four in all, the last left in the queue.
      expect(yield* Queue.size(handed)).toBe(1)
    }),
    hangGuard("local-fixture"),
  )

  it.live.layer(BunServices.layer)("with no change, reads no more until its bound, then once to decide", () =>
    Effect.gen(function* () {
      const changes = yield* PubSub.sliding<true>(1)
      const reads = yield* Ref.make(0)
      const seen = yield* until(Ref.updateAndGet(reads, (n) => n + 1), () => false, 200).pipe(Effect.provideService(Scratch, scratchWith(changes)))
      expect(seen.held).toBe(false)
      expect(yield* Ref.get(reads)).toBe(2)
    }),
    hangGuard("local-fixture"),
  )
})

describe("the server's CPU time", () => {
  test("reads every form ps says, and nothing of a text that is no time", () => {
    expect(["0:12.34", "102:03.50", "1:02:03", "2-01:00:00", " 0:00.00\n"].map((said) => Option.getOrElse(cpuTimeMs(said), () => -1))).toEqual([12_340, 6_123_500, 3_723_000, 176_400_000, 0])
    expect(Option.isNone(cpuTimeMs(""))).toBe(true)
  })

  it.live.layer(live)("is the work a step makes the process do: a loop that computes spends it, one that waits does not", () =>
    Effect.gen(function* () {
      const server = { pid: Effect.succeed(process.pid) }
      // Computes until the process itself has spent 300 ms more, by its own account: no clock bounds it.
      const spent = () => (process.cpuUsage().user + process.cpuUsage().system) / 1000
      const busy = Effect.sync(() => { const to = spent() + 300; while (spent() < to) Math.sqrt(to) })
      const computed = yield* cpuOf(server, Effect.as(busy, "done"))
      expect(computed.value).toBe("done")
      expect(computed.cpuMs).toBeGreaterThanOrEqual(280)
      // A step that only waits on another process's work: most of a second passes, the CPU is that process's.
      const waited = yield* cpuOf(server, exec("other", process.execPath, ["-e", "const f = process.cpuUsage(); while (process.cpuUsage(f).user < 800_000) Math.sqrt(2)"], { cwd: "/", env: {} }))
      expect(waited.cpuMs).toBeLessThan(500)
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})

describe("the release gate and the refusing proxy", () => {
  it.live.layer(live)("a holder asking before the open is answered by it; one asking after, at once", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const held = yield* gate
      const early = yield* Effect.forkChild(Effect.flatMap(client.get(held.url("t1")), (response) => response.text))
      yield* held.asked("t1")
      expect(early.pollUnsafe()).toBeUndefined()
      yield* held.open("t1")
      expect(yield* Fiber.join(early)).toBe("released")
      expect(yield* Effect.flatMap(client.get(held.url("t1")), (response) => response.text)).toBe("released")
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(live)("stops with its scenario, a holder still waiting on a tag nobody opened", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const scope = yield* Scope.make()
      const held = yield* gate.pipe(Scope.provide(scope))
      const holder = yield* Effect.forkChild(Effect.exit(Effect.flatMap(client.get(held.url("never")), (response) => response.text)))
      yield* held.asked("never")
      // Forked: a close cannot be interrupted, and one that waits on the holder would never end.
      const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void))
      expect(Option.isSome(yield* Fiber.join(closing).pipe(Effect.timeoutOption("10 seconds")))).toBe(true)
      yield* Fiber.join(holder)
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(live)("answers every request 403 and keeps its line, so a provider request is seen and never sent", () =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const proxy = yield* refusingProxy
      const response = yield* client.get(`http://127.0.0.1:${proxy.port}/v1/chat/completions`)
      expect(response.status).toBe(403)
      expect(yield* proxy.seen).toEqual(["GET /v1/chat/completions"])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})

// journal-cap-steps once could not start (verify-1206u run K; again in findings run A-1): its `project-set` and the
// running server's own first open of the fresh scratch store raced, and the binary failed the loser at once with "open
// busy" (SQLITE_BUSY). The registration is made while the server is stopped, so nothing the server does with its store
// can fail it. A fake server here holds its store, locked, for as long as it runs.
if (ledgerKnowsProjects())
  describe("the project's origin", () => {
    it.live.layer(BunServices.layer)("is registered while the server is stopped: a server holding its store cannot fail it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-origin-" })
        const home = `${dir}/home`
        const project = `${dir}/project`
        yield* Effect.forEach([home, project, `${dir}/bin`], (each) => fs.makeDirectory(each, { recursive: true }), { discard: true })
        yield* fs.writeFileString(`${dir}/bin/work`, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
        const env = gitEnv(home)
        yield* exec("git", "git", ["init", "-q", "-b", "main"], { cwd: project, env })
        yield* exec("git", "git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: project, env })
        const store = `${dir}/ledger.db`
        const held = yield* Ref.make(Option.none<Database>())
        const run = Effect.sync(() => {
          const db = new Database(store)
          db.run("BEGIN EXCLUSIVE")
          return db
        }).pipe(Effect.flatMap((db) => Ref.set(held, Option.some(db))))
        const stop = Ref.getAndSet(held, Option.none<Database>()).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (db) =>
                Effect.sync(() => {
                  db.run("ROLLBACK")
                  db.close()
                }),
            }),
          ),
        )
        yield* Effect.acquireRelease(run, () => stop)
        const origin = yield* projectOrigin({
          home,
          project,
          ledgerDir: dir,
          knobs: Effect.succeed(DEFAULT_KNOBS),
          restart: (_knobs, whileStopped = Effect.void) => stop.pipe(Effect.andThen(whileStopped), Effect.andThen(run)),
        })
        yield* stop
        expect(origin).toBe(`${home}/project.git`)
        expect(ledgerQuery(dir, "SELECT key FROM projects").rows.map((row) => Option.getOrElse(textAt(row, 0), () => ""))).toEqual([REPO])
      }).pipe(Effect.scoped),
      hangGuard("local-fixture"),
    )
  })
