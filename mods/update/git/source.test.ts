// @reads all
// @reads-reason subprocess reads at mods/update/git/source.test.ts: spawnSync(["rm", "-rf", root, home])
import { describe, expect, test } from "bun:test"
import { env as hostEnv, spawnSync, write } from "bun"
import { Effect, Exit, Option } from "effect"
import { Source } from "../service.ts"
import * as SourceLive from "./source.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"


/** Git with no config of the owner's: no signing, no hooks, a fixed identity. */
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
}

const sh = (cwd: string, command: ReadonlyArray<string>) => {
  const ran = spawnSync([...command], { cwd, env: GIT_ENV, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  return { code: ran.exitCode, out: ran.stdout.toString().trim() }
}

const files = (root: string, entries: ReadonlyArray<readonly [string, string]>) =>
  Effect.forEach(entries, ([path, text]) => Effect.promise(() => write(`${root}/${path}`, text, { createPath: true })), { discard: true })

describe("the host's commands, over the checkout as it stands", () => {
  test("M1: the mods checkout holds no host's commands script, so no host runs one from it", () => {
    expect(SourceLive.binScript("linux")).toEqual(Option.none())
    expect(SourceLive.binScript("darwin")).toEqual(Option.none())
  })

  /**
   * A scratch live checkout and an installed tree, each with its own `workbox/install-bin.sh` that writes
   * where it ran into `ran` under HOME: the checkout's is the stale one a lagging checkout holds.
   */
  const marker = (from: string) => `#!/bin/sh\nprintf '%s %s\\n' ${from} "$*" >>"$HOME/ran"\n`
  const placesOfWorkbox = (treeFiles: ReadonlyArray<readonly [string, string]>) =>
    Effect.gen(function* () {
      const dir = sh(".", ["mktemp", "-d", "-t", "update-source-workbox"]).out
      yield* files(`${dir}/checkout`, [["workbox/install-bin.sh", marker("checkout")]])
      yield* files(`${dir}/tree`, treeFiles)
      sh(dir, ["mkdir", "-p", "home"])
      return { dir, checkout: `${dir}/checkout`, tree: `${dir}/tree`, home: `${dir}/home` }
    })

  const workboxCommands = (places: { readonly checkout: string; readonly tree: string; readonly home: string }) =>
    Effect.gen(function* () {
      return yield* (yield* Source).commands
    }).pipe(
      Effect.provide(SourceLive.layer({ root: places.checkout, tree: places.tree, env: { ...GIT_ENV, HOME: places.home, PATH: hostEnv.PATH ?? "" }, bin: Option.some(SourceLive.WORKBOX_BIN) })),
      Effect.exit,
    )

  test("on the workbox the commands come from the installed tree, never from the live checkout as it stands", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const places = yield* placesOfWorkbox([["workbox/install-bin.sh", marker("tree")]])
        expect(Exit.isSuccess(yield* workboxCommands(places))).toBe(true)
        expect(sh(places.home, ["cat", "ran"]).out).toBe("tree --apply")
        spawnSync(["rm", "-rf", places.dir])
      }),
    ), hangGuard("installer"))

  test("a commands script that refuses (a file it will not install, a ~/.zshenv of the owner's) fails the commands with what it said, which the handoff logs", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const said = "install-bin: refused /t/workbox/zshenv: zsh -n fails"
        const places = yield* placesOfWorkbox([["workbox/install-bin.sh", `#!/bin/sh\nprintf '%s\\n' '${said}' >&2\nexit 1\n`]])
        const failure = Exit.findErrorOption(yield* workboxCommands(places))
        expect(Option.map(failure, (failed) => failed.message)).toEqual(Option.some(said))
        spawnSync(["rm", "-rf", places.dir])
      }),
    ), hangGuard("installer"))

  test("an installed tree with no workbox/ (a build from before it held one) fails the commands loudly, naming the tree, and runs the checkout's neither", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const places = yield* placesOfWorkbox([["opencode/package.json", "{}\n"]])
        const failure = Exit.findErrorOption(yield* workboxCommands(places))
        expect(Option.map(failure, (failed) => failed.message)).toEqual(Option.some(`${places.tree}/workbox/install-bin.sh is not in the installed tree`))
        expect(sh(places.home, ["test", "-e", "ran"]).code).not.toBe(0)
        spawnSync(["rm", "-rf", places.dir])
      }),
    ), hangGuard("installer"))

  test("a host with no script runs nothing", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Source).commands
      }).pipe(Effect.provide(SourceLive.layer({ root: "/nonexistent/loop-probe-x", env: { PATH: hostEnv.PATH ?? "" }, bin: Option.none(), tree: "/nonexistent/loop-probe-x/current.plugins" })), Effect.exit, Effect.map((exit) => expect(Exit.isSuccess(exit)).toBe(true))),
    ))
})
