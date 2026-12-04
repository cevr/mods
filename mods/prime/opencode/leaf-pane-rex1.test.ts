// @reads all
// @reads-reason computed read at mods/prime/opencode/leaf-pane-rex1.test.ts: const calls = Effect.sync(() => readFileSync(log, "utf8").split("\n").filter((line) => line !==
// LeafPane in a pane of Rex 1.0, which gives a terminal's programs REX_BLOCK
// and no REX_SESSION (measured on bite-cristian-hel, rex 1.0.0-preview.1,
// 2026-12-04: the TUI there has REX_BLOCK, REX_BIN_DIR and no REX_SESSION, and
// a press answered "No Rex pane here"). There the block's full id names its
// session wherever Rex's tool takes one (`-s "$REX_BLOCK"`, Rex's docs and
// that server's `rex api describe target.resolve`), so a press splits beside
// the TUI's block with the block as the session. On the memory Rex, and on a
// stand-in tool that logs its arguments; never a real Rex.
import { expect } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as MemoryRex from "@dotfiles/opencode-rex/memory/rex"
import { Effect, Layer, Option, Ref, Result } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { LeafPane, layer, live } from "./leaf-pane.ts"

const FAKE = fileURLToPath(new URL("../../rex/process/fake-rex.sh", import.meta.url))

const env = (vars: Readonly<Record<string, string>>) => (name: string) => Option.fromNullishOr(vars[name])

const ended = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onSuccess: (made) => `opened ${String(made)}`, onFailure: (failure) => failure._tag })

effectTest(
  "with REX_BLOCK and no REX_SESSION, Leaf opens beside the TUI's block, in that block's session",
  Effect.gen(function* () {
    const state = Ref.makeUnsafe(MemoryRex.world([{ session: "s", label: "shell" }, { session: "other", label: "shell" }]))
    const result = yield* Effect.gen(function* () {
      const pane = yield* LeafPane
      return yield* Effect.result(pane.open(["open", "/w/a.md"], "/w"))
    }).pipe(Effect.provide(layer(env({ REX_BLOCK: MemoryRex.blockId(1) })).pipe(Layer.provide(MemoryRex.layer(state)))))
    expect(ended(result)).toBe(`opened ${MemoryRex.blockId(3)}`)
    expect((yield* Ref.get(state)).blocks.map((block) => [block.session, block.label, Option.getOrElse(Option.fromNullishOr(block.command), () => [])])).toEqual([
      ["s", "shell", []],
      ["other", "shell", []],
      ["s", "leaf", ["leaf", "open", "/w/a.md"]],
    ])
  }),
  hangGuard("in-memory"),
)

effectTest(
  "with neither variable nothing opens, and a REX_SESSION alone names no pane",
  Effect.gen(function* () {
    const open = (vars: Readonly<Record<string, string>>) => {
      const state = Ref.makeUnsafe(MemoryRex.world([{ session: "s", label: "shell" }]))
      return Effect.gen(function* () {
        const pane = yield* LeafPane
        const result = yield* Effect.result(pane.open(["open", "/w/a.md"], "/w"))
        return [ended(result), (yield* Ref.get(state)).blocks.length]
      }).pipe(Effect.provide(layer(env(vars)).pipe(Layer.provide(MemoryRex.layer(state)))))
    }
    expect(yield* open({})).toEqual(["NoPane", 1])
    expect(yield* open({ REX_SESSION: "s" })).toEqual(["NoPane", 1])
    expect(yield* open({ REX_BLOCK: "" })).toEqual(["NoPane", 1])
    expect(yield* open({ REX_BLOCK: "block:gone" })).toEqual(["OpenFailed", 1])
  }),
  hangGuard("in-memory"),
)

effectTest(
  "Rex's tool is told the block as the session (-s) and as the anchor (-b), and the session when Rex gave one",
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "leaf-pane-rex1-"))),
      (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
    )
    const log = join(dir, "log")
    writeFileSync(log, "")
    writeFileSync(join(dir, "rex"), `#!/bin/sh\nFAKE_REX_LOG='${log}' FAKE_REX_MODE='ok' exec '${FAKE}' "$@"\n`)
    chmodSync(join(dir, "rex"), 0o755)
    // Leaf is on this host: a program named leaf on the TUI's PATH (never run here: the stand-in tool starts nothing).
    writeFileSync(join(dir, "leaf"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(dir, "leaf"), 0o755)
    const calls = Effect.sync(() => readFileSync(log, "utf8").split("\n").filter((line) => line !== ""))
    const press = (vars: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const pane = yield* LeafPane
        return ended(yield* Effect.result(pane.open(["open", "/w/a.md"], "/w")))
      }).pipe(Effect.provide(live(env({ ...vars, REX_BIN_DIR: dir, PATH: dir }))))
    expect(yield* press({ REX_BLOCK: "block:tui" })).toBe("opened block:new")
    expect(yield* press({ REX_SESSION: "session:old", REX_BLOCK: "block:tui" })).toBe("opened block:new")
    expect(yield* calls).toEqual([
      "split -s block:tui -b block:tui --split=right --ratio=40 --label=leaf --focus=false -c /w --json -- leaf open /w/a.md",
      "split -s session:old -b block:tui --split=right --ratio=40 --label=leaf --focus=false -c /w --json -- leaf open /w/a.md",
    ])
  }).pipe(Effect.scoped),
  hangGuard("in-memory"),
)
