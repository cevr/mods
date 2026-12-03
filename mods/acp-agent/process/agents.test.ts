// The workers over real processes: a fake `agy acp` (scenarios/fake-agy.ts)
// started in its own process group, the real cell tool server
// (cmd/acp-agent/bridge.ts) it starts, and the real spool between the bridge
// and the workers. The cell, the sessions, the pool and the usage record are
// the memory doubles.
import { describe, expect } from "bun:test"
import { Context, Duration, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Ref, Schedule, type Schema, Scope } from "effect"
import { processes } from "@dotfiles/opencode-wake/process/handle-processes"
import { SELF } from "@dotfiles/opencode-wake/process/supervise"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { readFakeAgyLog } from "../../../scenarios/fake-agy-log.ts"
import { writeHome } from "../filesystem/home.ts"
import * as FilesystemLogins from "../filesystem/logins.ts"
import { around, makeSeen } from "../memory/doubles.ts"
import * as Model from "../model.ts"
import * as OpenCodeGroups from "../opencode/groups.ts"
import { Groups, Spool } from "../service.ts"
import * as ProcessAgents from "./agents.ts"
import * as ProcessCli from "./cli.ts"
import * as ProcessSpool from "./spool.ts"

/** Look at `ready` every 50 ms until it holds, for up to 20 s. */
const until = <R>(ready: Effect.Effect<boolean, never, R>) =>
  ready.pipe(
    Effect.flatMap((held) => Effect.when(Effect.fail("pending"), Effect.succeed(!held))),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(50)), times: 400 }),
    Effect.orDie,
  )

/** The pids of the processes whose command line holds `marker`. */
const processesWith = (marker: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const found = yield* spawner.string(ChildProcess.make("pgrep", ["-f", marker], { forceKillAfter: "5 seconds" })).pipe(Effect.orElseSucceed(() => ""))
    return found.split("\n").filter((line) => line.trim() !== "")
  })

/** A scratch folder with one signed-in login (the fake agy keeps its sign-in as a marker in the login's agy dir, as agy does). */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-agent-" })
  const bridge = yield* path.fromFileUrl(new URL("../../../cmd/acp-agent/bridge.ts", import.meta.url))
  const paths = { spool: path.join(dir, "spool"), bridge, logins: path.join(dir, "logins"), usage: path.join(dir, "usage") }
  yield* fs.makeDirectory(path.join(paths.logins, "main", ".gemini", "antigravity-cli"), { recursive: true })
  yield* fs.writeFileString(path.join(paths.logins, "main", ".gemini", "antigravity-cli", "fake-agy-signed-in"), "")
  return { dir, paths }
})

/** One instance of the plugin's workers on `paths`, serving its spool, as the server loads one per folder. */
const instance = (paths: { readonly spool: string; readonly bridge: string; readonly logins: string; readonly usage: string }, groups: Option.Option<Layer.Layer<Groups>> = Option.none(), env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
    const seen = yield* makeSeen
    const agents = ProcessAgents.layer({ argv: ["bun", fake], prepare: (geminiDir) => Effect.orDie(writeHome(paths, geminiDir, "bun", "You are a test worker.")), env })
    // The groups the plugin keeps beyond its life (opencode/groups.ts), when given; else the doubles'.
    const grouped = Option.match(groups, { onNone: () => agents, onSome: (kept) => Layer.provide(agents, kept) })
    const externals = Layer.mergeAll(grouped, ProcessSpool.layer(paths.spool)).pipe(
      Layer.provideMerge(around(seen)),
    )
    const services = yield* Layer.build(Layer.provideMerge(Model.layer({ place: KNOWLTON, restartBackoff: [20, 20, 20] }), Layer.merge(externals, FilesystemLogins.layer(paths.logins))))
    const workers = Context.get(services, Model.Workers)
    yield* Context.get(services, Spool).serve(workers.owns, workers.answer)
    return { workers, seen }
  })

/** The plugin's storage, which every instance on the host shares, in a Ref. */
const sharedStorage = Effect.gen(function* () {
  const kept = yield* Ref.make(new Map<string, Schema.Json>())
  return {
    set: (key: string, value: Schema.Json) => Ref.update(kept, (map) => new Map(map).set(key, value)),
    remove: (key: string) => Ref.update(kept, (map) => new Map([...map].filter(([name]) => name !== key))),
    scan: (options: { readonly prefix: string }) =>
      Effect.map(Ref.get(kept), (map) => ({ entries: [...map].flatMap(([key, value]) => Option.toArray(Option.liftPredicate({ key, value }, (entry) => entry.key.startsWith(options.prefix)))) })),
  }
})

/** Whether process `pid` still runs (`kill -0`). */
const alive = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return Number(yield* spawner.exitCode(ChildProcess.make("kill", ["-0", String(pid)], { stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" })).pipe(Effect.orElseSucceed(() => 1))) === 0
  })

/** Whether process `pid` is gone within a second, looked at every 50 ms. */
const goneWithinASecond = (pid: number) =>
  alive(pid).pipe(
    Effect.flatMap((up) => Effect.when(Effect.fail("still running"), Effect.succeed(up))),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(50)), times: 20 }),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

/**
 * The workers in a scope of their own, as the plugin's: the real agy command line (cli.ts) on a fake agy whose usage
 * read hangs and logs its pid to `log`; the rest the doubles. The start's usage reads, and its pid.
 */
const hungRead = (paths: { readonly spool: string; readonly bridge: string; readonly logins: string; readonly usage: string }, log: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
    const seen = yield* makeSeen
    const cli = ProcessCli.layer(["env", `FAKE_AGY_LOG=${log}`, "FAKE_AGY_USAGE_HANGS=1", "bun", fake])
    const scope = yield* Scope.make()
    const agents = ProcessAgents.layer({ argv: ["bun", fake], prepare: (geminiDir) => Effect.orDie(writeHome(paths, geminiDir, "bun", "You are a test worker.")), env: {} })
    const services = yield* Layer.buildWithScope(Layer.provideMerge(Model.layer({ place: KNOWLTON }), Layer.mergeAll(Layer.provideMerge(agents, around(seen)), cli, FilesystemLogins.layer(paths.logins))), scope)
    const workers = Context.get(services, Model.Workers)
    const pid = Effect.map(
      until(Effect.map(fs.readFileString(log).pipe(Effect.orElseSucceed(() => "")), (text) => readFakeAgyLog(text).some((line) => line.argv?.[0] === "usage"))),
      () => 0,
    ).pipe(Effect.andThen(Effect.map(fs.readFileString(log).pipe(Effect.orDie), (text) => readFakeAgyLog(text).flatMap((line) => Option.toArray(Option.filter(Option.fromUndefinedOr(line.pid), () => line.argv?.[0] === "usage")))[0] ?? 0)))
    return { workers, scope, pid }
  })

/** Whether process `pid` is gone within `seconds`, looked at every 50 ms. */
const goneWithin = (pid: number, seconds: number) =>
  alive(pid).pipe(
    Effect.flatMap((up) => Effect.when(Effect.fail("still running"), Effect.succeed(up))),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(50)), times: seconds * 20 }),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

/** How the stand-in server (scenarios/agy-host.ts) is ended, and the teardown it runs on SIGTERM. */
const ENDINGS = [
  // `opencode service stop` (client/src/effect/service.ts `terminate`): SIGTERM, up to 5 s for the process to go,
  // then SIGKILL; the server's teardown has not reached the plugin's scope by then.
  { name: "a service stop (SIGTERM, then SIGKILL at 5 s while its teardown has not reached the plugin)", mode: "stuck", deadline: 0, signals: ["SIGTERM", "SIGKILL"] },
  // `opencode service restart`: the same SIGTERM, with a teardown that closes the plugin's scope.
  { name: "a service restart (SIGTERM, its teardown closing the plugin's scope)", mode: "teardown", deadline: 0, signals: ["SIGTERM"] },
  // SIGTERM alone, its teardown held until the server's shutdown deadline exits the process.
  { name: "a SIGTERM whose teardown is held until the shutdown deadline exits", mode: "stuck", deadline: 1000, signals: ["SIGTERM"] },
  { name: "a SIGKILL", mode: "stuck", deadline: 0, signals: ["SIGKILL"] },
] as const

/**
 * The stand-in server on a fresh scratch, with one hung usage read begun by a start's admit and one by a child's turn;
 * its pid and the two reads' pids.
 */
const hostWithHungReads = (mode: string, deadline: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-agent-host-" })
    const log = path.join(dir, "agy.log")
    const host = yield* path.fromFileUrl(new URL("../../../scenarios/agy-host.ts", import.meta.url))
    const env = { AGY_HOST_LOGINS: path.join(dir, "logins"), AGY_HOST_USAGE: path.join(dir, "usage"), AGY_HOST_LOG: log, AGY_HOST_MODE: mode, AGY_HOST_DEADLINE_MS: String(deadline) }
    const server = yield* spawner.spawn(ChildProcess.make("bun", [host], { env, extendEnv: true, stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" }))
    const reads = Effect.map(fs.readFileString(log).pipe(Effect.orElseSucceed(() => "")), (text) =>
      readFakeAgyLog(text).flatMap((line) => Option.toArray(Option.filter(Option.fromUndefinedOr(line.pid), () => line.argv?.[0] === "usage"))),
    )
    yield* until(Effect.map(reads, (pids) => pids.length >= 2))
    return { server: Number(server.pid), reads: yield* reads, log }
  })

/** Whether no process whose command line holds `marker` is left within 5 s, looked at every 50 ms. */
const noneWithin5s = (marker: string) =>
  processesWith(marker).pipe(
    Effect.flatMap((left) => Effect.when(Effect.fail("still running"), Effect.succeed(left.length > 0))),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(50)), times: 100 }),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

describe("agy workers over ACP processes", () => {
  for (const ending of ENDINGS)
    platformTest(
      `the server's hung usage reads, one begun by a start's admit and one by a child's turn, are gone within 5 s of ${ending.name}`,
      Effect.gen(function* () {
        const { server, reads, log } = yield* hostWithHungReads(ending.mode, ending.deadline)
        expect(reads.length).toBe(2)
        for (const pid of reads) expect(yield* alive(pid)).toBe(true)
        for (const signal of ending.signals) {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          yield* spawner.exitCode(ChildProcess.make("kill", [`-${signal}`, String(server)], { forceKillAfter: "1 second" })).pipe(Effect.ignore)
          yield* goneWithin(server, 5)
        }
        expect(yield* goneWithin(server, 5)).toBe(true)
        // Every process of each read (its shell, its watch, agy) carries the fake's log path on its command line.
        expect(yield* noneWithin5s(log)).toBe(true)
        for (const pid of reads) expect(yield* alive(pid)).toBe(false)
      }),
      hangGuard("process-fixture"),
    )

  platformTest(
    "a usage read a start began on an agy that hangs ends with the plugin's scope, while the start still waits on it, whatever fiber the start came on",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const path = yield* Path.Path
      const { workers, scope, pid } = yield* hungRead(paths, path.join(dir, "agy.log"))
      // The host (or another plugin's cell) asks on a fiber of its own, which the plugin does not own: here one that cannot
      // be interrupted.
      yield* Effect.forkDetach(Effect.uninterruptible(workers.admit("ses_start")))
      const read = yield* pid
      expect(yield* alive(read)).toBe(true)
      yield* Effect.forkDetach(Scope.close(scope, Exit.void))
      // Gone within a second of the close: the process itself, not a flag.
      expect(yield* goneWithinASecond(read)).toBe(true)
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a usage read a child's turn began (the host runs the turn before it asks the admit) ends with the plugin's scope, whatever fiber the host runs the turn on",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const path = yield* Path.Path
      const { workers, scope, pid } = yield* hungRead(paths, path.join(dir, "agy.log"))
      // The host's runner owns the turn's fiber, not the plugin: here one that cannot be interrupted.
      yield* Effect.forkDetach(Effect.uninterruptible(workers.turn({ model: Option.none(), sessionID: "ses_start", prompt: "hi", text: () => Effect.void, hold: () => Effect.never })))
      const read = yield* pid
      expect(yield* alive(read)).toBe(true)
      yield* Effect.forkDetach(Scope.close(scope, Exit.void))
      expect(yield* goneWithinASecond(read)).toBe(true)
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a usage read left running past the start's bound ends with the plugin's scope",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const path = yield* Path.Path
      const { workers, scope, pid } = yield* hungRead(paths, path.join(dir, "agy.log"))
      expect(yield* Effect.uninterruptible(workers.admit("ses_start"))).toEqual(Option.none())
      const read = yield* pid
      expect(yield* alive(read)).toBe(true)
      yield* Effect.forkDetach(Scope.close(scope, Exit.void))
      expect(yield* goneWithinASecond(read)).toBe(true)
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "agy that exits mid-turn is started again on the same conversation: the turn completes with one normal reply and no error",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const path = yield* Path.Path
      const log = path.join(dir, "fake-agy.log")
      const { workers, seen } = yield* instance(paths, Option.none(), { FAKE_AGY_LOG: log })
      yield* Ref.set(seen.lane, dir)
      const written = yield* Ref.make<ReadonlyArray<string>>([])
      const holds = yield* Ref.make<ReadonlyArray<string>>([])
      const used = yield* workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt: "CRASH-ONCE", text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: (reason) => Ref.update(holds, (all) => [...all, reason]) })
      expect(used.tokens.output).toBe(100)
      expect(yield* Ref.get(written)).toEqual(["cell said: ses_kid ran CRASH-ONCE"])
      const held = yield* Ref.get(holds)
      expect(held.length).toBe(1)
      expect(held[0]).toContain("agy exited mid-turn (agy exited (exit code 1); its last stderr lines: fake agy: the model stream broke | fake agy: out of memory)")
      // The second agy loaded the conversation the first one had.
      const lines = readFakeAgyLog(yield* (yield* FileSystem.FileSystem).readFileString(log))
      expect(lines.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.load)))).toHaveLength(1)
      yield* workers.release("ses_kid")
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "agy that ends three restarts in a row without progress ends the turn with one hand-back naming its exit status and last stderr lines",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const { workers, seen } = yield* instance(paths)
      yield* Ref.set(seen.lane, dir)
      const written = yield* Ref.make<ReadonlyArray<string>>([])
      const holds = yield* Ref.make(0)
      yield* workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt: "CRASH", text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Ref.update(holds, (n) => n + 1) })
      expect(yield* Ref.get(holds)).toBe(3)
      const said = yield* Ref.get(written)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain("agy stopped 4 times in a row without progress")
      expect(said[0]).toContain("agy exited (exit code 1); its last stderr lines: fake agy: the model stream broke | fake agy: out of memory")
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a model the caller names reaches agy as session/set_model and is the model its turn is counted on; one agy does not offer is refused with the list it offers",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const path = yield* Path.Path
      const log = path.join(dir, "fake-agy.log")
      const { workers, seen } = yield* instance(paths, Option.none(), { FAKE_AGY_LOG: log })
      yield* Ref.set(seen.lane, dir)
      yield* workers.turn({ model: Option.some("gemini-4-neon-high"), sessionID: "ses_kid", prompt: "1 + 1", text: () => Effect.void, hold: () => Effect.void })
      const lines = readFakeAgyLog(yield* (yield* FileSystem.FileSystem).readFileString(log))
      expect(lines.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.setModel)))).toEqual(["gemini-4-neon-high"])
      expect(lines.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.tokens)))).toEqual(["file"])
      expect((yield* Ref.get(seen.turns)).map((turn) => turn.model)).toEqual(["gemini-4-neon-high"])
      const refused = yield* workers.checkModel(Option.some("gemini-9-nope")).pipe(Effect.flip)
      expect(refused.message).toBe('agy offers no model "gemini-9-nope". It offers: gemini-fake, gemini-4-neon-high, gemini-4-hydrogen-high.')
      yield* workers.release("ses_kid")
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "another instance of the plugin that loads (reaping what a dead server left) and closes leaves a running worker alone: its agy lives and its cell answers",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const groups = OpenCodeGroups.layer(yield* sharedStorage, processes, SELF)
      const { workers, seen } = yield* instance(paths, Option.some(groups))
      yield* Ref.set(seen.lane, dir)
      const written = yield* Ref.make<ReadonlyArray<string>>([])
      const turn = (prompt: string) =>
        workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
      yield* turn("1 + 1")
      const running = yield* processesWith(dir)
      expect(running.length).toBeGreaterThanOrEqual(2)
      // A new project's location loads the plugin in the same server: its load reaps, then it closes.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* instance(paths, Option.some(groups))
          yield* Context.get(yield* Layer.build(groups), Groups).reap
        }),
      )
      expect(yield* processesWith(dir)).toEqual(running)
      yield* turn("2 + 2")
      expect(yield* Ref.get(written)).toEqual(["cell said: ses_kid ran 1 + 1", "cell said: ses_kid ran 2 + 2"])
    }),
    hangGuard("process-fixture"),
  )


  platformTest(
    "with two instances on one spool, a worker's cell answer reaches it from the instance that runs it, every time",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      // The idle instance serves first, so it sees every call as soon as the owner does.
      yield* instance(paths)
      const { workers, seen } = yield* instance(paths)
      yield* Ref.set(seen.lane, dir)
      const runs = [1, 2, 3, 4, 5]
      for (const run of runs) {
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        yield* workers.turn({ model: Option.none(), sessionID: `ses_kid${run}`, prompt: `${run} + ${run}`, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
        expect(yield* Ref.get(written)).toEqual([`cell said: ses_kid${run} ran ${run} + ${run}`])
        yield* workers.release(`ses_kid${run}`)
      }
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a worker's cell call reaches the cell through the tool server, its answer and usage come back, and a stopped turn leaves no process",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const { workers, seen } = yield* instance(paths)
      yield* Ref.set(seen.lane, dir)
      const written = yield* Ref.make<ReadonlyArray<string>>([])
      const turn = (sessionID: string, prompt: string) =>
        workers.turn({ model: Option.none(), sessionID, prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })

      yield* turn("ses_kid1", "1 + 1")
      expect(yield* Ref.get(written)).toEqual(["cell said: ses_kid1 ran 1 + 1"])
      const [counted] = yield* Ref.get(seen.turns)
      expect([counted?.model, counted?.tokens.input, counted?.tokens.output]).toEqual(["gemini-fake", 2000, 100])
      expect((yield* Ref.get(seen.quota)).tier).toBe("Free")
      expect(yield* workers.lines).toContain("agy (Free)  1 turns · in 2k · out 100 · cache 2k counted")
      yield* workers.release("ses_kid1")
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))

      // A turn that hangs, stopped: its agy and tool server end with it.
      const second = yield* Effect.forkChild(turn("ses_kid2", "HANG"))
      // Its agy and the tool server agy starts for its conversation.
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length >= 2))
      expect((yield* Ref.get(seen.groups)).length).toBe(1)
      yield* Fiber.interrupt(second)
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))
      expect(yield* Ref.get(seen.groups)).toEqual([])
    }),
    hangGuard("process-fixture"),
  )
})
