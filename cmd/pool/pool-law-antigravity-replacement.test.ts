// No source, test, fake, doc or generated file offers Hydrogen as runnable after Helium replaced it on 2026-12-19:
// the repository names it only in the decider's one replacement note and in the refusal tests.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { expect, it } from "effect-bun-test"

const SELF = "cmd/pool/pool-law-antigravity-replacement.test.ts"
const DECIDER = "decider/agy-models.ts"
const REFUSAL_TESTS = new Set(["cmd/pool/pool-law-antigravity-models.test.ts"])
const SKIP = new Set(["node_modules", ".git"])
const NAMED = /hydrogen/i

const filesIn = (dir: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* fs.readDirectory(dir)
    const groups = yield* Effect.forEach(names, (name) => {
      if (SKIP.has(name)) return Effect.succeed<ReadonlyArray<string>>([])
      const full = path.join(dir, name)
      return Effect.flatMap(fs.stat(full), (info) => {
        if (info.type === "Directory") return filesIn(full)
        return Effect.succeed<ReadonlyArray<string>>([full])
      })
    })
    return groups.flat()
  })

describe("Helium has replaced Hydrogen everywhere", () => {
  it.effect("no file names Hydrogen except the decider's one replacement line and the refusal tests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../", import.meta.url))
      const stray: Array<string> = []
      for (const full of yield* filesIn(root)) {
        const file = path.relative(root, full)
        if (file === SELF) continue
        const text = yield* fs.readFileString(full).pipe(Effect.orElseSucceed(() => ""))
        if (!NAMED.test(text)) continue
        if (file === DECIDER) {
          const lines = text.split("\n").filter((line) => NAMED.test(line))
          expect(lines).toHaveLength(1)
          expect(lines[0]).toMatch(/replac/i)
          expect(lines[0]).toContain("2026-12-19")
          continue
        }
        if (REFUSAL_TESTS.has(file)) continue
        stray.push(file)
      }
      expect(stray).toEqual([])
    }).pipe(Effect.provide(BunServices.layer)))
})
