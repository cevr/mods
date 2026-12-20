// No source, test, fake, doc or generated file offers Hydrogen as runnable after Helium replaced it on 2026-12-19:
// the repository names it only in the decider's one replacement note and in the refusal tests.
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = join(import.meta.dir, "..", "..")
const SELF = "cmd/pool/pool-law-antigravity-replacement.test.ts"
const DECIDER = "decider/agy-models.ts"
const REFUSAL_TESTS = new Set(["cmd/pool/pool-law-antigravity-models.test.ts"])
const SKIP = new Set(["node_modules", ".git"])

const filesIn = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesIn(path) : [path]
  })

describe("Helium has replaced Hydrogen everywhere", () => {
  test("no file names Hydrogen except the decider's one replacement line and the refusal tests", () => {
    const stray: ReadonlyArray<string> = []
    for (const path of filesIn(ROOT)) {
      const file = relative(ROOT, path).split("\\").join("/")
      if (file === SELF) continue
      const text = readFileSync(path, "utf8")
      if (!/hydrogen/i.test(text)) continue
      if (file === DECIDER) {
        const lines = text.split("\n").filter((line) => /hydrogen/i.test(line))
        expect(lines).toHaveLength(1)
        expect(lines[0]).toMatch(/replac/i)
        expect(lines[0]).toContain("2026-12-19")
      } else if (!REFUSAL_TESTS.has(file)) stray.push(file)
    }
    expect(stray).toEqual([])
  })
})
