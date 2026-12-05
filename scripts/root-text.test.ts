// @reads AGENTS.md
// The root instructions hold only what no check can hold (the text audit, 2026-12-05). AGENTS.md sits in
// every session opened here, so each byte is paid by every session: a mod's description lives in the
// mod, a list a script reads lives in a data file, and a rule a law holds is not said twice.
// Red at the audit's head by design: each test names the row of the audit's plan that turns it green.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const TEXT = readFileSync(join(ROOT, "AGENTS.md"), "utf8")

/** Bytes AGENTS.md may hold: the audit sorted 5,338 bytes of it as judgment; half as much again for headings and pointers. Tighten only. */
const BUDGET = 8_000

const tracked = new Set(Bun.spawnSync(["git", "ls-files"], { cwd: ROOT }).stdout.toString().split("\n").filter(Boolean))
const folders = new Set([...tracked].flatMap((file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))))

/** The backticked tokens that claim to be a path of this repository: a slash or a file extension, and no placeholder. */
const paths = [...TEXT.matchAll(/`([^`\s]+)`/g)]
  .map((match) => match[1]!.replace(/[.,;:]+$/, "").replace(/\/$/, ""))
  .filter((token) => /^[\w.@-]+(\/[\w.@-]+)+$/.test(token) || /^[\w-]+\.(ts|tsx|json|md|toml|sh|tla|cfg)$/.test(token))

describe("AGENTS.md", () => {
  test("fits its budget (row M3)", () => expect(Buffer.byteLength(TEXT)).toBeLessThanOrEqual(BUDGET))

  test("describes no mod: no bullet opens with a mod's folder (row M3)", () =>
    expect(TEXT.split("\n").filter((line) => /^\s*- `(mods|cmd|sim|sim-tui|decider)\//.test(line)).map((line) => line.slice(0, 40))).toEqual([]))

  test("names only paths that exist (row M1)", () =>
    expect(paths.filter((token) => !tracked.has(token) && !folders.has(token))).toEqual([]))

  test("says nothing twice (row M1)", () => {
    const sentences = TEXT.split(/(?<=[.;])\s+/).map((sentence) => sentence.trim()).filter((sentence) => sentence.length >= 80)
    expect(sentences.filter((sentence, i) => sentences.indexOf(sentence) < i).map((sentence) => sentence.slice(0, 60))).toEqual([])
  })

  test("holds no list a script parses: no issue or PR number (row M2)", () =>
    expect([...new Set(TEXT.match(/#\d{4,}/g) ?? [])]).toEqual([]))
})
