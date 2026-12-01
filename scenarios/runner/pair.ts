// The pair the scenarios run: the fork's compiled build and this repository's plugin tree for it, made once in the
// run's folder, or taken from an earlier run's compiled folder (`--resume-compiled`). The fork is cloned into the
// scratch (its checkout is only read), installed and compiled there, one compile on the host at a time; the tree is
// made the way the update makes one (mods/update/filestore/trees.ts) from this repository's HEAD, and every step runs
// with OPENCODE_DEV naming the fork and OPENCODE_FORK_ANCHORS inside the run's folder, never the owner's.
import { Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { buildName } from "../../mods/update/builds.ts"
import { make } from "../../mods/update/filestore/trees.ts"
import { settingsFor, treeOptions } from "../../mods/update/process/install.ts"
import { shareDir } from "../../mods/update/settings.ts"
import { ScenarioFailed } from "./scenario.ts"
import { exec } from "./server.ts"

/** A compiled pair: the build, its tree, and the heads they were made at. */
export const Built = Schema.Struct({
  binary: Schema.String,
  tree: Schema.String,
  bun: Schema.String,
  forkHead: Schema.String,
  modsHead: Schema.String,
})
export type Built = typeof Built.Type
const Manifest = Schema.fromJsonString(Built)

/** What a build is given. */
export interface BuildInput {
  readonly fork: string
  readonly repo: string
  readonly run: string
  readonly scratch: string
  readonly bun: string
  /** The caller's home: Bun's install cache is there. */
  readonly home: string
}

/** The disk the run writes to must keep this many GiB free. */
export const DISK_FLOOR_GIB = 8

/** The step environment: the system folders and Bun, a scratch home, the fork and its anchors. */
const buildEnv = (input: BuildInput) => ({
  HOME: `${input.scratch}/build-home`,
  PATH: `${input.bun.split("/").slice(0, -1).join("/")}:/usr/bin:/bin:/usr/sbin:/sbin`,
  TMPDIR: `${input.scratch}/tmp`,
  LANG: "en_US.UTF-8",
  OPENCODE_DEV: input.fork,
  OPENCODE_FORK_ANCHORS: `${input.run}/opencode-fork`,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  BUN_INSTALL_CACHE_DIR: `${input.home}/.bun/install/cache`,
})

/** Free GiB on the run's disk (`df -Pk`). */
export const freeGib = (dir: string) =>
  Effect.map(exec("disk", "/bin/df", ["-Pk", dir], { cwd: dir, env: {} }), (said) => Number(said.trim().split("\n").at(-1)?.split(/\s+/)[3] ?? "0") / 2 ** 20)

/** Fails when the run's disk is under the floor. */
export const checkDisk = (dir: string) =>
  Effect.flatMap(freeGib(dir), (gib) =>
    Effect.when(Effect.fail(new ScenarioFailed({ step: "disk", reason: `${gib.toFixed(1)} GiB free, under ${DISK_FLOOR_GIB}: stopped` })), Effect.succeed(gib < DISK_FLOOR_GIB)),
  )

/** Waits while another compile runs on the host (`script/build.ts`), at most 30 minutes. */
const otherCompile = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const code = yield* spawner.exitCode(ChildProcess.make("/usr/bin/pgrep", ["-f", "packages/cli/script/build.ts"], { stdin: "ignore", stdout: "ignore", forceKillAfter: "3 seconds" }))
  return code === 0
})

const waitForCompiles = otherCompile.pipe(
  Effect.filterOrFail(
    (running) => !running,
    () => new ScenarioFailed({ step: "compile", reason: "another compile runs on the host" }),
  ),
  Effect.retry({ schedule: Schedule.spaced("10 seconds"), times: 180 }),
  Effect.mapError((cause) => new ScenarioFailed({ step: "compile", reason: String(cause) })),
)

const head = (dir: string, env: Record<string, string>) => Effect.map(exec("head", "git", ["-C", dir, "rev-parse", "HEAD"], { cwd: dir, env }), (said) => said.trim())

/** The version a build of `forkHead` with mods `modsHead` is named, as the update names a tree build. */
export const versionOf = (forkHead: string, modsHead: string) => `2.4.3-prime.${forkHead.slice(0, 8)}.${modsHead.slice(0, 8)}.tree`

/** Clones, installs and compiles the fork; makes the tree; writes `<run>/compiled/compiled.json`. */
export const build = Effect.fn("scenarios.build")(function* (input: BuildInput) {
  const fs = yield* FileSystem.FileSystem
  const env = buildEnv(input)
  yield* Effect.forEach([env.HOME, env.TMPDIR], (dir) => fs.makeDirectory(dir, { recursive: true }), { discard: true }).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "build", reason: String(cause) })))
  yield* checkDisk(input.run)
  const [forkHead, modsHead] = yield* Effect.all([head(input.fork, env), head(input.repo, env)], { concurrency: 2 })
  const clone = `${input.scratch}/fork`
  yield* exec("clone", "git", ["clone", "-q", "--shared", "--no-checkout", input.fork, clone], { cwd: input.scratch, env })
  yield* exec("clone", "git", ["-C", clone, "checkout", "-q", "--detach", forkHead], { cwd: input.scratch, env })
  yield* exec("install", "nice", ["-n", "10", input.bun, "install", "--frozen-lockfile"], { cwd: clone, env })
  yield* waitForCompiles
  yield* checkDisk(input.run)
  const version = versionOf(forkHead, modsHead)
  yield* exec("compile", "nice", ["-n", "10", input.bun, "run", "script/build.ts", "--single", "--skip-install", "--skip-web-ui"], {
    cwd: `${clone}/packages/cli`,
    env: { ...env, OPENCODE_CHANNEL: "latest", OPENCODE_VERSION: version },
  })
  const compiled = `${input.run}/compiled`
  const home = `${compiled}/home`
  const share = shareDir(home)
  yield* fs.makeDirectory(share, { recursive: true }).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "tree", reason: String(cause) })))
  const state = `${home}/.local/state`
  const settings = settingsFor({ host: "scenarios", home, state, checkout: input.repo, fork: input.fork, bun: input.bun, resident: `${state}/opencode-prime/resident`, launcher: `${home}/.local/bin/opencode` })
  const tree = yield* make(treeOptions(settings, env, home, process.pid), version, modsHead).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "tree", reason: String(cause) })))
  const binary = `${share}/${buildName(version)}`
  const built: Built = { binary, tree, bun: input.bun, forkHead, modsHead }
  yield* Effect.all([
    fs.copyFile(`${clone}/packages/cli/dist/cli-${platformOf()}/bin/opencode`, binary),
    fs.writeFileString(`${compiled}/compiled.json`, `${Schema.encodeSync(Manifest)(built)}\n`),
  ]).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "compiled", reason: String(cause) })))
  yield* fs.chmod(binary, 0o755).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "compiled", reason: String(cause) })))
  return built
})

/** The compiled build's platform folder: `darwin-arm64`, `linux-x64`. */
const platformOf = () => `${process.platform}-${process.arch}`

/** An earlier run's compiled pair: `<dir>/compiled.json`, its build and its tree still there. */
export const resume = Effect.fn("scenarios.resume")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(`${dir}/compiled.json`).pipe(Effect.mapError(() => new ScenarioFailed({ step: "resume", reason: `no compiled.json in ${dir}` })))
  const built = yield* Schema.decodeUnknownEffect(Manifest)(text).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "resume", reason: String(cause) })))
  const there = yield* Effect.all([fs.exists(built.binary), fs.exists(`${built.tree}/config/opencode.json`)]).pipe(Effect.orElseSucceed(() => [false, false]))
  if (!there.every(Boolean)) return yield* new ScenarioFailed({ step: "resume", reason: `${dir} lacks its build or its tree` })
  return built
})

/** The tree's compiled folder from a `--resume-compiled` argument: the run folder or its `compiled`. */
export const compiledDir = (given: string) => Option.getOrElse(Option.liftPredicate(given, (dir) => dir.endsWith("/compiled")), () => `${given}/compiled`)
