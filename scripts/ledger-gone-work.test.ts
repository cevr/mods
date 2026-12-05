// @reads all
// @reads-reason scans the repository's sources for names that must be gone
// Run ledger-one, row J-D: the land's receipt files (a checkout's in its Git dir, every one in the host's receipts folder) and the land record file beside them; the raw check logs stay.
// A repo law, red until that row lands: it names what may not come back. The one-time import beside the new store
// still reads the old place, so it is the one exception, until the hosts are moved and it goes too.
import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const KEPT: ReadonlyArray<string> = ["scripts/ledger-gone-work.test.ts","mods/work/ledger/import.ts","mods/work/ledger/import.test.ts"]
const SCOPE: ReadonlyArray<string> = ["mods/**/*.{ts,tsx,json}","cmd/**/*.{ts,tsx,json}","scripts/**/*.{ts,tsx,json}","tests/**/*.{ts,tsx,json}","scenarios/**/*.{ts,tsx,json}"]
const SOURCES = SCOPE.flatMap((glob) => [...new Glob(glob).scanSync({ cwd: ROOT })]).filter((file) => !file.includes("node_modules/") && !KEPT.includes(file)).sort()

/** A name of the old store, and the pattern that finds it. */
const GONE: ReadonlyArray<readonly [string, RegExp]> = [
  ["the receipts folder", /\breceiptsDir\b|\bhostReceipt\b/],
  ["the land record file", /\.land\.json/],
]


describe("J-D: the old store stays gone", () => {
  for (const [name, pattern] of GONE)
    test(`no source names ${name}`, () => {
      expect(SOURCES.filter((file) => pattern.test(readFileSync(join(ROOT, file), "utf8")))).toEqual([])
    })
})
