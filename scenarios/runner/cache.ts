// The compiled-pair cache, shared by every run, unit and verifier on a host: the fork's compiled build under
// `builds/<build key>` and the plugin tree of a mods commit under `trees/<tree key>`, in a folder outside every
// repository (`MODS_SCENARIOS_CACHE`, else `$XDG_CACHE_HOME/mods-scenarios`, else `~/.cache/mods-scenarios`). A key
// spells every input that changes what it names in full (the whole commit, Bun's version, the platform and the recipe),
// so two inputs that differ never share an entry (scripts/scenario-cache.test.ts). An entry is made in a folder of its
// own and renamed into place with its manifest last: a reader finds a whole entry or none. One make runs at a time on the
// host: the kernel's lock on `make.flock`, which ends with its holder.
import { Effect, FileSystem, Option, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ScenarioFailed } from "./scenario.ts"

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

/** The file whose lock a make holds. */
const LOCK = "make.flock"

/**
 * Holds the cache's lock for the rest of the scope, waiting while another make has it. A child holds it (hold-lock.ts):
 * the kernel hands it over on the release itself, and ends it with the child, so a make that dies leaves none behind.
 */
const holdLock = (root: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const program = yield* path.fromFileUrl(new URL("./hold-lock.ts", import.meta.url))
    // A child still waiting is blocked in the kernel, where no signal but SIGKILL reaches it.
    const holder = yield* spawner.spawn(ChildProcess.make(process.execPath, [program, `${root}/${LOCK}`], { stderr: "inherit", forceKillAfter: "1 second" }))
    const said = yield* holder.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)
    if (!Option.contains(said, "held")) return yield* new ScenarioFailed({ step: "lock", reason: `the holder of ${root}/${LOCK} ended without it` })
  }).pipe(
    Effect.timeoutOrElse({ duration: LOCK_WAIT, orElse: () => Effect.fail(new ScenarioFailed({ step: "lock", reason: `${root}/${LOCK} held past ${LOCK_WAIT}` })) }),
    Effect.mapError(failed("lock")),
  )

/** Runs `make` holding the host's cache lock. */
export const withLock = <A, E, R>(root: string, make: Effect.Effect<A, E, R>) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.makeDirectory(root, { recursive: true })),
    Effect.mapError(failed("cache")),
    Effect.andThen(holdLock(root)),
    Effect.andThen(make),
    Effect.scoped,
  )
