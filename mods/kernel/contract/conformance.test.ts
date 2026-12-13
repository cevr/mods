// @reads all
// @reads-reason computed read at mods/kernel/contract/bun-frames.ts: yield* handle.getOutputFd(RESPONSE_FD).pipe(
// The worker conformance suite (WORKER-CONTRACT.md): one test per obligation,
// each engine of engines.ts run as a real process over its real protocol:
// Bun's worker and psychoscript's (bun-frames). A protocol that lacks what an
// obligation needs passes only by lacking it: the lack is recorded, the
// obligation's check is not run. An environment that still names an outside
// worker (`KERNEL_WORKER`, `KERNEL_WORKER_ENGINE`), retired with Luau, fails
// the run at once in one line, before any engine runs.
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option } from "effect"
import { platformTest } from "./platform-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { ENGINES, type EngineName, outsideWorker } from "./engines.ts"
import { OBLIGATIONS } from "./obligations.ts"

// The one test that fails, with the line, when the environment names an outside worker; every engine's checks then
// start no worker.
platformTest(
  "the environment names no outside worker",
  Effect.flatMap(outsideWorker, Option.match({ onNone: () => Effect.void, onSome: (line) => Effect.fail(line) })),
  hangGuard("local-fixture"),
)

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
          if (Option.isSome(yield* outsideWorker)) return
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "kernel-contract-" }))
          yield* obligation.check({ adapter: engine.adapter, argv: engine.command, cells: engine.cells, directory, differs: engine.differs })
        }),
        hangGuard("local-fixture"),
      )
    }
  })
}
