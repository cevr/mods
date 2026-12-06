// The compiled-pair cache, shared by every run, unit and verifier on a host: the fork's compiled build under
// `builds/<build key>` and the plugin tree of a mods commit under `trees/<tree key>`, in a folder outside every
// repository (`MODS_SCENARIOS_CACHE`, else `$XDG_CACHE_HOME/mods-scenarios`, else `~/.cache/mods-scenarios`). A key
// spells every input that changes what it names in full (the whole commit, Bun's version, the platform and the recipe),
// so two inputs that differ never share an entry (scripts/scenario-cache.test.ts). An entry is made in a folder of its
// own and renamed into place with its manifest last: a reader finds a whole entry or none. One make runs at a time on the
// host: the lock is a folder (`lock`) made atomically, holding its owner's pid; a lock whose owner is gone is taken.
import { Effect, FileSystem, Option, PubSub } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { ScenarioFailed } from "./scenario.ts"
import { watchNow } from "./watch-now.ts"
import { exec } from "./server.ts"

/** The recipe a build follows (pair.ts): raised whenever how a build or a tree is made changes, so no older entry answers. */
export const RECIPE = 3

/** What a compiled build depends on. */
export interface BuildInputs {
  readonly forkHead: string
  readonly bunVersion: string
  readonly platform: string
  readonly arch: string
}

/** What a plugin tree depends on: the mods commit it is made of, the fork it is made beside, and the Bun that installs it. */
export interface TreeInputs {
  readonly modsHead: string
  readonly forkHead: string
  readonly bunVersion: string
  readonly platform: string
  readonly arch: string
}

const FIELD = /^[0-9A-Za-z.+_]+$/

/** One key from its fields, each whole and checked: a field that could blur into its neighbour is refused. */
const keyOf = (kind: string, fields: ReadonlyArray<string>): Option.Option<string> =>
  Option.liftPredicate(`${kind}-r${RECIPE}-${fields.join("-")}`, () => fields.every((field) => FIELD.test(field)))

/** The build's key: the full fork commit, Bun's version, the platform and the arch; none when a field is malformed. */
export const buildKey = (inputs: BuildInputs): Option.Option<string> => keyOf("build", [inputs.forkHead, inputs.bunVersion, inputs.platform, inputs.arch])

/** The tree's key: the full mods and fork commits, Bun's version, the platform and the arch; none when a field is malformed. */
export const treeKey = (inputs: TreeInputs): Option.Option<string> => keyOf("tree", [inputs.modsHead, inputs.forkHead, inputs.bunVersion, inputs.platform, inputs.arch])

/** The cache folder for an environment. */
export const cacheRoot = (env: { readonly MODS_SCENARIOS_CACHE?: string; readonly XDG_CACHE_HOME?: string; readonly HOME: string }): string =>
  Option.getOrElse(
    Option.orElse(Option.fromUndefinedOr(env.MODS_SCENARIOS_CACHE), () => Option.map(Option.fromUndefinedOr(env.XDG_CACHE_HOME), (xdg) => `${xdg}/mods-scenarios`)),
    () => `${env.HOME}/.cache/mods-scenarios`,
  )

/** How long a make waits for another's lock before it fails. */
const LOCK_WAIT = "30 minutes"

const failed = (step: string) => (cause: unknown) => new ScenarioFailed({ step, reason: String(cause) })

/** Whether process `pid` is alive. */
const alive = (pid: number) => exec("lock", "/bin/kill", ["-0", String(pid)], { cwd: "/", env: {} }).pipe(Effect.as(true), Effect.orElseSucceed(() => false))

/** Takes the lock now, or answers false: free, or held by a pid that is gone (then taken over). */
const tryLock = (root: string, pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lock = `${root}/lock`
    const made = yield* fs.makeDirectory(lock).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
    if (made) return yield* fs.writeFileString(`${lock}/pid`, String(pid)).pipe(Effect.as(true), Effect.mapError(failed("lock")))
    const owner = Number(yield* fs.readFileString(`${lock}/pid`).pipe(Effect.orElseSucceed(() => "0")))
    // A lock with no pid yet is being taken right now; one whose owner is gone is stale.
    const stale = owner > 0 && !(yield* alive(owner))
    if (!stale) return false
    yield* fs.remove(lock, { recursive: true, force: true }).pipe(Effect.ignore)
    return false
  })

/**
 * Runs `make` holding the host's cache lock. Waiting is event-driven: every change in the cache folder (the lock's
 * removal among them) is the signal to try again; the deadline only bounds the wait.
 */
/**
 * Waits until the lock is taken for `pid`, trying again on each change in the cache folder. The watch is in place before
 * the first try that follows it, so a release between a failed try and the watch's start is never missed: it lands
 * after the watch is in place, or before that try, which sees it.
 */
const waitForLock = (root: string, pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const changed = yield* PubSub.sliding<true>(1)
    const seen = yield* PubSub.subscribe(changed)
    // In place when it returns (watch-now.ts), so the try after it cannot miss a release.
    yield* watchNow(root, changed)
    const loop: Effect.Effect<void, ScenarioFailed, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> = PubSub.takeUpTo(seen, 1_000).pipe(
      Effect.andThen(tryLock(root, pid)),
      Effect.flatMap((taken) => Effect.when(PubSub.take(seen).pipe(Effect.andThen(Effect.suspend(() => loop))), Effect.succeed(!taken))),
      Effect.asVoid,
    )
    yield* loop.pipe(Effect.timeoutOrElse({ duration: LOCK_WAIT, orElse: () => Effect.fail(new ScenarioFailed({ step: "lock", reason: `${root}/lock held past ${LOCK_WAIT}` })) }))
  }).pipe(Effect.scoped, Effect.mapError(failed("lock")))

export const withLock = <A, E, R>(root: string, pid: number, make: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(root, { recursive: true }).pipe(Effect.mapError(failed("cache")))
    const first = yield* tryLock(root, pid)
    if (!first) yield* waitForLock(root, pid)
    return yield* make.pipe(Effect.ensuring(fs.remove(`${root}/lock`, { recursive: true, force: true }).pipe(Effect.ignore)))
  })
