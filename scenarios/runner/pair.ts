// The pair the scenarios run: the fork's compiled build and this repository's plugin tree for it, from the host's pair
// cache (scenarios/runner/cache.ts: made once per fork commit and once per mods commit, then reused by every run), or
// taken from an earlier run's compiled folder (`--resume-compiled`). The fork is cloned into the cache entry (its
// checkout is only read), installed and compiled there, one compile on the host at a time; the tree is made the way
// the update makes one (mods/update/filestore/trees.ts) from the mods commit, and every step runs with OPENCODE_DEV
// naming the fork and OPENCODE_FORK_ANCHORS inside the entry, never the owner's.
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { make } from "../../mods/update/filestore/trees.ts"
import { settingsFor, treeOptions } from "../../mods/update/process/install.ts"
import { shareDir } from "../../mods/update/settings.ts"
import { buildKey, treeKey, withLock } from "./cache.ts"
import { ScenarioFailed } from "./scenario.ts"
import { exec, ptyOf, rgOf } from "./server.ts"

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

/**
 * Fails at once while another compile runs on the host (`script/build.ts`): one compile at a time, and a run never
 * waits on one it did not start; the cache's own makes are serialized by its lock (cache.ts).
 */
const otherCompile = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const code = yield* spawner.exitCode(ChildProcess.make("/usr/bin/pgrep", ["-f", "packages/cli/script/build.ts"], { stdin: "ignore", stdout: "ignore", forceKillAfter: "3 seconds" }))
  return code === 0
})

const waitForCompiles = otherCompile.pipe(
  Effect.mapError((cause) => new ScenarioFailed({ step: "compile", reason: String(cause) })),
  Effect.filterOrFail(
    (running) => !running,
    () => new ScenarioFailed({ step: "compile", reason: "another compile runs on the host; run again when it ends (the cache keeps every part already made)" }),
  ),
)

const head = (dir: string, env: Record<string, string>) => Effect.map(exec("head", "git", ["-C", dir, "rev-parse", "HEAD"], { cwd: dir, env }), (said) => said.trim())

/** The version a tree of `forkHead` with mods `modsHead` is named, as the update names a tree build. */
export const versionOf = (forkHead: string, modsHead: string) => `2.4.3-prime.${forkHead.slice(0, 8)}.${modsHead.slice(0, 8)}.tree`

/** The version the cached build of `forkHead` carries: the fork's alone, so every mods commit runs on the one build. */
export const buildVersionOf = (forkHead: string) => `2.4.3-prime.${forkHead.slice(0, 8)}`

/** A pair from the cache, and how it was had: `reused` when both parts were there, else what was made. */
export interface Cached {
  readonly built: Built
  readonly how: string
}

const BuildRecord = Schema.fromJsonString(Schema.Struct({ forkHead: Schema.String, binary: Schema.String }))
const TreeRecord = Schema.fromJsonString(Schema.Struct({ modsHead: Schema.String, forkHead: Schema.String, tree: Schema.String }))

/** Whether the manifest at `file` is there: an entry is whole only once its manifest is written, last. */
const whole = (file: string) => Effect.flatMap(FileSystem.FileSystem, (fs: FileSystem.FileSystem) => fs.exists(file).pipe(Effect.orElseSucceed(() => false)))

/** Clones, installs and compiles the fork at `forkHead` into the cache entry `dir` (under the lock); answers the binary. */
const compileInto = Effect.fn("scenarios.compile")(function* (input: BuildInput, forkHead: string, dir: string) {
  const fs = yield* FileSystem.FileSystem
  const scratch = `${dir}/making`
  const env = buildEnv({ ...input, scratch })
  yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
  yield* Effect.forEach([env.HOME, env.TMPDIR], (each) => fs.makeDirectory(each, { recursive: true }), { discard: true }).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "build", reason: String(cause) })))
  const clone = `${scratch}/fork`
  yield* exec("clone", "git", ["clone", "-q", "--shared", "--no-checkout", input.fork, clone], { cwd: scratch, env })
  yield* exec("clone", "git", ["-C", clone, "checkout", "-q", "--detach", forkHead], { cwd: scratch, env })
  yield* exec("install", "nice", ["-n", "10", input.bun, "install", "--frozen-lockfile"], { cwd: clone, env })
  yield* waitForCompiles
  yield* checkDisk(input.run)
  yield* exec("compile", "nice", ["-n", "10", input.bun, "run", "script/build.ts", "--single", "--skip-install", "--skip-web-ui"], {
    cwd: `${clone}/packages/cli`,
    env: { ...env, OPENCODE_CHANNEL: "latest", OPENCODE_VERSION: buildVersionOf(forkHead) },
  })
  const binary = `${dir}/opencode`
  yield* fs.copyFile(`${clone}/packages/cli/dist/cli-${platformOf()}/bin/opencode`, binary).pipe(Effect.andThen(fs.chmod(binary, 0o755)), Effect.mapError((cause) => new ScenarioFailed({ step: "compiled", reason: String(cause) })))
  // The pty helper the build embeds, kept beside it (`ptyOf`): every start runs this file, none writes its own.
  const script = yield* Effect.flatMap(Path.Path, (path) => path.fromFileUrl(new URL("./pty-source.ts", import.meta.url))).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "pty", reason: String(cause) })))
  const ptySource = (yield* exec("pty", input.bun, [script, clone], { cwd: clone, env })).trim()
  yield* Effect.forEach(Option.toArray(Option.liftPredicate(ptySource, (source) => source !== "")), (source) =>
    fs.copyFile(source, ptyOf(binary)).pipe(Effect.andThen(fs.chmod(ptyOf(binary), 0o755)), Effect.mapError((cause) => new ScenarioFailed({ step: "compiled", reason: String(cause) }))),
  )
  // The ripgrep the build embeds, kept beside it too (`rgOf`): every start finds it on its PATH, so none copies the
  // embedded one into its home. A fork whose build embeds none answers empty, and its starts go as before.
  const rgScript = yield* Effect.flatMap(Path.Path, (path) => path.fromFileUrl(new URL("./rg-source.ts", import.meta.url))).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "rg", reason: String(cause) })))
  const rgSource = (yield* exec("rg", input.bun, [rgScript, clone], { cwd: clone, env })).trim()
  yield* Effect.forEach(Option.toArray(Option.liftPredicate(rgSource, (source) => source !== "")), (source) =>
    fs.copyFile(source, rgOf(binary)).pipe(Effect.andThen(fs.chmod(rgOf(binary), 0o755)), Effect.mapError((cause) => new ScenarioFailed({ step: "compiled", reason: String(cause) }))),
  )
  yield* exec("cleanup", "/bin/chmod", ["-R", "u+w", scratch], { cwd: "/", env: {} }).pipe(Effect.ignore)
  yield* fs.remove(scratch, { recursive: true, force: true }).pipe(Effect.ignore)
  yield* fs.writeFileString(`${dir}/build.json`, `${Schema.encodeSync(BuildRecord)({ forkHead, binary })}\n`).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "compiled", reason: String(cause) })))
  return binary
})

/** Makes the plugin tree of mods `modsHead` into the cache entry `dir` the way the update makes one (under the lock). */
const treeInto = Effect.fn("scenarios.tree")(function* (input: BuildInput, forkHead: string, modsHead: string, dir: string) {
  const fs = yield* FileSystem.FileSystem
  const env = buildEnv({ ...input, scratch: `${dir}/making` })
  yield* exec("cleanup", "/bin/chmod", ["-R", "u+w", dir], { cwd: "/", env: {} }).pipe(Effect.ignore)
  yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
  const home = `${dir}/home`
  yield* Effect.forEach([env.HOME, env.TMPDIR, shareDir(home)], (each) => fs.makeDirectory(each, { recursive: true }), { discard: true }).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "tree", reason: String(cause) })))
  const state = `${home}/.local/state`
  const settings = settingsFor({ host: "scenarios", home, state, checkout: input.repo, fork: input.fork, bun: input.bun, resident: `${state}/opencode-prime/resident`, launcher: `${home}/.local/bin/opencode` })
  const tree = yield* make(treeOptions(settings, env, home, process.pid), versionOf(forkHead, modsHead), modsHead).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "tree", reason: String(cause) })))
  yield* fs.remove(`${dir}/making`, { recursive: true, force: true }).pipe(Effect.ignore)
  yield* fs.writeFileString(`${dir}/tree.json`, `${Schema.encodeSync(TreeRecord)({ modsHead, forkHead, tree })}\n`).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "tree", reason: String(cause) })))
  return tree
})

/** The heads a pair is asked at: the fork's and the mods commit's (`modsCommit`, else the repository's HEAD). */
const headsOf = (input: BuildInput, modsCommit: Option.Option<string>, forkCommit: Option.Option<string>) =>
  Effect.gen(function* () {
    const env = buildEnv(input)
    const forkHead = yield* Option.match(forkCommit, {
      onNone: () => head(input.fork, env),
      onSome: (commit) => Effect.map(exec("head", "git", ["-C", input.fork, "rev-parse", "--verify", `${commit}^{commit}`], { cwd: input.fork, env }), (said) => said.trim()),
    })
    const modsHead = yield* Option.match(modsCommit, {
      onNone: () => head(input.repo, env),
      onSome: (commit) => Effect.map(exec("head", "git", ["-C", input.repo, "rev-parse", "--verify", `${commit}^{commit}`], { cwd: input.repo, env }), (said) => said.trim()),
    })
    return { forkHead, modsHead }
  })

/**
 * The pair for fork `forkCommit` (else the fork checkout's HEAD) and mods `modsCommit` (else the repository's HEAD), from the cache at `cache`: each part
 * missing there is made under the host's lock (one make at a time) and then reused by every later run.
 */
export const cachedPair = Effect.fn("scenarios.cachedPair")(function* (input: BuildInput, cache: string, modsCommit: Option.Option<string>, forkCommit: Option.Option<string> = Option.none()) {
  const fs = yield* FileSystem.FileSystem
  const { forkHead, modsHead } = yield* headsOf(input, modsCommit, forkCommit)
  const inputs = { forkHead, modsHead, bunVersion: process.versions.bun, platform: process.platform, arch: process.arch }
  const keys = Option.all([buildKey(inputs), treeKey(inputs)])
  if (Option.isNone(keys)) return yield* new ScenarioFailed({ step: "cache", reason: `a key field is malformed: fork ${inputs.forkHead}, mods ${inputs.modsHead}, bun ${inputs.bunVersion}, ${inputs.platform}-${inputs.arch}` })
  const [bkey, tkey] = keys.value
  const buildDir = `${cache}/builds/${bkey}`
  const treeDir = `${cache}/trees/${tkey}`
  const have = yield* Effect.all([whole(`${buildDir}/build.json`), whole(`${treeDir}/tree.json`)])
  const made: Array<string> = []
  if (!have.every(Boolean))
    yield* withLock(
      cache,
      process.pid,
      Effect.gen(function* () {
        yield* checkDisk(cache)
        if (!(yield* whole(`${buildDir}/build.json`))) yield* compileInto(input, forkHead, buildDir).pipe(Effect.tap(() => Effect.sync(() => made.push("build"))))
        if (!(yield* whole(`${treeDir}/tree.json`))) yield* treeInto(input, forkHead, modsHead, treeDir).pipe(Effect.tap(() => Effect.sync(() => made.push("tree"))))
      }),
    )
  const tree = yield* fs.readFileString(`${treeDir}/tree.json`).pipe(Effect.flatMap(Schema.decodeUnknownEffect(TreeRecord)), Effect.mapError((cause) => new ScenarioFailed({ step: "cache", reason: String(cause) })))
  const built: Built = { binary: `${buildDir}/opencode`, tree: tree.tree, bun: input.bun, forkHead, modsHead }
  return { built, how: Option.getOrElse(Option.map(Option.liftPredicate(made.join(" and "), (said) => said !== ""), (said) => `made ${said} in ${cache}`), () => `reused ${cache}`) } satisfies Cached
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
