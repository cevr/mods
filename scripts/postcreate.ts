// Work postcreate hook (work.toml): links the OpenCode fork into a new lane's packages.
// Uses OPENCODE_DEV when set; otherwise reads the fork anchor of the lane's base checkout
// (from WORK_SOURCE or git rev-parse --git-common-dir) in OPENCODE_FORK_ANCHORS.
// Prints one clear line and exits 0 when no fork resolves so lane creation still succeeds.
import { argv } from "bun"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Config, Console, Effect, FileSystem, Option, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ANCHORS, FORK_MODULES, readyFork } from "./fork.ts"

const [bun = "bun"] = argv
const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

const optionalEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value) => value !== "")),
    Effect.orElseSucceed(() => Option.none<string>()),
  )

const anchorKey = (checkout: string, home: string, path: Path.Path): string => {
  const underHome = path.relative(home, checkout)
  if (underHome.startsWith("..") || path.isAbsolute(underHome)) return checkout.replace(/^[/\\]+/, "")
  return underHome
}

const distinct = (values: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(values)]

const baseCheckout = (root: string, workSource: Option.Option<string>) =>
  Effect.gen(function* () {
    if (Option.isSome(workSource)) return workSource
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make("git", ["rev-parse", "--git-common-dir"], {
        cwd: root,
        stdin: "ignore",
        forceKillAfter: "5 seconds",
      }),
    )
    const [out, code] = yield* Effect.all([text(child.stdout), child.exitCode], { concurrency: 2 })
    if (Number(code) !== 0) return Option.none<string>()
    const common = out.trim()
    if (common === "") return Option.none<string>()
    const base = path.dirname(path.resolve(root, common))
    const realRoot = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => root))
    const realBase = yield* fs.realPath(base).pipe(Effect.orElseSucceed(() => base))
    if (base === root || realBase === realRoot) return Option.none<string>()
    return Option.some(base)
  }).pipe(Effect.scoped)

const forkFromAnchor = (anchor: string, path: Path.Path, fs: FileSystem.FileSystem) =>
  Effect.gen(function* () {
    const target = yield* fs.readLink(anchor).pipe(Effect.option)
    if (Option.isNone(target)) return Option.none<string>()
    const resolved = path.resolve(path.dirname(anchor), target.value)
    const suffix = `${path.sep}${path.normalize(FORK_MODULES)}`
    if (!resolved.endsWith(suffix)) return Option.none<string>()
    return Option.some(resolved.slice(0, -suffix.length))
  })

const forkFromBase = (base: string, home: string, anchorsDir: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const realBase = yield* fs.realPath(base).pipe(Effect.orElseSucceed(() => base))
    const realHome = yield* fs.realPath(home).pipe(Effect.orElseSucceed(() => home))
    const bases = distinct([path.resolve(base), realBase])
    const homes = distinct([path.resolve(home), realHome])
    for (const b of bases) {
      for (const h of homes) {
        const anchor = path.join(anchorsDir, anchorKey(b, h, path), "modules")
        const found = yield* forkFromAnchor(anchor, path, fs)
        if (Option.isSome(found)) return found
      }
    }
    return Option.none<string>()
  })

const linkFork = (root: string, fork: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(bun, [path.join(root, "scripts/link-fork.ts")], {
        cwd: root,
        env: { OPENCODE_DEV: fork },
        extendEnv: true,
        stdin: "ignore",
        forceKillAfter: "30 seconds",
      }),
    )
    const [out, err, code] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: 3 })
    return { out, err, code: Number(code) }
  }).pipe(Effect.scoped)

const resolveFork = (root: string, opencodeDev: Option.Option<string>, workSource: Option.Option<string>, home: string, anchorsDir: string) =>
  Effect.gen(function* () {
    if (Option.isSome(opencodeDev)) return opencodeDev
    const base = yield* baseCheckout(root, workSource)
    if (Option.isNone(base)) return Option.none<string>()
    return yield* forkFromBase(base.value, home, anchorsDir)
  })

export const main = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const opencodeDev = yield* optionalEnv("OPENCODE_DEV")
  const workSource = yield* optionalEnv("WORK_SOURCE")
  const anchorsEnv = yield* optionalEnv("OPENCODE_FORK_ANCHORS")
  const home = Option.getOrElse(yield* optionalEnv("HOME"), () => "/")
  const anchorsDir = Option.getOrElse(anchorsEnv, () => path.join(home, ".local/state", ANCHORS))

  const fork = yield* resolveFork(root, opencodeDev, workSource, home, anchorsDir)
  if (Option.isNone(fork)) {
    yield* Console.log("postcreate: fork link skipped (OPENCODE_DEV unset and base checkout has no fork anchor); lane created without fork links")
    return
  }

  const checked = readyFork(fork.value)
  if ("problem" in checked) {
    yield* Console.log(`postcreate: fork link skipped (${checked.problem}); lane created without fork links`)
    return
  }

  const ran = yield* linkFork(root, checked.fork)
  if (ran.code !== 0) {
    const reason = Arr.head(ran.err.trim().split("\n")).pipe(
      Option.filter((line) => line !== ""),
      Option.orElse(() => Arr.head(ran.out.trim().split("\n")).pipe(Option.filter((line) => line !== ""))),
      Option.getOrElse(() => `link-fork exited ${ran.code}`),
    )
    yield* Console.log(`postcreate: fork link skipped (${reason}); lane created without fork links`)
  }
})

if (import.meta.main) BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)))
