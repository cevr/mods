// The workers over real processes: a fake `agy acp` (scenarios/fake-agy.ts)
// started in its own process group, the real cell tool server
// (cmd/acp-agent/bridge.ts) it starts, and the real spool between the bridge
// and the workers. The cell, the sessions, the pool and the usage record are
// the memory doubles.
import { describe, expect } from "bun:test"
import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Ref, Schedule } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { writeHome } from "../filesystem/home.ts"
import * as FilesystemLogins from "../filesystem/logins.ts"
import { around, makeSeen } from "../memory/doubles.ts"
import * as Model from "../model.ts"
import { Spool } from "../service.ts"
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
  const paths = { spool: path.join(dir, "spool"), bridge, logins: path.join(dir, "logins") }
  yield* fs.makeDirectory(path.join(paths.logins, "main", ".gemini", "antigravity-cli"), { recursive: true })
  yield* fs.writeFileString(path.join(paths.logins, "main", ".gemini", "antigravity-cli", "fake-agy-signed-in"), "")
  return { dir, paths }
})

/** One instance of the plugin's workers on `paths`, serving its spool, as the server loads one per folder. */
const instance = (paths: { readonly spool: string; readonly bridge: string; readonly logins: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
    const seen = yield* makeSeen
    const externals = Layer.mergeAll(ProcessAgents.layer({ argv: ["bun", fake], prepare: (geminiDir) => Effect.orDie(writeHome(paths, geminiDir, "bun", "You are a test worker.")), env: {} }), ProcessSpool.layer(paths.spool)).pipe(
      Layer.provideMerge(around(seen)),
    )
    const services = yield* Layer.build(Layer.provideMerge(Model.layer(), Layer.merge(externals, FilesystemLogins.layer(paths.logins))))
    const workers = Context.get(services, Model.Workers)
    yield* Context.get(services, Spool).serve(workers.owns, workers.answer)
    return { workers, seen }
  })

describe("agy workers over ACP processes", () => {
  platformTest(
    "with two instances on one spool, a worker's cell answer reaches it from the instance that runs it, every time",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      // The idle instance serves first, so it sees every call as soon as the owner does.
      yield* instance(paths)
      const { workers, seen } = yield* instance(paths)
      const start = { parent: "ses_parent", description: "worker t r1", cwd: Option.some(dir) }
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
      const start = { parent: "ses_parent", description: "worker t r1", cwd: Option.some(dir) }

      const first = yield* workers.start({ ...start, prompt: "1 + 1" })
      expect(first.status).toBe("running")
      yield* until(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
      const [delivery] = yield* Ref.get(seen.deliveries)
      expect(delivery?.state).toBe("completed")
      expect(delivery?.text).toBe(`cell said: ${first.sessionID} ran 1 + 1`)
      const [turn] = yield* Ref.get(seen.turns)
      expect([turn?.model, turn?.tokens.input, turn?.tokens.output]).toEqual(["fake-model", 2000, 100])
      expect((yield* Ref.get(seen.quota)).tier).toBe("Free")
      expect(yield* workers.lines).toContain("agy (Free)  1 turns · in 2k · out 100 · cache 0 counted")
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
