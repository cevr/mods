// @reads all
// @reads-reason subprocess reads at scripts/postcreate.test.ts: runs bun scripts/postcreate.ts against a scratch workspace, base anchor, and scratch HOME
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { argv } from "bun"
import { Effect, FileSystem, Option, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { it } from "effect-bun-test"
import { gitInit, withProcessEnv } from "../tests/git-repo.ts"
import { hangGuard } from "../tests/hang-guard.ts"
import { matchingInput } from "../tests/read-path.ts"

const [bun = "bun"] = argv
const ROOT = new URL("..", import.meta.url)
const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

const writeFile = (file: string, body = "{}") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, body)
  })

const makeFork = (dir: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    yield* writeFile(path.join(dir, "packages/tui/package.json"))
    for (const name of ["@opencode/plugin", "solid-js", "effect"])
      yield* writeFile(path.join(dir, "packages/tui/node_modules", name, "package.json"))
    yield* writeFile(path.join(dir, "packages/util/node_modules/@effect/platform-node/package.json"))
    yield* writeFile(path.join(dir, "packages/tui/test/package.json"))
    yield* writeFile(path.join(dir, "packages/protocol/package.json"))
    return dir
  })

const setupWorkspace = (dir: string, name = "workspace") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(ROOT)
    const workspace = path.join(dir, name)
    yield* writeFile(path.join(workspace, "sim-tui/package.json"))
    yield* fs.makeDirectory(path.join(workspace, "scripts"), { recursive: true })
    for (const file of ["link-fork.ts", "fork.ts", "postcreate.ts"])
      yield* fs.copyFile(
        matchingInput("scripts/{link-fork.ts,fork.ts,postcreate.ts}", `scripts/${file}`),
        path.join(workspace, "scripts", file),
      )
    yield* fs.symlink(path.join(root, "node_modules"), path.join(workspace, "node_modules"))
    return workspace
  })

const runCmd = (cwd: string, cmd: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(cmd, [...args], {
        cwd,
        env,
        extendEnv: true,
        stdin: "ignore",
        forceKillAfter: "15 seconds",
      }),
    )
    const [out, err, code] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: 3 })
    return { out, err, code: Number(code) }
  }).pipe(Effect.scoped)

const runHook = (
  workspace: string,
  home: string,
  anchors: string,
  dev: Option.Option<string> = Option.none(),
  workSource: Option.Option<string> = Option.none(),
) =>
  runCmd(workspace, bun, ["scripts/postcreate.ts"], {
    HOME: home,
    OPENCODE_FORK_ANCHORS: anchors,
    OPENCODE_DEV: Option.getOrElse(dev, () => ""),
    WORK_SOURCE: Option.getOrElse(workSource, () => ""),
  })

describe("work postcreate hook (scripts/postcreate.ts)", () => {
  it.live.layer(BunServices.layer)(
    "links the fork into sim-tui when OPENCODE_DEV is set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "postcreate-env-" })
        const home = path.join(dir, "home")
        yield* fs.makeDirectory(home, { recursive: true })
        const workspace = yield* setupWorkspace(dir)
        const fork = yield* makeFork(path.join(dir, "fork"))
        const ran = yield* runHook(workspace, home, path.join(dir, "anchors"), Option.some(fork))
        expect(ran).toEqual({ out: "", err: "", code: 0 })
        expect(yield* fs.exists(path.join(workspace, "sim-tui/node_modules/@effect/platform-node/package.json"))).toBe(true)
        expect(yield* fs.exists(path.join(workspace, "sim-tui/node_modules/@opencode-tui/test/package.json"))).toBe(true)
      }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(BunServices.layer)(
    "links the base checkout's anchored fork when OPENCODE_DEV is unset (via WORK_SOURCE and git worktree)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "postcreate-base-" })
        const home = path.join(dir, "home")
        const anchors = path.join(dir, "anchors")
        yield* fs.makeDirectory(home, { recursive: true })
        const fork = yield* makeFork(path.join(dir, "fork"))

        // Base checkout linked to the fork, creating its anchor under scratch OPENCODE_FORK_ANCHORS.
        const base = yield* setupWorkspace(dir, "home/code/mods")
        const linkBase = yield* runCmd(base, bun, ["scripts/link-fork.ts"], { HOME: home, OPENCODE_FORK_ANCHORS: anchors, OPENCODE_DEV: fork })
        expect(linkBase.code).toBe(0)

        // Case A: work clone where WORK_SOURCE names the base checkout.
        const workLane = yield* setupWorkspace(dir, "home/work/lane-a")
        const ranWork = yield* runHook(workLane, home, anchors, Option.none(), Option.some(base))
        expect(ranWork).toEqual({ out: "", err: "", code: 0 })
        expect(yield* fs.realPath(path.join(workLane, "sim-tui/node_modules/@effect/platform-node"))).toBe(
          yield* fs.realPath(path.join(fork, "packages/util/node_modules/@effect/platform-node")),
        )

        // Case B: linked working tree where WORK_SOURCE is unset and git rev-parse --git-common-dir names the base's .git.
        const gitEnv = {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
        }
        yield* Effect.sync(() => gitInit(base, ["-q", "-b", "main"], withProcessEnv(gitEnv)))
        const wtLane = yield* setupWorkspace(dir, "home/work/lane-wt")
        const wtAdmin = path.join(base, ".git/worktrees/lane-wt")
        yield* writeFile(path.join(wtAdmin, "HEAD"), "ref: refs/heads/main\n")
        yield* writeFile(path.join(wtAdmin, "commondir"), "../..\n")
        yield* writeFile(path.join(wtAdmin, "gitdir"), `${wtLane}/.git\n`)
        yield* writeFile(path.join(wtLane, ".git"), `gitdir: ${wtAdmin}\n`)
        const ranWt = yield* runHook(wtLane, home, anchors)
        expect(ranWt).toEqual({ out: "", err: "", code: 0 })
        expect(yield* fs.realPath(path.join(wtLane, "sim-tui/node_modules/@effect/platform-node"))).toBe(
          yield* fs.realPath(path.join(fork, "packages/util/node_modules/@effect/platform-node")),
        )
      }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(BunServices.layer)(
    "prints one clear line and exits 0 when neither OPENCODE_DEV nor a base anchor resolves",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "postcreate-miss-" })
        const home = path.join(dir, "home")
        yield* fs.makeDirectory(home, { recursive: true })
        const workspace = yield* setupWorkspace(dir)
        const ran = yield* runHook(workspace, home, path.join(dir, "anchors"))
        expect(ran.code).toBe(0)
        expect(ran.err).toBe("")
        const lines = ran.out.trim().split("\n")
        expect(lines.length).toBe(1)
        expect(lines[0]).toContain("postcreate: fork link skipped")
        expect(yield* fs.exists(path.join(workspace, "sim-tui/node_modules/@effect/platform-node"))).toBe(false)

        // Also when OPENCODE_DEV is set to a non-existent fork path.
        const ranBad = yield* runHook(workspace, home, path.join(dir, "anchors"), Option.some("/nonexistent/loop-probe-x/fork"))
        expect(ranBad.code).toBe(0)
        expect(ranBad.err).toBe("")
        const badLines = ranBad.out.trim().split("\n")
        expect(badLines.length).toBe(1)
        expect(badLines[0]).toContain("postcreate: fork link skipped")
      }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})
