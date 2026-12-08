// @reads all
// @reads-reason computed read at mods/kernel/contract/driver.ts: for await (const chunk of Bun.file(responses).stream())
// The suite's teeth: each broken worker (mutants/) fails the obligation it
// breaks. A mutant is the Bun worker with one frame or marker dropped, doubled
// or moved, so it runs the Bun column of the engine table.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { BUN_WORKER } from "./engines.ts"
import { inScratch, obligation } from "./obligations.ts"

const MUTANTS: ReadonlyArray<{ readonly file: string; readonly breaks: string }> = [
  { file: "no-ready.ts", breaks: "W1" },
  { file: "double-evaluated.ts", breaks: "W3" },
  { file: "no-marker.ts", breaks: "W4" },
  { file: "cut-reordered.ts", breaks: "W16" },
]

describe("a broken worker", () => {
  for (const mutant of MUTANTS)
    test(`${mutant.file} fails ${mutant.breaks}`, async () => {
      const command = { argv: [...BUN_WORKER.argv.slice(0, -1), join(import.meta.dir, "mutants", mutant.file)], engine: "bun" }
      const outcome = await inScratch(command, obligation(mutant.breaks).check).then(
        () => "kept",
        (error: unknown) => `broken: ${String(error)}`,
      )
      expect(outcome).toStartWith("broken")
    }, 30_000)
})
