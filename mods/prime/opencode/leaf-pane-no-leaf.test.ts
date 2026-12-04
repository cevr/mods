// @reads all
// @reads-reason computed read at mods/prime/opencode/leaf-pane-no-leaf.test.ts: const calls = Effect.sync(() => readFileSync(log, "utf8").split("\n").filter((line) => line !==
// LeafPane on a host that has no Leaf (measured on bite-cristian-hel,
// 2026-12-04: no `leaf` on the TUI's PATH or the login shell's). A split
// there would open a pane whose program is not found and closes at once, under
// a toast that says Leaf opened. So with no `leaf` on the TUI's PATH a press
// asks Rex for nothing and ends NoLeaf; with one it splits as before. On a
// stand-in tool that logs its arguments; never a real Rex or Leaf.
import { expect } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Option, Result } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { LeafPane, live } from "./leaf-pane.ts"

const FAKE = fileURLToPath(new URL("../../rex/process/fake-rex.sh", import.meta.url))

const env = (vars: Readonly<Record<string, string>>) => (name: string) => Option.fromNullishOr(vars[name])

effectTest(
  "with no leaf on the TUI's PATH a press asks Rex for nothing and says so; with one it splits",
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "leaf-pane-no-leaf-"))),
      (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
    )
    const log = join(dir, "log")
    writeFileSync(log, "")
    writeFileSync(join(dir, "rex"), `#!/bin/sh\nFAKE_REX_LOG='${log}' FAKE_REX_MODE='ok' exec '${FAKE}' "$@"\n`)
    chmodSync(join(dir, "rex"), 0o755)
    const has = join(dir, "has")
    const lacks = join(dir, "lacks")
    mkdirSync(has)
    mkdirSync(lacks)
    writeFileSync(join(has, "leaf"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(has, "leaf"), 0o755)
    const calls = Effect.sync(() => readFileSync(log, "utf8").split("\n").filter((line) => line !== ""))
    const press = (path: string) =>
      Effect.gen(function* () {
        const pane = yield* LeafPane
        const result = yield* Effect.result(pane.open(["open", "/w/a.md"], "/w"))
        return Result.match(result, { onSuccess: (made) => `opened ${made}`, onFailure: (failure) => failure._tag })
      }).pipe(Effect.provide(live(env({ REX_SESSION: "session:old", REX_BLOCK: "block:tui", REX_BIN_DIR: dir, PATH: path }))))
    expect(yield* press(lacks)).toBe("NoLeaf")
    expect(yield* calls).toEqual([])
    expect(yield* press(`${lacks}:${has}`)).toBe("opened block:new")
    expect(yield* calls).toEqual(["split -s session:old -b block:tui --split=right --ratio=40 --label=leaf --focus=false -c /w --json -- leaf open /w/a.md"])
  }).pipe(Effect.scoped),
  hangGuard("in-memory"),
)
