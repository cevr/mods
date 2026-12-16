// The session's bindings in its worker's own file (kept.ts): what a snapshot writes, what a new worker restores, and
// that a worker the next one took the file over from writes nothing more. The workers run live, each test in a
// scratch directory of its own.
import { BunServices } from "@effect/platform-bun"
import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, FileSystem, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import type { Listing } from "../frame.ts"
import { MAX_BINDING_BYTES } from "../limits.ts"
import { Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import { keptFile, openKept } from "./kept.ts"
import * as ProcessWorkers from "./workers.ts"
import { conformTo } from "../../../tests/spec-trace.ts"

const session = KernelSessionId.make("ses_kept")
const none: Cell["call"] = () => Effect.fail(new CallFailed({ message: "no tools in this test" }))
const cell = (source: string, tools: ReadonlyArray<Listing> = []): Cell => ({ source, tools, call: none })
const MiB = 1024 * 1024

/** A scratch directory of the test's own, removed when it ends. */
const scratch = FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "kernel-kept-" })))

const ENGINES = [
  // Bun stores each binding on its own: a cell that changes one small binding writes only it, one that changes none nothing.
  { name: "bun", program: ProcessWorkers.WORKER, changedAtMost: 1024, unchangedAtMost: 0, grownAtMost: 0 },
  // psychoscript saves the session whole, in one binding of at most MAX_BINDING_BYTES, whose bytes differ from save to
  // save (its run state is in them): every cell writes that one binding, in the worker, and it grows by a few KiB.
  { name: "psychoscript", program: ProcessWorkers.PSYCHO_WORKER, changedAtMost: MAX_BINDING_BYTES, unchangedAtMost: MAX_BINDING_BYTES, grownAtMost: 64 * 1024 },
] as const

for (const engine of ENGINES)
  describe(`on ${engine.name}, a session's own file of bindings`, () => {
    const workersIn = (dir: string) =>
      Layer.build(ProcessWorkers.layer({ program: engine.program, timeoutMs: 20_000, keptDir: dir })).pipe(Effect.map((context) => Context.get(context, Workers)))

    it.scopedLive.layer(BunServices.layer)(
      "stores what a cell bound, writes nothing for a cell that changes nothing and only the change for one that does, and comes back whole in a new worker",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch
          const workers = yield* workersIn(dir)
          yield* workers.start(session, dir)
          // A fresh file holds no snapshot yet: the store's entry is restored instead.
          expect(yield* workers.reopen(session)).toEqual(Option.none())
          yield* workers.evaluate(session, cell(`var big = "b".padEnd(${4 * MiB}, "x"); var small = 1`))
          const first = yield* workers.snapshot(session)
          expect(first.bindings).toEqual([])
          expect(first.kept?.written).toBeGreaterThan(4 * MiB)
          expect(first.kept?.held).toBe(first.kept?.written)

          yield* workers.evaluate(session, cell("1 + 1"))
          const unchanged = yield* workers.snapshot(session)
          expect(unchanged.kept?.written).toBeLessThanOrEqual(engine.unchangedAtMost)
          expect(Math.abs((unchanged.kept?.held ?? 0) - (first.kept?.held ?? 0))).toBeLessThanOrEqual(engine.grownAtMost)

          yield* workers.evaluate(session, cell("small = 2"))
          const changed = yield* workers.snapshot(session)
          expect(changed.kept?.written).toBeGreaterThan(0)
          expect(changed.kept?.written).toBeLessThanOrEqual(engine.changedAtMost)
          // psychoscript's session is carried by its first binding by name, which is `big` here too.
          expect(changed.kept?.largest[0]?.name).toBe("big")

          yield* workers.stop(session)
          yield* workers.start(session, dir)
          const reopened = yield* workers.reopen(session)
          expect(Option.map(reopened, (each) => [...each.restored].sort())).toEqual(Option.some(["big", "small"]))
          expect((yield* workers.evaluate(session, cell("big.length + small"))).display).toBe(String(4 * MiB + 2))
        }),
      60_000,
    )
  })

/** The rows the file at `path` holds now, by name, read without taking it over: the trace's `file`. */
const rowsOf = (path: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Database(path, { readonly: true })),
    (db) => Effect.sync(() => db.query<{ name: string; value: string }, []>("SELECT name, value FROM binding").all()),
    (db) => Effect.sync(() => db.close()),
  ).pipe(Effect.map((rows) => ({ a: 0, b: 0, ...Object.fromEntries(rows.map((row) => [row.name, Number(row.value)])) })))

describe("a session's own file of bindings, taken over", () => {
  it.scopedLive.layer(BunServices.layer)("refuses every write of the worker it was taken from, and the newer worker reads the last snapshot whole", () =>
    Effect.gen(function* () {
      const path = keptFile(yield* scratch, "ses_over")
      const older = yield* openKept(path)
      expect(older.held).toEqual(Option.none())
      yield* older.write([{ name: "a", value: 1 }, { name: "b", value: 1 }])
      const newer = yield* openKept(path)
      const refused = yield* Effect.exit(older.write([{ name: "a", value: 2 }, { name: "b", value: 2 }]))
      expect(Exit.isFailure(refused) && Exit.findErrorOption(refused).pipe(Option.map((error) => error._tag))).toEqual(Option.some("Superseded"))
      expect(newer.held).toEqual(Option.some([{ name: "a", value: 1 }, { name: "b", value: 1 }]))
      expect((yield* newer.write([{ name: "b", value: 3 }, { name: "a", value: 1 }])).written).toBe(1)
      expect((yield* openKept(path)).held).toEqual(Option.some([{ name: "b", value: 3 }, { name: "a", value: 1 }]))
    }),
  )

  // One real run as a trace of KeptBindings.tla: a worker writes cell 1 and runs cell 2, the host kills it, the next
  // worker takes the file over, runs cell 3 and writes it, and the killed one's late write of its cell 2 is refused. Each binding's value is the
  // cell that set it, so the file the trace observes is the rows as stored. The teeth: the same run with the late
  // write landing does not conform.
  it.scopedLive.layer(BunServices.layer)("a takeover and a killed worker's late write conform to KeptBindings.tla, and a late write that lands does not", () =>
    Effect.gen(function* () {
      const path = keptFile(yield* scratch, "ses_trace")
      const older = yield* openKept(path)
      yield* older.write([{ name: "a", value: 1 }, { name: "b", value: 0 }])
      const afterFirst = yield* rowsOf(path)
      const newer = yield* openKept(path)
      yield* newer.write([{ name: "a", value: 1 }, { name: "b", value: 3 }])
      const afterSecond = yield* rowsOf(path)
      const late = yield* Effect.exit(older.write([{ name: "a", value: 2 }, { name: "b", value: 0 }]))
      const afterLate = yield* rowsOf(path)
      expect(Exit.isFailure(late)).toBe(true)
      const trace = (landed: { readonly a: number; readonly b: number }) => [
        { state: { cells: 0, acked: 0, owner: 0 } },
        { action: "Start", state: { owner: 1 } },
        { action: "RunCell", params: ["a"], state: { cells: 1 } },
        { action: "WriteAll", params: [1], state: { file: afterFirst, acked: 1 } },
        { action: "RunCell", params: ["a"], state: { cells: 2 } },
        { action: "Kill", state: { current: 0 } },
        { action: "Start", state: { owner: 2 } },
        { action: "RunCell", params: ["b"], state: { cells: 3 } },
        { action: "WriteAll", params: [2], state: { file: afterSecond, acked: 3 } },
        { action: "WriteAll", params: [1], state: { file: landed } },
      ]
      const real = yield* conformTo("mods/kernel/KeptBindings.tla", "mods/kernel/KeptBindings.conform.cfg", trace(afterLate).slice(0, -1))
      const landed = yield* conformTo("mods/kernel/KeptBindings.tla", "mods/kernel/KeptBindings.conform.cfg", trace({ a: 2, b: 0 }))
      expect([real.status, real.message]).toEqual(["conforms", ""])
      expect(afterLate).toEqual(afterSecond)
      expect(landed.status).not.toBe("conforms")
    }),
  )
})
