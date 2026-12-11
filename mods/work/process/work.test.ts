// @reads all
// @reads-reason subprocess reads at mods/work/process/command.ts: Bun.spawn([...argv], { cwd, env: { ...base, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true })
// The process Rifts' parts that need no `work` binary: how a failed `work` call reads, which base a path tries
// first, and the base a removed workspace's path names (over a stand-in `work` that knows one base). The process
// Rifts over the real `work` binary are tests/work-process.test.ts, an acceptance file: it needs that binary and runs
// past the unit leg's minute.
import { expect, test } from "bun:test"
import { Effect, FileSystem, Option } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { scratch } from "../../../tests/scratch.ts"
import { Rifts } from "../service.ts"
import * as ProcessWork from "./work.ts"

test("a failed work call says its tag and JSON (status 1) or that it was a usage error (status 2), never a parse error", () => {
  expect(ProcessWork.failureOf({ code: 1, stdout: '{"_tag":"NameTaken","name":"twice"}\n', stderr: "work: failed; the JSON on standard output says why\n" })).toBe(
    'NameTaken: {"_tag":"NameTaken","name":"twice"}',
  )
  expect(ProcessWork.failureOf({ code: 2, stdout: "", stderr: 'work: unknown command "bogus"\n' })).toBe('usage (exit 2): work: unknown command "bogus"')
  expect(ProcessWork.failureOf({ code: 1, stdout: "not json", stderr: "boom\n" })).toBe("exit 1: boom")
})

test("a path under .work/<name>/ or .rifts/<name>/ tries the base beside it first", () => {
  const bases = ["/a/x", "/b/dotfiles", "/b/opencode"]
  expect(ProcessWork.searchOrder(bases, "/b/.work/dotfiles/feat/src")).toEqual(["/b/dotfiles", "/a/x", "/b/opencode"])
  expect(ProcessWork.searchOrder(bases, "/b/.rifts/opencode/prime-look/.rifts/prime-look/x")).toEqual(["/b/opencode", "/a/x", "/b/dotfiles"])
  expect(ProcessWork.searchOrder(bases, "/c/.work/gone/w")).toEqual(bases)
})

platformTest(
  "a workspace no live record holds (landed and removed) is the base its path is laid out for",
  Effect.gen(function* () {
    const held = yield* Effect.acquireRelease(
      Effect.sync(() => scratch("work-laid-out-")),
      (dir) => Effect.sync(() => dir[Symbol.dispose]()),
    )
    const files = yield* FileSystem.FileSystem
    const base = `${held.path}/B`
    yield* files.makeDirectory(base)
    // A `work` that knows one base and no live workspace of it.
    const work = `${held.path}/work`
    yield* files.writeFileString(work, `#!/bin/sh\ncase "$2" in bases) echo '["${base}"]' ;; *) echo '[]' ;; esac\n`)
    yield* files.chmod(work, 0o755)
    const sourceOf = (path: string) => Effect.flatMap(Rifts, (rifts) => rifts.source(path)).pipe(Effect.provide(ProcessWork.layer({ work, workrift: false })), Effect.option)
    expect([yield* sourceOf(`${held.path}/.work/B/u1`), yield* sourceOf(`${held.path}/.work/C/u1`)]).toEqual([Option.some(base), Option.none()])
  }),
  hangGuard("short-fixture"),
)
