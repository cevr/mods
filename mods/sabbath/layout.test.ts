// Static laws about the repository's sources: no consumer holds its own Knowlton place, and no source still says the old
// half-hour margin. The greps live outside the decider kit, whose files import effect and their own only.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { it } from "effect-bun-test"

const DIRS = ["decider", "mods", "cmd", "scripts", "scenarios", "sim", "sim-tui"]

const sourceFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL("../../", import.meta.url))
  const files: Array<{ readonly file: string; readonly text: string }> = []
  const pending: Array<string> = [...DIRS]
  while (pending.length > 0) {
    const rel = pending.pop()!
    const base = path.join(root, rel)
    const entries = yield* fs.readDirectory(base).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    for (const name of entries) {
      if (name === "node_modules" || name === ".git" || name === ".work") continue
      const child = path.join(base, name)
      const childRel = `${rel}/${name}`
      const info = yield* Effect.orDie(fs.stat(child))
      if (info.type === "Directory") {
        pending.push(childRel)
        continue
      }
      if (!/\.(ts|md)$/.test(name)) continue
      if (name.endsWith(".test.ts")) continue
      if (childRel === "decider/sabbath.ts") continue
      const text = yield* Effect.orDie(fs.readFileString(child))
      files.push({ file: childRel, text })
    }
  }
  return files
})

describe("no consumer holds its own Knowlton place", () => {
  it.effect("KNOWLTON appears only in the one definition (and tests), never as a default at a call site", () =>
    Effect.gen(function* () {
      const offenders = (yield* sourceFiles)
        .filter(({ text }) => text.split("\n").some((line) => line.includes("KNOWLTON")))
        .map(({ file }) => file)
      expect(offenders).toEqual([])
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.effect("no source still says work resumes half an hour (30 minutes) after sunset", () =>
    Effect.gen(function* () {
      const old = /half an hour after (it|sunset|Saturday)|30 min(?:utes)? after (sunset|Saturday)|30 minutes after Saturday|30 min after sunset/
      const offenders = (yield* sourceFiles).filter(({ text }) => old.test(text)).map(({ file }) => file)
      expect(offenders).toEqual([])
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
