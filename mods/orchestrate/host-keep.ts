// The kept-tail token count the host will use for a session's fold, read the way the fork's config loader reads
// compaction.keep.tokens (packages/core/src/config.ts, config/discovery.ts, config/variable.ts, config/normalize.ts,
// flag/resolve.ts, session/compaction.ts). The plugin context has no config service, so the live adapter reads the
// same files, environment, project overlay and well-known state; where the host's value cannot be known for certain
// (Console config, well-known sources, managed preferences, Windows policy, unreadable state), the answer is a
// failure and a root does not fold.
import { Array as Arr, Option, Predicate, Result, Schema } from "effect"

/** The host compaction default (packages/core/src/session/compaction.ts settings initial). */
export const HOST_KEEP_TOKENS = 15_000

/** What the host's well-known config sources hold: none, at least one, or state that could not be read. */
export type WellKnownState = "none" | "present" | "unknown"

/** The host environment as the resolver reads it. */
export interface HostKeepEnv {
  readonly get: (name: string) => Option.Option<string>
}

/** The host filesystem as the resolver reads it. */
export interface HostKeepFiles {
  readonly readText: (path: string) => Option.Option<string>
  readonly isFile: (path: string) => boolean
  readonly isDir: (path: string) => boolean
  readonly exists: (path: string) => boolean
  readonly resolve: (path: string) => string
  readonly readDirectory: (path: string) => Option.Option<ReadonlyArray<string>>
}

/** Everything the resolver reads from the host for one session. */
export interface HostKeepInput {
  readonly directory: string
  readonly projectID: Option.Option<string>
  readonly channel: string
  readonly env: HostKeepEnv
  readonly platform: string
  readonly osHome: string
  readonly cwd: string
  readonly execPath: string
  readonly consoleActive: boolean
  readonly wellknown: WellKnownState
  readonly files: HostKeepFiles
}

/** The inputs of the host's database path for well-known sources (packages/cli/src/database-path.ts). */
export interface WellKnownPathInput {
  readonly env: HostKeepEnv
  readonly channel: string
  readonly osHome: string
  readonly cwd: string
}

const RELEASE_CHANNELS = ["latest", "dev", "beta", "next", "prod"]
const FILE_NAMES = ["opencode.json", "opencode.jsonc"]
const CANDIDATES = [".claude", ".agents", ".opencode", "opencode.jsonc", "opencode.json"]
const DOT_NAMES = [".claude", ".agents", ".opencode"]
const MANAGED_PREFERENCES = "/Library/Managed Preferences"
const MANAGED_PLIST = "ai.opencode.managed.plist"

const isJsonObject = (value: Schema.Json): value is Readonly<Record<string, Schema.Json>> => Predicate.isObject(value)

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.String))
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const escapeJsonString = (value: string): string => encodeJsonString(value).slice(1, -1)

const isAbsolutePath = (path: string): boolean => path.startsWith("/")

const normalizePath = (path: string): string => {
  const absolute = isAbsolutePath(path)
  const out: Array<string> = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (out.length > 0) out.pop()
      continue
    }
    out.push(part)
  }
  const joined = out.join("/")
  if (absolute) return "/" + joined
  if (joined === "") return "."
  return joined
}

const posixJoin = (...parts: ReadonlyArray<string>): string => normalizePath(parts.filter((part) => part !== "").join("/"))

const posixResolve = (cwd: string, path: string): string => {
  if (isAbsolutePath(path)) return normalizePath(path)
  return normalizePath(cwd + "/" + path)
}

const posixDirname = (path: string): string => {
  const normalized = normalizePath(path)
  if (normalized === "/") return "/"
  const at = normalized.lastIndexOf("/")
  if (at < 0) return "."
  if (at === 0) return "/"
  return normalized.slice(0, at)
}

const posixBasename = (path: string): string => {
  const normalized = normalizePath(path)
  const at = normalized.lastIndexOf("/")
  return normalized.slice(at + 1)
}

const stemOf = (path: string): string => {
  const base = posixBasename(path)
  const ext = posixExtname(path)
  if (ext === "" || !base.endsWith(ext)) return base
  return base.slice(0, base.length - ext.length)
}

const posixExtname = (path: string): string => {
  const base = posixBasename(path)
  const at = base.lastIndexOf(".")
  if (at <= 0) return ""
  return base.slice(at)
}

const envNonEmpty = (env: HostKeepEnv, name: string): Option.Option<string> =>
  Option.filter(env.get(name), (value) => value !== "")

const envOr = (env: HostKeepEnv, first: string, second: string): Option.Option<string> =>
  Option.orElse(env.get(first), () => env.get(second))

const truthy = (value: Option.Option<string>): boolean =>
  Option.match(value, { onNone: () => false, onSome: (text) => text === "1" || text.toLowerCase() === "true" })

const xdgBase = (env: HostKeepEnv, name: string, fallback: string): string =>
  Option.getOrElse(envNonEmpty(env, name), () => fallback)

const dataDirectory = (env: HostKeepEnv, osHome: string): string =>
  posixJoin(xdgBase(env, "XDG_DATA_HOME", posixJoin(osHome, ".local", "share")), "opencode")

const globalConfigDirectory = (input: HostKeepInput): string =>
  Option.match(envNonEmpty(input.env, "OPENCODE_CONFIG_DIR"), {
    onSome: (configured) => posixResolve(input.cwd, configured),
    onNone: () =>
      posixJoin(xdgBase(input.env, "XDG_CONFIG_HOME", posixJoin(input.osHome, ".config")), "opencode"),
  })

/** The host's database path for well-known config sources, or ":memory:". */
export const wellKnownDatabasePath = (input: WellKnownPathInput): string => {
  const direct = input.env.get("OPENCODE_DB")
  const filename = Option.getOrElse(direct, () => {
    const disable = input.env.get("OPENCODE_DISABLE_CHANNEL_DB")
    const plain =
      RELEASE_CHANNELS.some((name) => name === input.channel) ||
      Option.exists(disable, (value) => value === "1" || value === "true")
    if (plain) return "opencode.db"
    return "opencode-" + input.channel.replace(/[^a-zA-Z0-9._-]/g, "-") + ".db"
  })
  if (filename === ":memory:") return filename
  if (isAbsolutePath(filename)) return normalizePath(filename)
  return posixResolve(input.cwd, posixJoin(dataDirectory(input.env, input.osHome), filename))
}

const isSourceRun = (execPath: string): boolean => {
  const stem = stemOf(execPath).toLowerCase()
  return stem === "bun" || stem === "node" || stem === "nodejs"
}

const withoutAdjacentBinding = (env: HostKeepEnv): HostKeepEnv =>
  Option.match(env.get("OPENCODE_ADJACENT_CONFIG"), {
    onNone: () => env,
    onSome: () => ({
      get: (name) => {
        if (name === "OPENCODE_CONFIG" || name === "OPENCODE_CLI_CONFIG_CONTENT" || name === "OPENCODE_ADJACENT_CONFIG") {
          return Option.none()
        }
        return env.get(name)
      },
    }),
  })

const configFileOf = (input: HostKeepInput): Option.Option<string> => {
  const env = withoutAdjacentBinding(input.env)
  if (!isSourceRun(input.execPath)) {
    const dir = posixJoin(input.execPath + ".plugins", "config")
    if (input.files.isDir(dir)) return Option.some(posixJoin(dir, "opencode.json"))
  }
  return envNonEmpty(env, "OPENCODE_CONFIG")
}

const listedPreferencePlist = (files: HostKeepFiles, names: ReadonlyArray<string>): boolean =>
  names.some((name) => name === MANAGED_PLIST || files.isFile(posixJoin(MANAGED_PREFERENCES, name, MANAGED_PLIST)))

const hasManagedPreferences = (input: HostKeepInput): boolean => {
  if (input.platform !== "darwin") return false
  return Option.match(input.files.readDirectory(MANAGED_PREFERENCES), {
    onNone: () => input.files.isDir(MANAGED_PREFERENCES),
    onSome: (names) => listedPreferencePlist(input.files, names),
  })
}

const stringEnd = (text: string, start: number): number => {
  let at = start + 1
  while (at < text.length) {
    const ch = text.charAt(at)
    if (ch === "\\") {
      at += 2
      continue
    }
    if (ch === '"') return at + 1
    at += 1
  }
  return text.length
}

const stripJsonComments = (text: string): Option.Option<string> => {
  let out = ""
  let at = 0
  while (at < text.length) {
    const ch = text.charAt(at)
    if (ch === '"') {
      const end = stringEnd(text, at)
      out += text.slice(at, end)
      at = end
      continue
    }
    if (ch === "/" && text.charAt(at + 1) === "/") {
      const lineEnd = text.indexOf("\n", at + 2)
      if (lineEnd < 0) return Option.some(out)
      at = lineEnd
      continue
    }
    if (ch === "/" && text.charAt(at + 1) === "*") {
      const close = text.indexOf("*/", at + 2)
      if (close < 0) return Option.none()
      out += " "
      at = close + 2
      continue
    }
    out += ch
    at += 1
  }
  return Option.some(out)
}

const isJsonSpace = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r"

const nextNonSpace = (text: string, from: number): number => {
  let at = from
  while (at < text.length && isJsonSpace(text.charAt(at))) at += 1
  return at
}

const stripTrailingCommas = (text: string): string => {
  let out = ""
  let at = 0
  while (at < text.length) {
    const ch = text.charAt(at)
    if (ch === '"') {
      const end = stringEnd(text, at)
      out += text.slice(at, end)
      at = end
      continue
    }
    if (ch === ",") {
      const next = nextNonSpace(text, at + 1)
      const after = text.charAt(next)
      if (after === "}" || after === "]") {
        at += 1
        continue
      }
    }
    out += ch
    at += 1
  }
  return out
}

const parseJsonc = (text: string): Option.Option<Schema.Json> =>
  Option.flatMap(stripJsonComments(text), (without) => decodeJson(stripTrailingCommas(without)))

const envValueText = (env: HostKeepEnv, name: string): string => Option.getOrElse(env.get(name), () => "")

const replaceEnv = (text: string, env: HostKeepEnv, escape: boolean): string =>
  text.replace(/\{env:([^}]+)\}/g, (_match: string, name: string): string => {
    const value = envValueText(env, name)
    if (escape) return escapeJsonString(value)
    return value
  })

const substituteEnvText = (text: string, env: HostKeepEnv): string => {
  if (!text.includes("{env:")) return text
  const raw = replaceEnv(text, env, false)
  if (Option.isSome(parseJsonc(raw))) return raw
  return replaceEnv(text, env, true)
}

const substituteFiles = (
  text: string,
  configDir: string,
  osHome: string,
  env: HostKeepEnv,
  files: HostKeepFiles,
): string => {
  let out = ""
  let cursor = 0
  for (const match of text.matchAll(/\{file:[^}]+\}/g)) {
    const token = match[0]
    const index = match.index
    out += text.slice(cursor, index)
    const lineStart = text.lastIndexOf("\n", index - 1) + 1
    const prefix = text.slice(lineStart, index).trimStart()
    if (prefix.startsWith("//")) {
      out += token
      cursor = index + token.length
      continue
    }
    const filePath = token.slice("{file:".length, -1)
    let expanded = filePath
    if (filePath.startsWith("~/")) expanded = posixJoin(osHome, filePath.slice(2))
    const resolved = posixResolve(configDir, expanded)
    const content = Option.getOrElse(files.readText(resolved), () => "")
    out += escapeJsonString(content.trim())
    cursor = index + token.length
  }
  return out + text.slice(cursor)
}

const substituteConfigText = (
  text: string,
  configDir: string,
  env: HostKeepEnv,
  osHome: string,
  files: HostKeepFiles,
): string => {
  if (!text.includes("{file:")) return substituteEnvText(text, env)
  const raw = substituteFiles(replaceEnv(text, env, false), configDir, osHome, env, files)
  if (!text.includes("{env:")) return raw
  if (Option.isSome(parseJsonc(raw))) return raw
  return substituteFiles(replaceEnv(text, env, true), configDir, osHome, env, files)
}

interface ExperimentalDoc {
  readonly projectOverlay: Option.Option<boolean>
  readonly allFlags: Option.Option<boolean>
}

interface ConfigDoc {
  readonly keepTokens: Option.Option<number>
  readonly experimental: Option.Option<ExperimentalDoc>
}

const BOOLEAN_EXPERIMENTAL_FIELDS = [
  "portable_shell_scanner",
  "codemode_vm",
  "session_tools",
  "all_flags",
  "part_rows",
  "todo",
  "media_blob",
  "session_asset",
  "artifacts",
  "console_watches",
  "model_promotions",
  "model_speeds",
  "full_codemode",
  "codemode_wait",
  "subagent_join",
  "codemode_repl",
  "codemode_shell_timeout",
  "codemode_agents",
  "machines",
  "home_memory",
  "project_overlay",
  "opencode_api",
  "idle_compaction",
  "compaction_jobs",
  "sqlite_fts",
  "portkey",
  "bifrost",
  "identity_status",
  "browser_stream_tunnel",
  "rich_media",
  "mcp_apps",
  "no_project",
  "sidebar_multi_select",
  "env_secrets",
]

const nonNegativeInt = (value: Schema.Json): Option.Option<number> => {
  if (!Predicate.isNumber(value)) return Option.none()
  if (!Number.isSafeInteger(value) || value < 0) return Option.none()
  return Option.some(value)
}

const positiveInt = (value: Schema.Json): boolean => {
  if (!Predicate.isNumber(value)) return false
  return Number.isSafeInteger(value) && value > 0
}

const validModelSelection = (value: Schema.Json): boolean => {
  if (Predicate.isString(value)) return /^[^/#]+\/[^#]+(?:#[^#]+)?$/.test(value)
  if (!isJsonObject(value)) return false
  const provider = value["providerID"]
  const model = value["model"]
  if (!Predicate.isString(provider) || !Predicate.isString(model)) return false
  if (!/^[^/#]+$/.test(provider) || !/^[^#]+$/.test(model)) return false
  if (!Object.hasOwn(value, "variant")) return true
  const variant = value["variant"]
  return Predicate.isString(variant) && /^[^#]+$/.test(variant)
}

const validGenerateChoice = (value: Schema.Json, withDuration: boolean): boolean => {
  if (Predicate.isBoolean(value)) return true
  if (!isJsonObject(value)) return false
  if (Object.hasOwn(value, "model") && !validModelSelection(value["model"])) return false
  if (withDuration && Object.hasOwn(value, "duration") && !positiveInt(value["duration"])) return false
  return true
}

const RELAY_IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const RELAY_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const RELAY_NUMERIC_TLD = /^(?:\d+|0[xX][0-9A-Fa-f]*)$/
const RELAY_PORT = /^\d+$/

const isRelayHost = (host: string): boolean => {
  if (host.length === 0) return false
  if (RELAY_IPV4.test(host)) return true
  let domain = host
  if (host.endsWith(".")) domain = host.slice(0, -1)
  if (domain.length === 0 || domain.length > 253) return false
  const labels = domain.split(".")
  if (!labels.every((label) => RELAY_LABEL.test(label))) return false
  return !RELAY_NUMERIC_TLD.test(labels.at(-1) ?? "")
}

const isRelayPort = (port: string): boolean => {
  if (!RELAY_PORT.test(port)) return false
  const parsed = Number(port)
  return parsed >= 1 && parsed <= 65_535
}

const isRelayAuthority = (authority: string): boolean => {
  if (authority.length === 0 || authority.includes("@")) return false
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]")
    if (close < 0) return false
    const tail = authority.slice(close + 1)
    if (tail.length === 0) return true
    if (!tail.startsWith(":")) return false
    return isRelayPort(tail.slice(1))
  }
  const colon = authority.lastIndexOf(":")
  if (colon < 0) return isRelayHost(authority)
  return isRelayHost(authority.slice(0, colon)) && isRelayPort(authority.slice(colon + 1))
}

const validRelayUrl = (value: Schema.Json): boolean => {
  if (!Predicate.isString(value)) return false
  if (value.length === 0 || /[\x00-\x20\x7f\\]/.test(value)) return false
  let rest: string
  if (value.startsWith("https://")) rest = value.slice("https://".length)
  else if (value.startsWith("http://")) rest = value.slice("http://".length)
  else return false
  const end = rest.search(/[/?#]/)
  let authority = rest
  if (end >= 0) authority = rest.slice(0, end)
  return isRelayAuthority(authority) && URL.canParse(value)
}

const validMachineRelays = (value: Schema.Json): boolean => {
  if (value === false) return true
  if (!Array.isArray(value)) return false
  return Arr.every(value, validRelayUrl)
}

const durationText = (value: Schema.Json): boolean => {
  if (!Predicate.isString(value)) return false
  const codec = Schema.DurationFromString
  return Option.isSome(
    Option.flatMap(Schema.decodeUnknownOption(codec)(value), (duration) => Schema.encodeUnknownOption(codec)(duration)),
  )
}

const validLocationIdleTimeout = (value: Schema.Json): boolean => value === false || durationText(value)

const validSubagentDepth = (value: Schema.Json): boolean => value === "unbounded" || Option.isSome(nonNegativeInt(value))

const validExperimentalField = (key: string, value: Schema.Json): boolean => {
  if (BOOLEAN_EXPERIMENTAL_FIELDS.includes(key)) return Predicate.isBoolean(value)
  if (key === "subagent_depth") return validSubagentDepth(value)
  if (key === "shell_background_after") return Option.isSome(nonNegativeInt(value))
  if (key === "video_generate") return validGenerateChoice(value, true)
  if (key === "image_generate") return validGenerateChoice(value, false)
  if (key === "location_idle_timeout") return validLocationIdleTimeout(value)
  if (key === "machine_relays") return validMachineRelays(value)
  return false
}

const experimentalOf = (value: Schema.Json): Option.Option<ExperimentalDoc> => {
  if (!isJsonObject(value)) return Option.none()
  const keys = Object.keys(value)
  if (keys.length === 0) return Option.some({ projectOverlay: Option.none(), allFlags: Option.none() })
  let any = false
  let projectOverlay: Option.Option<boolean> = Option.none()
  let allFlags: Option.Option<boolean> = Option.none()
  for (const key of keys) {
    if (key === "policies") continue
    const field = value[key]
    if (!validExperimentalField(key, field)) continue
    any = true
    if (key === "project_overlay" && Predicate.isBoolean(field)) projectOverlay = Option.some(field)
    if (key === "all_flags" && Predicate.isBoolean(field)) allFlags = Option.some(field)
  }
  if (!any) return Option.none()
  return Option.some({ projectOverlay, allFlags })
}

const docOfConfig = (root: Readonly<Record<string, Schema.Json>>): ConfigDoc => {
  let keepTokens: Option.Option<number> = Option.none()
  if (Object.hasOwn(root, "compaction")) {
    const compaction = root["compaction"]
    if (isJsonObject(compaction)) {
      let legacy: Option.Option<number> = Option.none()
      if (Object.hasOwn(compaction, "preserve_recent_tokens")) {
        legacy = nonNegativeInt(compaction["preserve_recent_tokens"])
      }
      let native: Option.Option<number> = Option.none()
      if (Object.hasOwn(compaction, "keep")) {
        const keep = compaction["keep"]
        if (isJsonObject(keep) && Object.hasOwn(keep, "tokens")) native = nonNegativeInt(keep["tokens"])
      }
      keepTokens = Option.orElse(native, () => legacy)
    }
  }
  let experimental: Option.Option<ExperimentalDoc> = Option.none()
  if (Object.hasOwn(root, "experimental")) experimental = experimentalOf(root["experimental"])
  return { keepTokens, experimental }
}

const parseConfigDoc = (text: string): Option.Option<ConfigDoc> =>
  Option.flatMap(parseJsonc(text), (json) => {
    if (!isJsonObject(json)) return Option.none()
    return Option.some(docOfConfig(json))
  })

const loadFileDoc = (
  filepath: string,
  env: HostKeepEnv,
  osHome: string,
  files: HostKeepFiles,
): Option.Option<ConfigDoc> =>
  Option.flatMap(files.readText(filepath), (text) => {
    const substituted = substituteConfigText(text, posixDirname(filepath), env, osHome, files)
    return parseConfigDoc(substituted)
  })

const loadVirtualDoc = (
  text: string,
  dir: string,
  env: HostKeepEnv,
  osHome: string,
  files: HostKeepFiles,
): Option.Option<ConfigDoc> => parseConfigDoc(substituteConfigText(text, dir, env, osHome, files))

const loadDirectoryDocs = (
  directory: string,
  env: HostKeepEnv,
  osHome: string,
  files: HostKeepFiles,
): ReadonlyArray<ConfigDoc> => {
  const docs: Array<ConfigDoc> = []
  for (const name of FILE_NAMES) {
    const loaded = loadFileDoc(posixJoin(directory, name), env, osHome, files)
    if (Option.isSome(loaded)) docs.push(loaded.value)
  }
  return docs
}

interface DiscoveredEntry {
  readonly item: string
  readonly resolved: string
  readonly missing: boolean
}

interface DiscoveredProject {
  readonly path: string
  readonly present: boolean
}

interface DiscoveredSources {
  readonly direct: ReadonlyArray<string>
  readonly project: ReadonlyArray<DiscoveredProject>
  readonly system: { readonly path: string; readonly present: boolean }
  readonly global: string
  readonly explicit: Option.Option<string>
  readonly projectEnabled: boolean
}

const upDirectories = (start: string, files: HostKeepFiles): ReadonlyArray<string> => {
  const dirs: Array<string> = []
  let current = start
  let done = false
  while (!done) {
    const search = posixJoin(current, ".")
    if (files.exists(search)) dirs.push(search)
    const parent = posixDirname(current)
    if (parent === current) done = true
    else current = parent
  }
  return dirs
}

const projectDisabled = (input: HostKeepInput): boolean =>
  truthy(envOr(input.env, "OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_DISABLE_PROJECT_CONFIG"))

const directoriesFor = (
  input: HostKeepInput,
  roots: ReadonlyArray<string>,
  current: string,
): ReadonlyArray<string> => {
  if (projectDisabled(input)) return []
  if (roots.slice(0, 2).includes(current)) return [input.directory]
  return upDirectories(input.directory, input.files)
}

const entriesForDirectory = (
  directory: string,
  input: HostKeepInput,
): ReadonlyArray<DiscoveredEntry> => {
  const parent = input.files.resolve(directory)
  const lowered = Option.map(input.files.readDirectory(parent), (names) => names.map((name) => name.toLowerCase()))
  const entries: Array<DiscoveredEntry> = []
  for (const name of CANDIDATES) {
    const item = posixJoin(directory, name)
    const joined = posixJoin(parent, name)
    const missing = Option.exists(lowered, (names) => !names.includes(name.toLowerCase()))
    let resolved = input.files.resolve(joined)
    if (missing) resolved = normalizePath(joined)
    entries.push({ item, resolved, missing })
  }
  return entries
}

const globalFilesOf = (input: HostKeepInput, systemDir: string, globalDir: string): ReadonlyArray<string> => {
  const files: Array<string> = []
  for (const directory of [systemDir, globalDir]) {
    for (const name of FILE_NAMES) files.push(input.files.resolve(posixJoin(directory, name)))
  }
  return files
}

const visibleEntries = (
  entries: ReadonlyArray<DiscoveredEntry>,
  roots: ReadonlyArray<string>,
  globalFiles: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredEntry> =>
  entries.filter((entry) => !roots.includes(entry.resolved) && !globalFiles.includes(entry.resolved))

const directSourcesOf = (visible: ReadonlyArray<DiscoveredEntry>): ReadonlyArray<string> => {
  const items: Array<string> = []
  for (const entry of visible) {
    if (!DOT_NAMES.includes(posixBasename(entry.item))) items.push(entry.item)
  }
  return items.toReversed()
}

const projectSourcesOf = (
  visible: ReadonlyArray<DiscoveredEntry>,
  files: HostKeepFiles,
): ReadonlyArray<DiscoveredProject> =>
  visible
    .filter((entry) => posixBasename(entry.item) === ".opencode")
    .toReversed()
    .map((entry) => ({ path: entry.item, present: !entry.missing && files.isDir(entry.item) }))

const discoverSources = (input: HostKeepInput): DiscoveredSources => {
  let systemPath = "/etc/opencode"
  if (input.platform === "darwin") systemPath = "/Library/Application Support/opencode"
  const global = globalConfigDirectory(input)
  const home = Option.getOrElse(input.env.get("OPENCODE_TEST_HOME"), () => input.osHome)
  const roots = [systemPath, global, posixJoin(home, ".claude"), posixJoin(home, ".agents")].map((item) =>
    input.files.resolve(item),
  )
  const current = input.files.resolve(input.directory)
  const directories = directoriesFor(input, roots, current)
  const discovered = directories.flatMap((directory) => entriesForDirectory(directory, input))
  const globalFiles = globalFilesOf(input, systemPath, global)
  const visible = visibleEntries(discovered, roots, globalFiles)
  const direct = directSourcesOf(visible)
  const project = projectSourcesOf(visible, input.files)
  const explicit = Option.map(configFileOf(input), (configured) => posixResolve(input.cwd, configured))
  return {
    direct,
    project,
    system: { path: systemPath, present: input.files.isDir(systemPath) },
    global,
    explicit,
    projectEnabled: !projectDisabled(input),
  }
}

const flagOverrides = (env: HostKeepEnv): ReadonlyMap<string, boolean> => {
  const overrides = new Map<string, boolean>()
  const raw = Option.getOrElse(env.get("OPENCODE_FLAGS"), () => "")
  for (const item of raw.split(",")) {
    const trimmed = item.trim()
    if (trimmed === "") continue
    if (trimmed.startsWith("-")) overrides.set(trimmed.slice(1), false)
    else overrides.set(trimmed, true)
  }
  return overrides
}

const overlayEnvOverride = (overrides: ReadonlyMap<string, boolean>): Option.Option<boolean> => {
  const direct = Option.fromUndefinedOr(overrides.get("project_overlay"))
  if (Option.isSome(direct)) return direct
  if (overrides.get("all") === true) return Option.some(true)
  return Option.none()
}

const overlayFlagEnabled = (docs: ReadonlyArray<ConfigDoc>, input: HostKeepInput): boolean => {
  const envOverride = overlayEnvOverride(flagOverrides(input.env))
  if (Option.isSome(envOverride)) return envOverride.value
  let experimental: Option.Option<ExperimentalDoc> = Option.none()
  let allFlags: Option.Option<boolean> = Option.none()
  for (const doc of docs) {
    if (Option.isNone(doc.experimental)) continue
    const block = doc.experimental.value
    experimental = doc.experimental
    if (Option.isSome(block.allFlags)) allFlags = block.allFlags
  }
  const configured = Option.orElse(
    Option.flatMap(experimental, (block) => block.projectOverlay),
    () => Option.filter(allFlags, (value) => value),
  )
  if (Option.isSome(configured)) return configured.value
  return input.channel === "local" || input.channel === "dev"
}

interface LoadedConfig {
  readonly docs: ReadonlyArray<ConfigDoc>
  readonly overlayUnresolved: boolean
}

interface OverlayDocs {
  readonly docs: ReadonlyArray<ConfigDoc>
  readonly unresolved: boolean
}

const docsBeforeOverlay = (input: HostKeepInput, sources: DiscoveredSources) => {
  const beforeContent: Array<ConfigDoc> = []
  beforeContent.push(...loadDirectoryDocs(sources.global, input.env, input.osHome, input.files))
  if (Option.isSome(sources.explicit)) {
    const loaded = loadFileDoc(sources.explicit.value, input.env, input.osHome, input.files)
    if (Option.isSome(loaded)) beforeContent.push(loaded.value)
  }
  for (const path of sources.direct) {
    const loaded = loadFileDoc(path, input.env, input.osHome, input.files)
    if (Option.isSome(loaded)) beforeContent.push(loaded.value)
  }
  for (const root of sources.project) {
    if (root.present) beforeContent.push(...loadDirectoryDocs(root.path, input.env, input.osHome, input.files))
  }
  const content: Array<ConfigDoc> = []
  if (Option.isSome(input.env.get("OPENCODE_CONFIG_CONTENT"))) {
    const text = Option.getOrElse(input.env.get("OPENCODE_CONFIG_CONTENT"), () => "")
    const loaded = loadVirtualDoc(text, input.directory, input.env, input.osHome, input.files)
    if (Option.isSome(loaded)) content.push(loaded.value)
  }
  const managed: Array<ConfigDoc> = []
  if (sources.system.present) managed.push(...loadDirectoryDocs(sources.system.path, input.env, input.osHome, input.files))
  return { beforeContent, content, managed }
}

const overlayDocsOf = (
  input: HostKeepInput,
  sources: DiscoveredSources,
  enabled: boolean,
): OverlayDocs => {
  if (!enabled || !sources.projectEnabled) return { docs: [], unresolved: false }
  return Option.match(input.projectID, {
    onNone: () => ({ docs: [], unresolved: true }),
    onSome: (projectID): OverlayDocs => {
      if (projectID === "global") return { docs: [], unresolved: false }
      const directory = posixJoin(sources.global, "project", projectID)
      if (!input.files.isDir(directory)) return { docs: [], unresolved: false }
      return { docs: loadDirectoryDocs(directory, input.env, input.osHome, input.files), unresolved: false }
    },
  })
}

const configDocsOf = (input: HostKeepInput, sources: DiscoveredSources): LoadedConfig => {
  const { beforeContent, content, managed } = docsBeforeOverlay(input, sources)
  const enabled = overlayFlagEnabled([...beforeContent, ...content, ...managed], input)
  const overlay = overlayDocsOf(input, sources, enabled)
  return {
    docs: [...beforeContent, ...overlay.docs, ...content, ...managed],
    overlayUnresolved: overlay.unresolved,
  }
}

/** The host's effective kept-tail token count for the session, or why it cannot be known. */
export const resolveTailTokens = (input: HostKeepInput): Result.Result<number, string> => {
  if (input.platform === "win32") return Result.fail("windows managed policy")
  if (input.osHome === "") return Result.fail("home directory unknown")
  if (hasManagedPreferences(input)) return Result.fail("managed preferences")
  if (input.consoleActive) return Result.fail("Console config")
  if (input.wellknown !== "none") return Result.fail("well-known config sources")
  const sources = discoverSources(input)
  const loaded = configDocsOf(input, sources)
  if (loaded.overlayUnresolved) return Result.fail("project id unknown")
  let tokens = HOST_KEEP_TOKENS
  for (const doc of loaded.docs) {
    if (Option.isSome(doc.keepTokens)) tokens = doc.keepTokens.value
  }
  return Result.succeed(tokens)
}

/** What a stored well-known sources value in the host's KV means: a non-empty array of origins is present. */
export const wellKnownStateFromStored = (stored: Option.Option<string>): WellKnownState =>
  Option.match(stored, {
    onNone: () => "none",
    onSome: (text) =>
      Option.match(parseJsonc(text), {
        onNone: () => "none",
        onSome: (value) => {
          if (!Array.isArray(value)) return "none"
          if (!Arr.every(value, Predicate.isString)) return "none"
          if (value.length > 0) return "present"
          return "none"
        },
      }),
  })
