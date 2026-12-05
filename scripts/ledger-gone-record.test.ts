// @reads all
// @reads-reason scans the repository's sources for names that must be gone
// Run ledger-one, row B-D: the commitment record's own SQLite file per repository, its backups and its version fence.
// A repo law, red until that row lands: it names what may not come back. The one-time import beside the new store
// still reads the old place, so it is the one exception, until the hosts are moved and it goes too.
import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const KEPT: ReadonlyArray<string> = ["scripts/ledger-gone-record.test.ts","mods/orchestrate/ledger/import-record.ts","mods/orchestrate/ledger/import-record.test.ts"]
const SCOPE: ReadonlyArray<string> = ["mods/orchestrate/**/*.{ts,tsx,json}","cmd/orchestrate/**/*.{ts,tsx,json}","scripts/**/*.{ts,tsx,json}","tests/**/*.{ts,tsx,json}","scenarios/**/*.{ts,tsx,json}"]
const SOURCES = SCOPE.flatMap((glob) => [...new Glob(glob).scanSync({ cwd: ROOT })]).filter((file) => !file.includes("node_modules/") && !KEPT.includes(file)).sort()

/** A name of the old store, and the pattern that finds it. */
const GONE: ReadonlyArray<readonly [string, RegExp]> = [
  ["the record's file", /opencode-orchestrate\/<repo key>\.db|\brecordFile\b|\bBACKUPS_KEPT\b/],
  ["the SQLite record", /sqlite\/record|from "bun:sqlite"/],
]

/** The old store's own files. */
const FILES: ReadonlyArray<string> = ["mods/orchestrate/sqlite/record.ts","mods/orchestrate/sqlite/record.test.ts","mods/orchestrate/sqlite/version-fence.test.ts","mods/orchestrate/sqlite/boundary.test.ts","mods/orchestrate/filestore/record-file.ts"]

describe("B-D: the old store stays gone", () => {
  for (const [name, pattern] of GONE)
    test(`no source names ${name}`, () => {
      expect(SOURCES.filter((file) => pattern.test(readFileSync(join(ROOT, file), "utf8")))).toEqual([])
    })

  test("its files are deleted", () => {
    expect(FILES.filter((file) => existsSync(join(ROOT, file)))).toEqual([])
  })
})
