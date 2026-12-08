// @reads all
// @reads-reason computed read at mods/kernel/contract/bun-frames.ts: yield* handle.getOutputFd(RESPONSE_FD).pipe(
// The suite's teeth: each broken worker (mutants/proxy.ts, the Bun worker
// behind a proxy that drops, doubles or moves one frame or marker; the
// line-JSON fake run with its `no-ready` mutation) fails the
// obligation it breaks.
import { describe, expect } from "bun:test"
import { Effect, Exit, FileSystem, Path } from "effect"
import { platformTest } from "./platform-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { ENGINES } from "./engines.ts"
import { OBLIGATIONS } from "./obligations.ts"

/** Each mutant: the engine whose adapter speaks to it, the program it runs (relative to here) with its mutation, and what it breaks. */
const MUTANTS = [
  { engine: "bun", program: "./mutants/proxy.ts", mutation: "no-ready", breaks: "W1" },
  { engine: "bun", program: "./mutants/proxy.ts", mutation: "double-evaluated", breaks: "W3" },
  { engine: "bun", program: "./mutants/proxy.ts", mutation: "no-marker", breaks: "W4" },
  { engine: "bun", program: "./mutants/proxy.ts", mutation: "cut-reordered", breaks: "W16" },
  { engine: "fake", program: "./line-json-fake.ts", mutation: "no-ready", breaks: "W1" },
] as const

describe("a broken worker", () => {
  for (const mutant of MUTANTS)
    platformTest(
      `${mutant.engine} ${mutant.mutation} fails ${mutant.breaks}`,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const program = yield* path.fromFileUrl(new URL(mutant.program, import.meta.url))
        const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "kernel-mutant-" }))
        const engine = ENGINES[mutant.engine]
        const checks = OBLIGATIONS.filter((each) => each.id === mutant.breaks)
        expect(checks.length).toBe(1)
        for (const obligation of checks) {
          const outcome = yield* Effect.exit(
            obligation.check({ adapter: engine.adapter, argv: ["bun", program, mutant.mutation], cells: engine.cells, directory, given: { clock: 0, seed: 1 }, differs: engine.differs }),
          )
          expect(Exit.isFailure(outcome)).toBe(true)
        }
      }),
      hangGuard("local-fixture"),
    )
})
