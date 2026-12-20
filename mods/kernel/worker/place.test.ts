// A placed worker (place.ts): the host runs it over one channel's three streams, the frames unchanged, and a cell's
// own code acts where the worker runs. The far side here is a scratch directory run as another user's home would be:
// a clean environment (ssh carries none of the host's), HOME the far directory, the worker started by `tunnelled`.
import { describe, expect } from "bun:test"
import { Config, Exit, Context, Effect, FileSystem, Layer, Option, Path, Ref, Scope } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { WorkerLost, Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import { type Placed, programName, tunnelled } from "./place.ts"
import * as ProcessWorkers from "./workers.ts"

const SESSION = KernelSessionId.make("ses_placed")
const none: Cell["call"] = () => Effect.fail(new CallFailed({ message: "no tools in this test" }))
const cell = (source: string): Cell => ({ source, tools: [], call: none })

/**
 * A home directory, a far one, and the channel to a worker of `program` in the far one. The far side's environment
 * is clean but for HOME (the far directory) and PATH (bun is found on it).
 */
const sides = (program: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "kernel-place-" }))
    const home = path.join(root, "home")
    const far = path.join(root, "far")
    yield* fs.makeDirectory(home)
    yield* fs.makeDirectory(path.join(far, "kept"), { recursive: true })
    const searched = yield* Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin"))
    const placed: Placed = { argv: ["/usr/bin/env", "-i", `HOME=${far}`, `PATH=${searched}`, "/bin/sh", "-c", tunnelled("bun", program, far)], keptDir: path.join(far, "kept") }
    return { fs, path, home, far, placed }
  })

/** The workers over `config`, in a scope of their own that closes (stopping every worker) when `body` ends. */
const withWorkers = <A, E, R>(config: ProcessWorkers.Config, body: (workers: typeof Workers.Service) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const workers = Context.get(yield* Layer.buildWithScope(ProcessWorkers.layer(config), scope), Workers)
    return yield* Effect.ensuring(body(workers), Scope.close(scope, Exit.void))
  })

const ENGINES = [ProcessWorkers.WORKER, ProcessWorkers.PSYCHO_WORKER]

describe("a placed worker", () => {
  for (const program of ENGINES)
    platformTest(
      `${programName(program)}: a cell's files and environment are the far side's, its bindings kept there`,
      Effect.gen(function* () {
        const { fs, path, home, far, placed } = yield* sides(program)
        // The home's own HOME is not the far side's: what the cell reads is the far side's environment.
        expect(yield* Config.String("HOME").pipe(Config.withDefault(""))).not.toBe(far)
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const place = (_session: KernelSessionId, name: string) => Effect.as(Ref.update(asked, (all) => [...all, name]), Option.some(placed))
        yield* withWorkers({ program, timeoutMs: 20_000, place }, (workers) => Effect.gen(function* () {
          yield* workers.start(SESSION, home)
          const wrote = yield* workers.evaluate(SESSION, cell('import { writeFileSync } from "node:fs"\nwriteFileSync("made-here", "x"); [process.cwd(), process.env.HOME].join("|")'))
          expect(wrote.ok).toBe(true)
          expect(wrote.display).toContain([far, far].join("|"))
          yield* workers.reopen(SESSION)
          // The worker kept the bindings in its own file, on the far side.
          expect(Option.isSome(Option.fromUndefinedOr((yield* workers.snapshot(SESSION)).kept))).toBe(true)
        }))
        expect(yield* Ref.get(asked)).toEqual([programName(program)])
        expect(yield* fs.exists(path.join(far, "made-here"))).toBe(true)
        expect(yield* fs.exists(path.join(home, "made-here"))).toBe(false)
        expect((yield* fs.readDirectory(path.join(far, "kept"))).length).toBeGreaterThan(0)
      }),
      hangGuard("process-fixture"),
    )

  platformTest(
    "the Bun engine's process runs on the far side",
    Effect.gen(function* () {
      const { fs, path, home, far, placed } = yield* sides(ProcessWorkers.WORKER)
      yield* withWorkers({ timeoutMs: 20_000, place: () => Effect.succeed(Option.some(placed)) }, (workers) => Effect.gen(function* () {
        yield* workers.start(SESSION, home)
        const ran = yield* workers.evaluate(SESSION, cell('Bun.spawnSync(["/bin/sh", "-c", "pwd > spawned"]).exitCode'))
        expect(ran.ok).toBe(true)
      }))
      expect((yield* fs.readFileString(path.join(far, "spawned"))).trim()).toBe(far)
      expect(yield* fs.exists(path.join(home, "spawned"))).toBe(false)
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a placer that refuses starts no worker anywhere: the start fails with its words",
    Effect.gen(function* () {
      const { home } = yield* sides(ProcessWorkers.WORKER)
      yield* withWorkers({ timeoutMs: 5_000, place: () => Effect.fail(new WorkerLost({ message: "box: create-failed" })) }, (workers) => Effect.gen(function* () {
        const started = yield* Effect.flip(workers.start(SESSION, home))
        expect(started.message).toBe("box: create-failed")
        expect(yield* workers.alive(SESSION)).toBe(false)
      }))
    }),
    hangGuard("process-fixture"),
  )
})