// @reads all
// @reads-reason computed read at mods/pool/provider/core-law.ts: const entries = (yield* fs.readDirectory(whole)).filter((entry) => entry !== "node_modules")
// The core law holds at zero in the gate: no core file of the pool names a
// provider, and the host list reads only what it may (core-law.ts `program`,
// over the repository as `bun mods/pool/provider/core-law.ts` reads it).
import { expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Exit, Path } from "effect"
import { it } from "effect-bun-test"
import { program } from "./core-law.ts"

it.effect("the pool's core names no provider: the core law counts zero", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), "../../..")
    expect(Exit.isSuccess(yield* Effect.exit(program(root, [])))).toBe(true)
  }).pipe(Effect.provide(BunServices.layer)))
