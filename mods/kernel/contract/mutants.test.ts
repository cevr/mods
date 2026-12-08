// @reads all
// @reads-reason computed read at mods/kernel/contract/bun-frames.ts: yield* handle.getOutputFd(RESPONSE_FD).pipe(
// The suite's teeth: each broken worker (mutants/proxy.ts, the Bun worker
// behind a proxy that drops, doubles or moves one frame or marker) fails the
// obligation it breaks.
import { describe, expect } from "bun:test"
import { Effect, Exit, FileSystem, Path } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { ENGINES } from "./engines.ts"
import { OBLIGATIONS } from "./obligations.ts"

const MUTANTS = [
  { mutation: "no-ready", breaks: "W1" },
  { mutation: "double-evaluated", breaks: "W3" },
  { mutation: "no-marker", breaks: "W4" },
  { mutation: "cut-reordered", breaks: "W16" },
] as const

describe("a broken worker", () => {
  for (const mutant of MUTANTS)
    platformTest(
      `${mutant.mutation} fails ${mutant.breaks}`,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const proxy = yield* path.fromFileUrl(new URL("./mutants/proxy.ts", import.meta.url))
        const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "kernel-mutant-" }))
        const engine = ENGINES.bun
        const checks = OBLIGATIONS.filter((each) => each.id === mutant.breaks)
        expect(checks.length).toBe(1)
        for (const obligation of checks) {
          const outcome = yield* Effect.exit(
            obligation.check({ adapter: engine.adapter, argv: ["bun", proxy, mutant.mutation], cells: engine.cells, directory, given: { clock: 0, seed: 1 }, differs: engine.differs }),
          )
          expect(Exit.isFailure(outcome)).toBe(true)
        }
      }),
      hangGuard("local-fixture"),
    )
})
