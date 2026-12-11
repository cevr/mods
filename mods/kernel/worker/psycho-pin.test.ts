// psychoscript is pinned: one exact version in package.json and the lockfile, the one the worker tags its snapshots
// with, and the build the contract last passed on (contract/engines.ts PSYCHOSCRIPT_CHECKED). Another version or
// build fails here until the contract is run on it and the pin moved with it.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { it } from "effect-bun-test"
import INSTALLED from "psychoscript/package.json"
import { Runtime } from "psychoscript/effect"
import PACKAGE from "../package.json"
import { PSYCHOSCRIPT_CHECKED } from "../contract/engines.ts"
import { PSYCHOSCRIPT_VERSION } from "./psycho.ts"

describe("psychoscript is pinned", () => {
  it.effect("package.json names one exact version, the one the contract last passed on", () =>
    Effect.sync(() => {
      expect(PACKAGE.dependencies.psychoscript).toBe(PSYCHOSCRIPT_CHECKED.version)
      expect(PSYCHOSCRIPT_VERSION).toBe(PSYCHOSCRIPT_CHECKED.version)
    }),
  )

  it.live("the lockfile resolves that version", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const lock = yield* fs.readFileString(yield* path.fromFileUrl(new URL("../../../bun.lock", import.meta.url)))
      expect(lock).toContain(`"psychoscript": ["psychoscript@${PSYCHOSCRIPT_CHECKED.version}"`)
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.live("the installed engine is that version and that build", () =>
    Effect.gen(function* () {
      expect(INSTALLED.version).toBe(PSYCHOSCRIPT_CHECKED.version)
      const session = Runtime.make({}).experimental.session()
      yield* session.eval("const probe = 1")
      const saved = yield* session.save()
      expect(saved.header.build).toBe(PSYCHOSCRIPT_CHECKED.build)
    }),
  )
})
