// @reads all
// @reads-reason subprocess reads at scripts/postcreate.test.ts: runs sh scripts/postcreate.sh against a scratch workspace and scratch HOME
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { it } from "effect-bun-test"
import { hangGuard } from "../tests/hang-guard.ts"
import { matchingInput } from "../tests/read-path.ts"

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

const setupWorkspace = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(ROOT)
    const workspace = path.join(dir, "workspace")
    yield* writeFile(path.join(workspace, "sim-tui/package.json"))
    yield* fs.makeDirectory(path.join(workspace, "scripts"), { recursive: true })
    for (const name of ["link-fork.ts", "fork.ts", "postcreate.sh"])
      yield* fs.copyFile(
        matchingInput("scripts/{link-fork.ts,fork.ts,postcreate.sh}", `scripts/${name}`),
        path.join(workspace, "scripts", name),
      )
    yield* fs.symlink(path.join(root, "node_modules"), path.join(workspace, "node_modules"))
    return workspace
  })

const runHook = (workspace: string, home: string, anchors: string, dev: Option.Option<string> = Option.none()) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const env = {
      HOME: home,
      OPENCODE_FORK_ANCHORS: anchors,
      PATH: "/Users/cvr/.bun/bin:/usr/bin:/bin",
      ...Option.match(dev, { onNone: () => ({}), onSome: (OPENCODE_DEV) => ({ OPENCODE_DEV }) }),
    }
    const child = yield* spawner.spawn(
      ChildProcess.make("sh", ["scripts/postcreate.sh"], {
        cwd: workspace,
        env,
        extendEnv: true,
        stdin: "ignore",
        forceKillAfter: "5 seconds",
      }),
    )
    const [out, err, code] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: 3 })
    return { out, err, code: Number(code) }
  }).pipe(Effect.scoped)

describe("work postcreate hook (scripts/postcreate.sh)", () => {
  it.live.layer(BunServices.layer)(
    "prints one clear line and exits 0 when neither OPENCODE_DEV nor the default fork resolves",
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
      }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(BunServices.layer)(
    "links the fork into sim-tui when OPENCODE_DEV resolves",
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
    "links the default fork location when OPENCODE_DEV is unset or unresolvable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "postcreate-default-" })
        const home = path.join(dir, "home")
        const workspace = yield* setupWorkspace(dir)
        yield* makeFork(path.join(home, "Developer/personal/.rifts/opencode/prime-look"))
        const ran = yield* runHook(workspace, home, path.join(dir, "anchors"), Option.some("/nonexistent/loop-probe-x/fork"))
        expect(ran).toEqual({ out: "", err: "", code: 0 })
        expect(yield* fs.exists(path.join(workspace, "sim-tui/node_modules/@effect/platform-node/package.json"))).toBe(true)
      }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})
