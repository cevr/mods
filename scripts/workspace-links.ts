// Whether a mods checkout's packages are linked as its manifests and bun.lock say, and the install when they are not.
// The post-land workspace moves to each land's head by Git alone and installs only when that move changed bun.lock, so
// one made with older packages kept lacking links (2026-12-21: 11 acceptance files red on a pool plugin that could not load).
import { Glob } from "bun"
import { Array as Arr, Effect, FileSystem, Option, Path, Schema } from "effect"
import type { Install } from "./upstream.ts"

const Pins = Schema.Record(Schema.String, Schema.String)
const Manifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  workspaces: Schema.optionalKey(Schema.Array(Schema.String)),
  dependencies: Schema.optionalKey(Pins),
  devDependencies: Schema.optionalKey(Pins),
})
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))
/** bun.lock's resolutions: a package's key to a tuple that opens with `<name>@<version>`. */
const decodeLock = Schema.decodeUnknownEffect(Schema.Struct({ packages: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }))
const decodeInstalled = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))

/**
 * Each dependency of the packages of the checkout at `root` (its own and every workspace's) whose link is missing, or is
 * not what bun.lock resolves it to: `<package folder> -> <name> (<why>)`.
 */
export const wrongLinks = Effect.fn("WorkspaceLinks.wrongLinks")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const locked = yield* fs.readFileString(path.join(root, "bun.lock")).pipe(
    Effect.flatMap((text) => Effect.try(() => Bun.JSONC.parse(text))),
    Effect.flatMap(decodeLock),
    Effect.map((lock) => new Map(Object.entries(lock.packages))),
  )
  const manifestOf = (file: string) => Effect.flatMap(fs.readFileString(path.join(root, file)), decodeManifest)

  /** What the lock resolves `dep` to for the package named `owner`: `workspace:<dir>`, a version, or another source. */
  const resolvedOf = (owner: string, dep: string) =>
    Option.fromUndefinedOr(locked.get(`${owner}/${dep}`)).pipe(
      Option.orElse(() => Option.fromUndefinedOr(locked.get(dep))),
      Option.map((entry) => String(entry[0])),
      Option.map((text) => text.slice(text.indexOf("@", 1) + 1)),
    )

  /** What is wrong with the link `at`, whose lock entry is `wanted`, none when it is as locked. */
  const wrongAt = Effect.fnUntraced(function* (at: string, wanted: string) {
    if (wanted.startsWith("workspace:")) {
      const target = yield* Effect.option(fs.realPath(path.join(root, wanted.slice("workspace:".length))))
      const linked = yield* fs.realPath(at)
      return Option.liftPredicate("linked to another folder", () => !Option.contains(target, linked))
    }
    if (!/^\d/.test(wanted)) return Option.none<string>()
    const version = yield* fs.readFileString(path.join(at, "package.json")).pipe(
      Effect.flatMap(decodeInstalled),
      Effect.map((each) => each.version),
      Effect.orElseSucceed(() => "no version"),
    )
    return Option.liftPredicate(`at ${version}, locked ${wanted}`, () => version !== wanted)
  })

  const wrongLink = Effect.fnUntraced(function* (dir: string, owner: string, dep: string) {
    const resolved = resolvedOf(owner, dep)
    if (Option.isNone(resolved)) return Option.some("not in bun.lock")
    const places = [path.join(root, dir, "node_modules", dep), path.join(root, "node_modules", dep)]
    const at = Arr.head(yield* Effect.filter(places, (place) => fs.exists(place)))
    if (Option.isNone(at)) return Option.some("not linked")
    return yield* wrongAt(at.value, resolved.value)
  })

  const patterns = Option.getOrElse(Option.fromUndefinedOr((yield* manifestOf("package.json")).workspaces), () => [])
  const files = ["package.json", ...patterns.flatMap((pattern) => [...new Glob(`${pattern}/package.json`).scanSync({ cwd: root })].toSorted())]
  const found = yield* Effect.forEach(files, (file) =>
    Effect.gen(function* () {
      const manifest = yield* manifestOf(file)
      const dir = path.dirname(file)
      const owner = Option.getOrElse(Option.fromUndefinedOr(manifest.name), () => "")
      return yield* Effect.forEach(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }), (dep) =>
        Effect.map(wrongLink(dir, owner, dep), Option.map((why) => `${dir} -> ${dep} (${why})`)),
      )
    }),
  )
  return Arr.getSomes(found.flat())
})

/** How a step of the setup ended. */
type Ran = ReturnType<Install>

/** The first five of a list, and that there are more. */
const some = (links: ReadonlyArray<string>) => [...links.slice(0, 5), ...links.slice(5, 6).map(() => "…")].join(", ")

/**
 * Makes the checkout at `root` ready to run its tests: an install when a link is wrong, then the fork's links, which an
 * install drops (scripts/link-fork.ts). Answers why it is not ready, none when it is.
 */
export const readyWorkspace = Effect.fn("WorkspaceLinks.readyWorkspace")(
  function* (options: {
    readonly root: string
    readonly install: Effect.Effect<Ran>
    readonly link: Effect.Effect<Ran>
    readonly log: (line: string) => void
  }) {
    const { root, log } = options
    const wrong = yield* wrongLinks(root)
    if (wrong.length > 0) {
      log(`workspace: ${wrong.length} package links missing or stale in ${root} (${some(wrong)}); installing`)
      const installed = yield* options.install
      if (!installed.ok) return Option.some(`bun install --frozen-lockfile in ${root} failed: ${installed.err}`)
      const left = yield* wrongLinks(root)
      if (left.length > 0) return Option.some(`${root} still has package links missing or stale after bun install --frozen-lockfile: ${some(left)}`)
    }
    const linked = yield* options.link
    return Option.liftPredicate(`linking the fork into ${root} failed: ${linked.err}`, () => !linked.ok)
  },
  (ready, options) => Effect.catch(ready, (error) => Effect.succeed(Option.some(`the package links of ${options.root} could not be read: ${error.message}`))),
)
