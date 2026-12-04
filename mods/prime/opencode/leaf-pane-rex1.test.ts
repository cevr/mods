// LeafPane in a pane of Rex 1.0, which gives a terminal's programs REX_BLOCK
// and no REX_SESSION (measured on bite-cristian-hel, rex 1.0.0-preview.1,
// 2026-12-04: the TUI there has REX_BLOCK, REX_BIN_DIR and no REX_SESSION, and
// a press answered "No Rex pane here"). There the block's full id names its
// session wherever Rex's tool takes one (`-s "$REX_BLOCK"`, Rex's docs and
// that server's `rex api describe target.resolve`), so a press splits beside
// the TUI's block with the block as the session. On the memory Rex, and on a
// stand-in tool that logs its arguments; never a real Rex.
import { expect } from "bun:test"
import * as MemoryRex from "@dotfiles/opencode-rex/memory/rex"
import { Effect, FileSystem, Layer, Option, Path, Ref, Result } from "effect"
import { hostServices } from "../../../sim/host-services.ts"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { LeafPane, layer, live } from "./leaf-pane.ts"

/** Rex's stand-in tool (mods/rex/process/fake-rex.sh), from the workspace root the tests run in. */
const FAKE = "mods/rex/process/fake-rex.sh"

const env = (vars: Readonly<Record<string, string>>) => (name: string) => Option.fromNullishOr(vars[name])

/** One press's open of /w/a.md: "opened <the new block>" or the failure's tag. */
const press = Effect.gen(function* () {
  const pane = yield* LeafPane
  return Result.match(yield* Effect.result(pane.open(["open", "/w/a.md"], "/w")), { onSuccess: (made) => `opened ${made}`, onFailure: (failure) => failure._tag })
})

/** A press on a memory Rex holding a shell block in session "s" and one in "other", under the TUI variables `vars`: how it ended, and the blocks after. */
const pressed = (vars: Readonly<Record<string, string>>) => {
  const state = Ref.makeUnsafe(MemoryRex.world([{ session: "s", label: "shell" }, { session: "other", label: "shell" }]))
  return Effect.gen(function* () {
    const ended = yield* press
    return { ended, blocks: (yield* Ref.get(state)).blocks.map((block) => [block.session, block.label, Option.getOrElse(Option.fromNullishOr(block.command), () => [])]) }
  }).pipe(Effect.provide(layer(env(vars)).pipe(Layer.provide(MemoryRex.layer(state)))))
}

const SHELLS = [["s", "shell", []], ["other", "shell", []]]

effectTest(
  "with REX_BLOCK and no REX_SESSION, Leaf opens beside the TUI's block, in that block's session",
  Effect.gen(function* () {
    expect(yield* pressed({ REX_BLOCK: MemoryRex.blockId(1) })).toEqual({ ended: `opened ${MemoryRex.blockId(3)}`, blocks: [...SHELLS, ["s", "leaf", ["leaf", "open", "/w/a.md"]]] })
    expect(yield* pressed({ REX_BLOCK: MemoryRex.blockId(2) })).toEqual({ ended: `opened ${MemoryRex.blockId(3)}`, blocks: [...SHELLS, ["other", "leaf", ["leaf", "open", "/w/a.md"]]] })
  }),
  hangGuard("in-memory"),
)

effectTest(
  "with no REX_BLOCK nothing opens, a REX_SESSION alone names no pane, and a block Rex does not hold is Rex's refusal",
  Effect.gen(function* () {
    expect(yield* pressed({})).toEqual({ ended: "NoPane", blocks: SHELLS })
    expect(yield* pressed({ REX_SESSION: "s" })).toEqual({ ended: "NoPane", blocks: SHELLS })
    expect(yield* pressed({ REX_BLOCK: "" })).toEqual({ ended: "NoPane", blocks: SHELLS })
    expect(yield* pressed({ REX_BLOCK: "block:gone" })).toEqual({ ended: "OpenFailed", blocks: SHELLS })
  }),
  hangGuard("in-memory"),
)

/** A scratch folder holding Rex's stand-in tool (its calls logged to `log`) and a program named leaf, both on the TUI's PATH there. */
const host = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const fake = (yield* Path.Path).resolve(FAKE)
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-pane-rex1-" })
  const log = `${dir}/log`
  yield* fs.writeFileString(log, "")
  yield* fs.writeFileString(`${dir}/rex`, `#!/bin/sh\nFAKE_REX_LOG='${log}' FAKE_REX_MODE='ok' exec '${fake}' "$@"\n`)
  yield* fs.chmod(`${dir}/rex`, 0o755)
  // Leaf is on this host: a program named leaf on the TUI's PATH (never run: the stand-in tool starts nothing).
  yield* fs.writeFileString(`${dir}/leaf`, "#!/bin/sh\nexit 0\n")
  yield* fs.chmod(`${dir}/leaf`, 0o755)
  return { dir, calls: Effect.map(fs.readFileString(log), (text) => text.split("\n").filter((line) => line !== "")) }
})

/** A press through Rex's tool at `dir`, under the TUI variables `vars`. */
const through = (dir: string, vars: Readonly<Record<string, string>>) => press.pipe(Effect.provide(live(env({ ...vars, REX_BIN_DIR: dir, PATH: dir }))))

effectTest(
  "Rex's tool is told the block as the session (-s) and as the anchor (-b), and the session when Rex gave one",
  Effect.scoped(
    Effect.gen(function* () {
      const { dir, calls } = yield* host
      expect(yield* through(dir, { REX_BLOCK: "block:tui" })).toBe("opened block:new")
      expect(yield* through(dir, { REX_SESSION: "session:old", REX_BLOCK: "block:tui" })).toBe("opened block:new")
      expect(yield* calls).toEqual([
        "split -s block:tui -b block:tui --split=right --ratio=40 --label=leaf --focus=false -c /w --json -- leaf open /w/a.md",
        "split -s session:old -b block:tui --split=right --ratio=40 --label=leaf --focus=false -c /w --json -- leaf open /w/a.md",
      ])
    }),
  ).pipe(Effect.provide(hostServices)),
  hangGuard("in-memory"),
)
