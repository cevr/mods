// @reads all
// @reads-reason computed read at mods/kernel/contract/bun-frames.ts: yield* handle.getOutputFd(RESPONSE_FD).pipe(
// The worker conformance suite (WORKER-CONTRACT.md): one test per obligation,
// each engine of engines.ts run as a real process over its real protocol:
// today's Bun worker (bun-frames) and the line-JSON fake (line-json). An
// engine's worker can be swapped by command: `KERNEL_WORKER` (a JSON argv) with
// `KERNEL_WORKER_ENGINE` naming its column. A protocol that lacks what an
// obligation needs passes only by lacking it: the lack is recorded, the
// obligation's check is not run.
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { commandOf, ENGINES, type EngineName } from "./engines.ts"
import { OBLIGATIONS } from "./obligations.ts"

const GIVEN = { clock: 1_765_000_000_000, seed: 42 }

for (const name of Object.keys(ENGINES).filter((key): key is EngineName => key in ENGINES)) {
  const engine = ENGINES[name]
  describe(`the ${name} worker (${engine.adapter.protocol})`, () => {
    for (const obligation of OBLIGATIONS) {
      const lacks = obligation.needs.filter((need) => !engine.adapter.capabilities.has(need))
      if (lacks.length > 0) {
        platformTest(`${obligation.id} ${obligation.title}: the protocol lacks ${lacks.join(", ")}`, Effect.sync(() => expect(lacks.length).toBeGreaterThan(0)), hangGuard("unit-law"))
        continue
      }
      platformTest(
        `${obligation.id} ${obligation.title}`,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "kernel-contract-" }))
          const argv = yield* commandOf(name)
          for (const command of Option.toArray(argv)) yield* obligation.check({ adapter: engine.adapter, argv: command, cells: engine.cells, directory, given: GIVEN, differs: engine.differs })
        }),
        hangGuard("local-fixture"),
      )
    }
  })
}
