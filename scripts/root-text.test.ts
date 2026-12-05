// @reads AGENTS.md
// The root instructions hold only what no check can hold (the text audit, 2026-12-05). AGENTS.md sits in
// every session opened here, so each byte is paid by every session: a mod's description lives in the
// mod, a list a script reads lives in a data file, and a rule a law holds is not said twice.
// Red at the audit's head by design: each test names the row of the audit's plan that turns it green.
import * as BunServices from "@effect/platform-bun/BunServices"
import { spawnSync } from "bun"
import { Effect, FileSystem, Path } from "effect"
import { describe, expect, it } from "effect-bun-test"

/** Bytes AGENTS.md may hold: the audit sorted 5,338 bytes of it as judgment; half as much again for headings and pointers. Tighten only. */
const BUDGET = 8_000

/** A backticked token that claims to be a path of this repository: a slash or a file extension, and no placeholder. */
const PATH = /^(?:[\w.@-]+(?:\/[\w.@-]+)+|[\w-]+\.(?:ts|tsx|json|md|toml|sh|tla|cfg))$/

/** AGENTS.md's text, its path tokens, and the tracked files and folders, from opencode/ (this file's URL). */
const load = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const text = yield* fs.readFileString(path.join(root, "AGENTS.md"))
  const tracked = new Set(spawnSync(["git", "ls-files"], { cwd: root }).stdout.toString().split("\n").filter(Boolean))
  const folders = new Set([...tracked].flatMap((file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))))
  const paths = [...text.matchAll(/`([^`\s]+)`/g)].flatMap((match) => [match[1]!.replace(/[.,;:]+$/, "").replace(/\/$/, "")].filter((token) => PATH.test(token)))
  return { text, tracked, folders, paths }
})

describe("AGENTS.md", () => {
  it.live.layer(BunServices.layer)("fits its budget (row M3)", () =>
    Effect.map(load, ({ text }) => expect(Buffer.byteLength(text)).toBeLessThanOrEqual(BUDGET)),
  )

  it.live.layer(BunServices.layer)("describes no mod: no bullet opens with a mod's folder (row M3)", () =>
    Effect.map(load, ({ text }) => expect(text.split("\n").flatMap((line) => [line.slice(0, 40)].filter(() => /^\s*- `(mods|cmd|sim|sim-tui|decider)\//.test(line)))).toEqual([])),
  )

  it.live.layer(BunServices.layer)("names only paths that exist (row M1)", () =>
    Effect.map(load, ({ tracked, folders, paths }) => expect(paths.filter((token) => !tracked.has(token) && !folders.has(token))).toEqual([])),
  )

  it.live.layer(BunServices.layer)("says nothing twice (row M1)", () =>
    Effect.map(load, ({ text }) => {
      const sentences = text.split(/(?<=[.;])\s+/).flatMap((sentence) => [sentence.trim()].filter((trimmed) => trimmed.length >= 80))
      expect(sentences.flatMap((sentence, i) => [sentence.slice(0, 60)].filter(() => sentences.indexOf(sentence) < i))).toEqual([])
    }),
  )

  it.live.layer(BunServices.layer)("holds no list a script parses: no issue or PR number (row M2)", () =>
    Effect.map(load, ({ text }) => expect([...new Set(text.match(/#\d{4,}/g) ?? [])]).toEqual([])),
  )
})
