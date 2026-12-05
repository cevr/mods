// @reads all
// @reads-reason scans the repository's sources for names that must be gone
// Run ledger-one, row Q-D: the queue's JSON files (one per session under the state home) and the file store that wrote them.
// A repo law, red until that row lands: it names what may not come back. The one-time import beside the new store
// still reads the old place, so it is the one exception, until the hosts are moved and it goes too.
import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const KEPT: ReadonlyArray<string> = ["scripts/ledger-gone-queue.test.ts","mods/queue/ledger/import.ts","mods/queue/ledger/import.test.ts"]
const SCOPE: ReadonlyArray<string> = ["mods/**/*.{ts,tsx,json}","cmd/**/*.{ts,tsx,json}","scripts/**/*.{ts,tsx,json}","tests/**/*.{ts,tsx,json}","scenarios/**/*.{ts,tsx,json}"]
const SOURCES = SCOPE.flatMap((glob) => [...new Glob(glob).scanSync({ cwd: ROOT })]).filter((file) => !file.includes("node_modules/") && !KEPT.includes(file)).sort()

/** A name of the old store, and the pattern that finds it. */
const GONE: ReadonlyArray<readonly [string, RegExp]> = [
  ["the queue files' folder", /stateHome\(\), "opencode-queue"|(\.local\/state|XDG_STATE_HOME)\/opencode-queue/],
  ["the file store", /queue\/filestore|filestore\/store(\.ts)?"/],
]

/** The old store's own files. */
const FILES: ReadonlyArray<string> = ["mods/queue/filestore/store.ts","mods/queue/filestore/store.test.ts"]

describe("Q-D: the old store stays gone", () => {
  for (const [name, pattern] of GONE)
    test(`no source names ${name}`, () => {
      expect(SOURCES.filter((file) => pattern.test(readFileSync(join(ROOT, file), "utf8")))).toEqual([])
    })

  test("its files are deleted", () => {
    expect(FILES.filter((file) => existsSync(join(ROOT, file)))).toEqual([])
  })
})
