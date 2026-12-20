// The place configured for the Sabbath in the opencode config every process loads: the sabbath plugin entry's
// options (the fields of Place, or under `place`), read synchronously here so a process with no server plugin
// still answers currentPlace() with the one configured place. The config file is found from the tree the module
// runs in, the executable's adjacent tree config, OPENCODE_CONFIG, or the host's XDG config.
import { Array as Arr, Config, Effect, Option, Schema } from "effect"
import { defaultPlace, Place, placeOf } from "../sabbath.ts"

const PluginEntry = Schema.Struct({
  package: Schema.String,
  options: Schema.optionalKey(Schema.Json),
})
type PluginEntry = Schema.Schema.Type<typeof PluginEntry>

const OpenCodeConfig = Schema.Struct({
  plugins: Schema.optionalKey(Schema.Array(Schema.Json)),
  plugin: Schema.optionalKey(Schema.Array(Schema.Json)),
})
type OpenCodeConfig = Schema.Schema.Type<typeof OpenCodeConfig>

const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(OpenCodeConfig))
const decodePackage = Schema.decodeUnknownOption(Schema.String)
const decodeEntry = Schema.decodeUnknownOption(PluginEntry)

interface ConfiguredPlugin {
  readonly package: string
  readonly options: Option.Option<Schema.Json>
}

const entryOf = (entry: Schema.Json): Option.Option<ConfiguredPlugin> =>
  Option.match(decodePackage(entry), {
    onSome: (pkg) => Option.some({ package: pkg, options: Option.none() }),
    onNone: () =>
      Option.map(decodeEntry(entry), (found) => ({
        package: found.package,
        options: Option.fromUndefinedOr(found.options),
      })),
  })

const isSabbath = (pkg: string): boolean => pkg === "sabbath" || pkg.replace(/\/+$/, "").endsWith("/sabbath")

const pluginLists = (config: OpenCodeConfig): ReadonlyArray<Schema.Json> =>
  [Option.toArray(Option.fromUndefinedOr(config.plugins)), Option.toArray(Option.fromUndefinedOr(config.plugin))]
    .flatMap((list) => list)
    .flatMap((entries) => entries)

const sabbathOptions = (config: OpenCodeConfig): Option.Option<Option.Option<Schema.Json>> =>
  Option.match(
    Arr.findFirst(
      pluginLists(config).flatMap((entry) => Option.toArray(entryOf(entry))),
      (entry) => isSabbath(entry.package),
    ),
    {
      onNone: () => Option.none(),
      onSome: (entry) => Option.some(entry.options),
    },
  )

const readConfig = (path: string): Option.Option<OpenCodeConfig> =>
  Option.liftThrowable(() => new TextDecoder().decode(Bun.mmap(path)))().pipe(Option.flatMap((text) => decodeConfig(text)))

const envOf = (name: string): Option.Option<string> =>
  Effect.runSync(Config.option(Config.String(name))).pipe(Option.filter((value) => value !== ""))

/** The config files a process reads its place from, nearest source first: its tree, its executable's tree, OPENCODE_CONFIG, XDG. */
export const configFilesOf = (
  modulePath: string,
  execPath: string,
  env: (name: string) => Option.Option<string>,
): ReadonlyArray<string> => {
  const paths: Array<string> = []
  const parts = modulePath.split("/")
  const treeAt = parts.lastIndexOf("opencode")
  if (treeAt > 0) paths.push(`${parts.slice(0, treeAt).join("/")}/config/opencode.json`)
  paths.push(`${execPath}.plugins/config/opencode.json`)
  for (const file of Option.toArray(env("OPENCODE_CONFIG"))) paths.push(file)
  for (const dir of Option.toArray(env("OPENCODE_CONFIG_DIR"))) paths.push(`${dir}/opencode.json`)
  const xdg = Option.orElse(env("XDG_CONFIG_HOME"), () => Option.map(env("HOME"), (home) => `${home}/.config`))
  for (const dir of Option.toArray(xdg)) paths.push(`${dir}/opencode/opencode.json`)
  return Array.from(new Set(paths))
}

const resolveOptions = (raw: Schema.Json): Place => Effect.runSync(placeOf(raw).pipe(Effect.orDie))

const placeFromFiles = (paths: ReadonlyArray<string>): Option.Option<Place> => {
  let bare = false
  for (const path of paths) {
    const found = Option.flatMap(readConfig(path), sabbathOptions)
    if (Option.isNone(found)) continue
    if (Option.isSome(found.value)) return Option.some(resolveOptions(found.value.value))
    bare = true
  }
  if (bare) return Option.some(defaultPlace())
  return Option.none()
}

const CACHE = Symbol.for("dotfiles.decider.sabbath.config-place")
const CacheEntry = Schema.Struct({ checked: Schema.Boolean, place: Schema.optionalKey(Place) })
const decodeCache = Schema.decodeUnknownOption(CacheEntry)

// Decoded once per cached value: currentPlace() is asked on every clock step.
const cachedPlaces = new WeakMap<WeakKey, Option.Option<Option.Option<Place>>>()
const cachedOnce = (value: WeakKey): Option.Option<Option.Option<Place>> =>
  Option.getOrElse(Option.fromUndefinedOr(cachedPlaces.get(value)), () => {
    const found = Option.flatMap(decodeCache(value), (entry) =>
      Option.match(Option.fromUndefinedOr(entry.place), {
        onSome: (place) => Option.some(Option.some(place)),
        onNone: () => Option.liftPredicate(Option.none<Place>(), () => entry.checked),
      }),
    )
    cachedPlaces.set(value, found)
    return found
  })

const cached = (): Option.Option<Option.Option<Place>> =>
  Option.match(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, CACHE)), {
    onNone: () => Option.none(),
    onSome: (descriptor) => cachedOnce(descriptor.value),
  })

const storeCache = (place: Option.Option<Place>): void => {
  const value = Option.match(place, {
    onNone: () => ({ checked: true }),
    onSome: (found) => ({ checked: true, place: found }),
  })
  Object.defineProperty(globalThis, CACHE, { value, configurable: true, writable: true })
}

/** Forget the cached config place, so the next read looks at the files again: tests only. */
export const resetConfigCache = (): void => {
  Object.defineProperty(globalThis, CACHE, { value: {}, configurable: true, writable: true })
}

/** The place in the opencode config of this process, or Knowlton, QC when none configures it. */
export const placeFromConfig = (): Place =>
  Option.getOrElse(
    Option.match(cached(), {
      onSome: (place) => place,
      onNone: () => {
        const found = placeFromFiles(configFilesOf(Bun.fileURLToPath(import.meta.url), process.execPath, envOf))
        storeCache(found)
        return found
      },
    }),
    () => defaultPlace(),
  )
