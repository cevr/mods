// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports; this file provides a stand-in Workers and starts no worker
// A cell's snapshot that takes past its wait (snapshot-is-not-compute), on the simulated host: the cell's code ended,
// so its answer still comes, its output whole, with one line saying its bindings were not stored this time. The real
// worker's late snapshot is mods/kernel/worker/workers.test.ts's.
import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { SnapshotLate, Workers } from "@dotfiles/opencode-kernel/service"
import { make } from "./server.ts"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationTest } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/snapshot-late"
const SECOND = 1_000

/** Workers whose every cell ends at once with its display, and whose snapshot always takes past its wait. */
const lateWorkers = Layer.sync(Workers, () => {
  const alive = new Set<string>()
  return Workers.of({
    alive: (session) => Effect.sync(() => alive.has(session)),
    start: (session) => Effect.sync(() => void alive.add(session)),
    evaluate: () => Effect.succeed({ ok: true, output: "wrote three files\n", display: "'all written'", truncated: false, bindings: ["report"], attached: [] }),
    snapshot: () => Effect.fail(new SnapshotLate({ withinMs: 30_000 })),
    restore: () => Effect.succeed([]),
    reopen: () => Effect.succeedNone,
    stop: (session) => Effect.sync(() => void alive.delete(session)),
  })
})

const kernel = make(
  (ctx) =>
    Layer.mergeAll(
      lateWorkers,
      OpenCodeSnapshots.layer(ctx.storage),
      OpenCodeSessions.fromContext(ctx),
      FileStoreFiles.layer,
      OpenCodeCellTimes.layer(ctx.storage),
      OpenCodeCellTimes.noticesFromContext(ctx),
    ),
  () => Stream.never,
)

/** The model: one kernel call of the prompt's code, then a line. */
const script: World.Script = (request) => {
  if (request.kind === "primary" && !request.text.includes("\ntool ")) return World.call("call_1", "kernel", { code: "'all written'" })
  return World.say("ok")
}

describe("a cell whose snapshot takes past its wait", () => {
  simulationTest(
    "answers with its output and display, and one line that its bindings were not stored this time; never a death",
    Effect.gen(function* () {
      const world = World.make({ seed: 1, script })
      yield* world.load(kernel, { directory: WORK, options: { codeOnly: false } })
      const session = yield* world.session(WORK)
      yield* world.prompt(session, "Run it")
      yield* world.until(() => world.sessions.get(session)?.running !== true, 60 * SECOND, 100)
      const answer = world
        .context(session)
        .filter((message) => message.type === "tool")
        .map((message) => message.output)
        .join("\n")
      expect(answer).toContain("[bindings not saved this time: storing them took past the 30 s this cell may wait; they live on in this kernel, and the next cell's save stores them]")
      expect(answer).toContain("wrote three files")
      expect(answer).toContain("'all written'")
      expect(answer).not.toContain("of compute")
    }),
    simulationBudget(60_000),
  )
})
