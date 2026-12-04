// LeafPane on a host that has no Leaf (measured on bite-cristian-hel,
// 2026-12-04: no `leaf` on the TUI's PATH or the login shell's). A split
// there would open a pane whose program is not found and closes at once, under
// a toast that says Leaf opened. So with no `leaf` on the TUI's PATH a press
// asks Rex for nothing and ends NoLeaf; with one it splits as before. On a
// stand-in tool that logs its arguments; never a real Rex or Leaf.
import { expect } from "bun:test"
import { Effect, FileSystem, Option, Path, Result } from "effect"
import { hostServices } from "../../../sim/host-services.ts"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { LeafPane, live } from "./leaf-pane.ts"

/** Rex's stand-in tool (mods/rex/process/fake-rex.sh), from the workspace root the tests run in. */
const FAKE = "mods/rex/process/fake-rex.sh"

const env = (vars: Readonly<Record<string, string>>) => (name: string) => Option.fromNullishOr(vars[name])

/** One press's open of /w/a.md: "opened <the new block>" or the failure's tag. */
const press = Effect.gen(function* () {
  const pane = yield* LeafPane
  return Result.match(yield* Effect.result(pane.open(["open", "/w/a.md"], "/w")), { onSuccess: (made) => `opened ${made}`, onFailure: (failure) => failure._tag })
})

/** A scratch folder holding Rex's stand-in tool (its calls logged), a folder `has` with a program named leaf and a folder `lacks` without one. */
const host = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const fake = (yield* Path.Path).resolve(FAKE)
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-pane-no-leaf-" })
  const log = `${dir}/log`
  yield* fs.writeFileString(log, "")
  yield* fs.writeFileString(`${dir}/rex`, `#!/bin/sh\nFAKE_REX_LOG='${log}' FAKE_REX_MODE='ok' exec '${fake}' "$@"\n`)
  yield* fs.chmod(`${dir}/rex`, 0o755)
  yield* fs.makeDirectory(`${dir}/has`)
  yield* fs.makeDirectory(`${dir}/lacks`)
  yield* fs.writeFileString(`${dir}/has/leaf`, "#!/bin/sh\nexit 0\n")
  yield* fs.chmod(`${dir}/has/leaf`, 0o755)
  return { dir, calls: Effect.map(fs.readFileString(log), (text) => text.split("\n").filter((line) => line !== "")) }
})

/** A press in a Rex pane through the tool at `dir`, the TUI's PATH being `path`. */
const through = (dir: string, path: string) => press.pipe(Effect.provide(live(env({ REX_SESSION: "session:old", REX_BLOCK: "block:tui", REX_BIN_DIR: dir, PATH: path }))))

effectTest(
  "with no leaf on the TUI's PATH a press asks Rex for nothing and says so; with one it splits",
  Effect.scoped(
    Effect.gen(function* () {
      const { dir, calls } = yield* host
      expect(yield* through(dir, `${dir}/lacks`)).toBe("NoLeaf")
      expect(yield* calls).toEqual([])
      expect(yield* through(dir, `${dir}/lacks:${dir}/has`)).toBe("opened block:new")
      expect(yield* calls).toEqual(["split -s session:old -b block:tui --split=right --ratio=40 --label=leaf --focus=false -c /w --json -- leaf open /w/a.md"])
    }),
  ).pipe(Effect.provide(hostServices)),
  hangGuard("in-memory"),
)
