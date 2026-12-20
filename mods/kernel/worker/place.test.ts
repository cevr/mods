// A placed worker (place.ts): the host runs it over one channel's three streams, the frames unchanged, and a cell's
// own code acts where the worker runs. The far side here is a scratch directory run as another user's home would be:
// a clean environment (ssh carries none of the host's), HOME the far directory, the worker started by `tunnelled`.
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer, Option } from "effect"
import { WorkerLost, Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import { type Placed, programName, tunnelled } from "./place.ts"
import * as ProcessWorkers from "./workers.ts"

const SESSION = KernelSessionId.make("ses_placed")
const none: Cell["call"] = () => Effect.fail(new CallFailed({ message: "no tools in this test" }))
const cell = (source: string): Cell => ({ source, tools: [], call: none })

/** A home directory, a far one, and the channel to a worker of `program` in the far one. */
const sides = (program: string) => {
  const root = mkdtempSync(join(tmpdir(), "kernel-place-"))
  const home = join(root, "home")
  const far = join(root, "far")
  mkdirSync(home)
  mkdirSync(join(far, "kept"), { recursive: true })
  const placed: Placed = {
    argv: ["/usr/bin/env", "-i", `HOME=${far}`, `PATH=${process.env.PATH ?? "/usr/bin:/bin"}`, "/bin/sh", "-c", tunnelled(process.execPath, program, far)],
    keptDir: join(far, "kept"),
  }
  return { root, home, far, placed }
}

const ENGINES = [ProcessWorkers.WORKER, ProcessWorkers.PSYCHO_WORKER]

describe("a placed worker", () => {
  for (const program of ENGINES)
    test(`${programName(program)}: a cell's files and environment are the far side's, its bindings kept there`, () => {
      const { root, home, far, placed } = sides(program)
      const asked: Array<string> = []
      const place = (_session: KernelSessionId, name: string) => Effect.sync(() => (asked.push(name), Option.some(placed)))
      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const workers = yield* Workers
            yield* workers.start(SESSION, home)
            const wrote = yield* workers.evaluate(SESSION, cell(`import { writeFileSync } from "node:fs"\nwriteFileSync("made-here", "x"); [process.cwd(), process.env.HOME, process.env.PLACED_HOME_ONLY ?? "absent"].join("|")`))
            expect(wrote.ok).toBe(true)
            expect(wrote.display).toContain([far, far, "absent"].join("|"))
            yield* workers.reopen(SESSION)
            const taken = yield* workers.snapshot(SESSION)
            // The worker kept the bindings in its own file, on the far side.
            expect(taken.kept !== undefined).toBe(true)
          }),
        ).pipe(Effect.provide(Layer.fresh(ProcessWorkers.layer({ program, timeoutMs: 20_000, place })))),
      ).finally(() => {
        try {
          expect(asked).toEqual([programName(program)])
          expect(existsSync(join(far, "made-here"))).toBe(true)
          expect(existsSync(join(home, "made-here"))).toBe(false)
          expect(readdirSync(join(far, "kept")).length).toBeGreaterThan(0)
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      })
    }, 30_000)

  test("the Bun engine's process runs on the far side", () => {
    const { root, home, far, placed } = sides(ProcessWorkers.WORKER)
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const workers = yield* Workers
          yield* workers.start(SESSION, home)
          const ran = yield* workers.evaluate(SESSION, cell(`Bun.spawnSync(["/bin/sh", "-c", "pwd > spawned"]).exitCode`))
          expect(ran.ok).toBe(true)
        }),
      ).pipe(Effect.provide(Layer.fresh(ProcessWorkers.layer({ timeoutMs: 20_000, place: () => Effect.succeed(Option.some(placed)) })))),
    ).finally(() => {
      try {
        expect(readFileSync(join(far, "spawned"), "utf8").trim()).toBe(far)
        expect(existsSync(join(home, "spawned"))).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }, 30_000)

  test("a placer that refuses starts no worker anywhere: the start fails with its words", () => {
    const { root, home } = sides(ProcessWorkers.WORKER)
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const workers = yield* Workers
          const started = yield* Effect.flip(workers.start(SESSION, home))
          expect(started.message).toBe("box: create-failed")
          expect(yield* workers.alive(SESSION)).toBe(false)
        }),
      ).pipe(Effect.provide(Layer.fresh(ProcessWorkers.layer({ timeoutMs: 5_000, place: () => Effect.fail(new WorkerLost({ message: "box: create-failed" })) })))),
    ).finally(() => rmSync(root, { recursive: true, force: true }))
  })
})
