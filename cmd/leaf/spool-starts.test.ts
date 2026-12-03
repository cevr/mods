// The spool's start on real files when several loads of the plugin start at once. OpenCode loads a plugin once per
// location it serves, several at a time when the server starts, and every load opens the same spool: its root, then
// `reviews/`. Law: N loads starting together against one fresh state folder all open it, and again against a spool
// that already holds a review; no load dies on a folder another load made. The same for the start-time writes two
// locations can both do: their reconciler passes forgetting the same swept folder at once both succeed, and the
// folder is gone.
import { expect } from "bun:test"
import { Context, Effect, FileSystem, Layer } from "effect"
import { layerAt } from "@dotfiles/opencode-leaf/filestore/spool"
import { Generation, ReviewId } from "@dotfiles/opencode-leaf/review"
import { Spool, type Staging } from "@dotfiles/opencode-leaf/service"
import { simulationBudget } from "../../sim/budget.ts"
import { hostServices } from "../../sim/host-services.ts"
import * as Seed from "../../sim/seed.ts"

/** Loads starting at once: more than a server's usual locations. */
const LOADS = 12
const ID = ReviewId.make("lr_0123456789abcdef01230123456789abcdef0123")
const GEN = Generation.make("g0123456789abcdef0123456789abcdef00000000")
const DIGEST = "c3964bb3b70a957ec9b233c7dd3653f6ba17701ab00facf88ae1393dc6155577"

const staging: Staging = {
  id: ID,
  series: ID,
  kind: "plan",
  bytes: new TextEncoder().encode("# Plan\n"),
  title: "notes.md",
  binary: "/nonexistent/leaf",
  expiresAt: 4_000_000_000_000,
  generation: GEN,
  digest: DIGEST,
}

/** `LOADS` spools opened at once on `rootDir`, each in the test's scope: what each load's start does on disk. */
const startTogether = (rootDir: string) =>
  Effect.forEach(Array.from({ length: LOADS }), () => Effect.map(Layer.build(layerAt(rootDir)), (built) => Context.get(built, Spool)), { concurrency: LOADS })

Seed.simulationTest(
  "loads starting at once on one fresh state folder, then on a spool holding a review, all open it",
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-starts-" })
      // Nothing of the state folder exists yet: the first loads make it, the rest find it made.
      const rootDir = `${dir}/state/opencode/leaf-review`
      const fresh = yield* startTogether(rootDir)
      expect(fresh.length).toBe(LOADS)
      yield* fresh[0].stage(staging)

      // A server restart: every load starts at once again, on the spool as it was left.
      const again = yield* startTogether(rootDir)
      const seen = yield* Effect.forEach(again, (spool) => Effect.map(spool.folders, (folders) => folders.map((each) => `${each.kind} ${each.id}`).toSorted()), { concurrency: LOADS })
      expect(seen).toEqual(Array.from({ length: LOADS }, () => [`review ${ID}`, `series ${ID}`]))

      // Every location's pass forgets the same folders at once: none fails, exactly one removed each (so only one reports
      // it), and they are gone.
      const removed = yield* Effect.forEach(
        again,
        (spool) => Effect.all([spool.forget({ kind: "review", id: ID, modifiedAt: 0 }), spool.forget({ kind: "series", id: ID, modifiedAt: 0 })], { concurrency: 2 }),
        { concurrency: LOADS },
      )
      expect([removed.filter(([review]) => review).length, removed.filter(([, series]) => series).length]).toEqual([1, 1])
      expect(yield* again[0].folders).toEqual([])
      // Nothing is left beside them: each pass's fresh folder for the removal went with it.
      const left = yield* Effect.forEach(["reviews", "series", "leaf-data"], (top) => fs.readDirectory(`${rootDir}/${top}`))
      expect(left).toEqual([[], [], []])
    }),
  ).pipe(Effect.provide(hostServices)),
  simulationBudget(60_000),
)
