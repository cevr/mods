// @reads all
// @reads-reason scans the repository's sources for names that must be gone
// Run ledger-one, row D-D: the run directory (tmp/orchestrate/<run>: plan.md, a unit's spec.md, log.md, requests and findings, a verify's batch files) and the skill scripts the plugins ran to read and write it.
// A repo law, red until that row lands: it names what may not come back. The one-time import beside the new store
// still reads the old place, so it is the one exception, until the hosts are moved and it goes too.
import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const KEPT: ReadonlyArray<string> = ["scripts/ledger-gone-rundir.test.ts","mods/orchestrate/ledger/import-runs.ts","mods/orchestrate/ledger/import-runs.test.ts"]
const SCOPE: ReadonlyArray<string> = ["mods/**/*.{ts,tsx,json}","cmd/**/*.{ts,tsx,json}","scripts/**/*.{ts,tsx,json}","tests/**/*.{ts,tsx,json}","scenarios/**/*.{ts,tsx,json}"]
const SOURCES = SCOPE.flatMap((glob) => [...new Glob(glob).scanSync({ cwd: ROOT })]).filter((file) => !file.includes("node_modules/") && !KEPT.includes(file)).sort()

/** A name of the old store, and the pattern that finds it. */
const GONE: ReadonlyArray<readonly [string, RegExp]> = [
  ["the run directory", /tmp\/orchestrate/],
  ["the skill's log and status scripts", /skills\/orchestrate\/scripts\/(log|status|transition)\.ts|\bstatusScript\b|\bUNIT_LOG\b/],
  ["a unit's files by name", /\blog\.md\b|\bspec\.md\b|round-\$?\{?[A-Za-z0-9]*\}?-(request|findings)\.md|batch-[^"\x60]*-findings\.md/],
]

/** The old store's own files. */
const FILES: ReadonlyArray<string> = ["mods/orchestrate/filestore/unit-logs.ts","mods/orchestrate/filestore/run-files.ts","mods/orchestrate/filestore/run-records.ts","mods/orchestrate/unit-log.ts","mods/status/process/run-tables.ts"]

describe("D-D: the old store stays gone", () => {
  for (const [name, pattern] of GONE)
    test(`no source names ${name}`, () => {
      expect(SOURCES.filter((file) => pattern.test(readFileSync(join(ROOT, file), "utf8")))).toEqual([])
    })

  test("its files are deleted", () => {
    expect(FILES.filter((file) => existsSync(join(ROOT, file)))).toEqual([])
  })
})
