// The workers over real processes: a fake `agy acp` (scenarios/fake-agy.ts)
// started in its own process group, the real cell tool server
// (cmd/acp-agent/bridge.ts) it starts, and the real spool between the bridge
// and the workers. The cell, the sessions, the pool and the usage record are
// the memory doubles.
import { describe, expect } from "bun:test"
import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Ref, Schedule, type Schema } from "effect"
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

describe("agy workers over ACP processes", () => {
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
      const used = yield* workers.turn({ model: Option.none(), sessionID: "ses_kid", parent: Option.some("ses_parent"), prompt: "CRASH-ONCE", text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: (reason) => Ref.update(holds, (all) => [...all, reason]) })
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
      yield* workers.turn({ model: Option.none(), sessionID: "ses_kid", parent: Option.some("ses_parent"), prompt: "CRASH", text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Ref.update(holds, (n) => n + 1) })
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
    "a model the caller names reaches agy as session/set_model and shows in the worker's row; one agy does not offer is refused with the list it offers",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const path = yield* Path.Path
      const log = path.join(dir, "fake-agy.log")
      const { workers, seen } = yield* instance(paths, Option.none(), { FAKE_AGY_LOG: log })
      yield* Ref.set(seen.lane, dir)
      yield* workers.turn({ model: Option.some("gemini-4-neon-high"), sessionID: "ses_kid", parent: Option.some("ses_parent"), prompt: "1 + 1", text: () => Effect.void, hold: () => Effect.void })
      const lines = readFakeAgyLog(yield* (yield* FileSystem.FileSystem).readFileString(log))
      expect(lines.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.setModel)))).toEqual(["gemini-4-neon-high"])
      expect(lines.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.tokens)))).toEqual(["file"])
      expect((yield* workers.list("ses_parent")).map((row) => row.model)).toEqual(["gemini-4-neon-high"])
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
        workers.turn({ model: Option.none(), sessionID: "ses_kid", parent: Option.some("ses_parent"), prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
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
      const start = { parent: "ses_parent", description: "worker t r1", cwd: Option.some(dir), model: Option.none<string>() }
      const runs = [1, 2, 3, 4, 5]
      for (const run of runs) {
        const started = yield* workers.start({ ...start, prompt: `${run} + ${run}` })
        yield* until(Effect.map(Ref.get(seen.deliveries), (all) => all.length === run))
        expect((yield* Ref.get(seen.deliveries)).at(-1)?.text).toBe(`cell said: ${started.sessionID} ran ${run} + ${run}`)
      }
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a worker's cell call reaches the cell through the tool server, its answer and usage come back, and a stop leaves no process",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const { workers, seen } = yield* instance(paths)
      const start = { parent: "ses_parent", description: "worker t r1", cwd: Option.some(dir), model: Option.none<string>() }

      const first = yield* workers.start({ ...start, prompt: "1 + 1" })
      expect(first.status).toBe("running")
      yield* until(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
      const [delivery] = yield* Ref.get(seen.deliveries)
      expect(delivery?.state).toBe("completed")
      expect(delivery?.text).toBe(`cell said: ${first.sessionID} ran 1 + 1`)
      const [turn] = yield* Ref.get(seen.turns)
      expect([turn?.model, turn?.tokens.input, turn?.tokens.output]).toEqual(["gemini-fake", 2000, 100])
      expect((yield* Ref.get(seen.quota)).tier).toBe("Free")
      expect(yield* workers.lines).toContain("agy (Free)  1 turns · in 2k · out 100 · cache 2k counted")
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))

      const second = yield* workers.start({ ...start, prompt: "HANG" })
      yield* until(Effect.map(workers.list("ses_parent"), (rows) => rows.some((row) => row.sessionID === second.sessionID && row.note === "working on main")))
      expect((yield* processesWith(dir)).length).toBeGreaterThanOrEqual(2)
      expect((yield* Ref.get(seen.groups)).length).toBe(1)
      expect(yield* workers.stop("ses_parent", second.sessionID)).toContain("Stopped")
      yield* until(Effect.map(processesWith(dir), (pids) => pids.length === 0))
      expect((yield* Ref.get(seen.deliveries)).map((sent) => sent.state)).toEqual(["completed", "cancelled"])
      expect(yield* Ref.get(seen.groups)).toEqual([])
    }),
    hangGuard("process-fixture"),
  )
})
