// Content-hash disk cache for @opentui/solid's Babel JSX transform in sim-tui.
//
// Each TUI sim file runs in its own Bun process and loads ~55 TSX modules from
// the fork and our plugins through @opentui/solid's Babel loader. Caching the
// compiled JS under node_modules/.cache/sim-tui-solid keyed by source content,
// extension, runtime moduleName and the installed transformer package versions
// avoids repeating Babel AST parses and transforms across processes while
// missing whenever a file's content or transformer version changes.
import { plugin as registerBunPlugin, type OnLoadArgs, type OnLoadCallback, type OnLoadResult, type PluginBuilder, type PluginConstraints } from "bun"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Data, Effect, FileSystem, Option, Path, Predicate, Schema } from "effect"
import { sha256Hex } from "../sim/digest.ts"
import { globalSlot } from "../tests/global-slot.ts"

const CACHE_FORMAT = "sim-tui-solid-v1"
const CACHE_SUBDIR = "node_modules/.cache/sim-tui-solid"
const DEFAULT_MODULE_NAME = "@opentui/solid"
const TRANSFORM_STATE_KEY = Symbol.for("opentui.solid.transform")
const TRANSFORMER_DEPS = ["@babel/core", "@babel/preset-typescript", "babel-preset-solid"] as const

interface SolidTransformRuntime {
  readonly moduleName?: string
  readonly resolvePath?: (specifier: string) => string
}

interface SolidTransformState {
  installed: boolean
  runtime?: SolidTransformRuntime
}

const transformSlot = globalSlot<SolidTransformState>(TRANSFORM_STATE_KEY)

const getTransformState = (): SolidTransformState =>
  Option.getOrElse(transformSlot.get(), () => {
    const created: SolidTransformState = { installed: false }
    transformSlot.set(created)
    return created
  })

const PackageVersion = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

export class SolidCacheError extends Data.TaggedError("SolidCacheError")<{ readonly message: string }> {}

const stripQuery = (rawPath: string): string => {
  const cut = rawPath.indexOf("?")
  if (cut === -1) return rawPath
  return rawPath.slice(0, cut)
}

const extensionOf = (filePath: string): string => {
  const dot = filePath.lastIndexOf(".")
  if (dot === -1) return ""
  return filePath.slice(dot).toLowerCase()
}

const resolveOptional = Option.liftThrowable((specifier: string, from: string) => Bun.resolveSync(specifier, from))

const readPackageVersion = (pkgPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(pkgPath).pipe(Effect.option)
    return Option.match(
      Option.flatMap(text, (raw) => Schema.decodeUnknownOption(PackageVersion)(raw)),
      { onNone: () => "unknown", onSome: (parsed) => parsed.version },
    )
  })

/** Resolves the installed @opentui/solid and Babel preset versions into a deterministic cache key component. */
export const resolveTransformerVersion = (fromFile: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const preload = resolveOptional("@opentui/solid/preload", fromFile)
    if (Option.isNone(preload)) return `${CACHE_FORMAT}|unknown`
    const solidDir = path.dirname(path.dirname(preload.value))
    const solidPkg = path.join(solidDir, "package.json")
    const solidVersion = yield* readPackageVersion(solidPkg)
    const parts = [`${CACHE_FORMAT}`, `@opentui/solid=${solidVersion}`]
    for (const dep of TRANSFORMER_DEPS) {
      const depPkg = resolveOptional(`${dep}/package.json`, solidPkg)
      const version = yield* Option.match(depPkg, {
        onNone: () => Effect.succeed("unknown"),
        onSome: (resolved) => readPackageVersion(resolved),
      })
      parts.push(`${dep}=${version}`)
    }
    return parts.join("|")
  })

/** Deterministic cache key over source content, extension, runtime moduleName and transformer version. */
export const solidCacheKey = (input: {
  readonly source: string
  readonly extension: string
  readonly moduleName: string
  readonly version: string
}): string => sha256Hex(`${CACHE_FORMAT}\u0000${input.version}\u0000${input.extension}\u0000${input.moduleName}\u0000${input.source}`)

export interface CachedSolidTransformOptions {
  readonly cacheDir: string
  readonly version: string
  readonly transform: (input: {
    readonly filePath: string
    readonly source: string
    readonly moduleName: string
  }) => Effect.Effect<string, SolidCacheError>
}

export interface CachedSolidTransformResult {
  readonly contents: string
  readonly hit: boolean
  readonly key: string
}

/** Content-hash disk cache wrapping a Solid JSX transform function. */
export const makeCachedSolidTransform = (options: CachedSolidTransformOptions) => {
  const writeSeq = { count: 0 }

  const transformFile = (input: {
    readonly filePath: string
    readonly source: string
    readonly moduleName?: string
  }): Effect.Effect<CachedSolidTransformResult, SolidCacheError, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const moduleName = Option.getOrElse(Option.fromUndefinedOr(input.moduleName), () => DEFAULT_MODULE_NAME)
      const key = solidCacheKey({
        source: input.source,
        extension: extensionOf(input.filePath),
        moduleName,
        version: options.version,
      })
      const entryPath = path.join(options.cacheDir, `${key}.js`)
      const cached = yield* fs.readFileString(entryPath).pipe(Effect.option)
      if (Option.isSome(cached)) return { contents: cached.value, hit: true, key }

      const contents = yield* options.transform({ filePath: input.filePath, source: input.source, moduleName })
      writeSeq.count += 1
      const tempPath = `${entryPath}.${process.pid}.${writeSeq.count}.tmp`
      yield* fs.makeDirectory(options.cacheDir, { recursive: true }).pipe(
        Effect.andThen(fs.writeFileString(tempPath, contents)),
        Effect.andThen(fs.rename(tempPath, entryPath)),
        Effect.onError(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
        Effect.ignore,
      )
      return { contents, hit: false, key }
    })

  return { transformFile }
}

const extractContents = (result: OnLoadResult): Option.Option<string> => {
  if (!Predicate.isObject(result) || !Predicate.hasProperty(result, "contents")) return Option.none()
  const contents = result.contents
  if (Predicate.isString(contents)) return Option.some(contents)
  return Option.none()
}

const invokeOnLoad = (callback: OnLoadCallback, args: OnLoadArgs): Effect.Effect<string, SolidCacheError> =>
  Effect.suspend(() => {
    const outcome = callback(args)
    const toEffect = (value: ReturnType<OnLoadCallback>): Effect.Effect<OnLoadResult, SolidCacheError> => {
      if (Predicate.isPromiseLike(value))
        return Effect.tryPromise({
          try: () => value,
          catch: (cause) => new SolidCacheError({ message: `solid transform failed for ${args.path}: ${String(cause)}` }),
        })
      return Effect.succeed(value)
    }
    const resolved = toEffect(outcome)
    return resolved.pipe(
      Effect.flatMap((result) =>
        Option.match(extractContents(result), {
          onNone: () => Effect.fail(new SolidCacheError({ message: `solid transform returned no string contents for ${args.path}` })),
          onSome: Effect.succeed,
        }),
      ),
    )
  })

/**
 * Installs the cached Solid JSX Bun loader plugin ahead of @opentui/solid/preload.
 * Subsequent calls (including @opentui/solid/preload) see state.installed === true and no-op.
 */
export const installSolidTransformCache = (): boolean => {
  const state = getTransformState()
  if (state.installed) return false

  const upstream = createSolidTransformPlugin()
  const wrapLoad = (callback: OnLoadCallback): OnLoadCallback => {
    const activeArgs = new Map<string, OnLoadArgs>()
    let held = Option.none<ReturnType<typeof makeCachedSolidTransform>>()
    const ensureCached = Effect.gen(function* () {
      if (Option.isSome(held)) return held.value
      const path = yield* Path.Path
      const thisDir = yield* path.fromFileUrl(new URL(".", import.meta.url))
      const root = path.dirname(thisDir)
      const version = yield* resolveTransformerVersion(path.join(thisDir, "app.ts"))
      const created = makeCachedSolidTransform({
        cacheDir: path.join(root, CACHE_SUBDIR),
        version,
        transform: ({ filePath }) =>
          Effect.suspend(() => {
            const args = activeArgs.get(filePath)
            if (args === void 0) return Effect.fail(new SolidCacheError({ message: `missing load args for ${filePath}` }))
            return invokeOnLoad(callback, args)
          }),
      })
      held = Option.some(created)
      return created
    })
    return (args) => {
      const runtime = getTransformState().runtime
      if (runtime?.resolvePath !== void 0) return callback(args)
      const filePath = stripQuery(args.path)
      const moduleName = Option.getOrElse(Option.fromUndefinedOr(runtime?.moduleName), () => DEFAULT_MODULE_NAME)
      activeArgs.set(filePath, args)
      return Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const source = yield* fs.readFileString(filePath)
          const cached = yield* ensureCached
          const out = yield* cached.transformFile({ filePath, source, moduleName })
          return { contents: out.contents, loader: "js" as const }
        }).pipe(
          Effect.ensuring(Effect.sync(() => void activeArgs.delete(filePath))),
          Effect.provide(NodeServices.layer),
        ),
      )
    }
  }

  registerBunPlugin({
    name: "sim-tui-solid-cached",
    setup: (build) => {
      const intercept = (constraints: PluginConstraints, callback: OnLoadCallback): PluginBuilder => {
        if (constraints.filter.source.includes("solid-js")) return build.onLoad(constraints, callback)
        return build.onLoad(constraints, wrapLoad(callback))
      }
      const wrapped: PluginBuilder = Object.create(build, { onLoad: { value: intercept } })
      return upstream.setup(wrapped)
    },
  })

  state.installed = true
  return true
}
