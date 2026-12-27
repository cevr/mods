// The host's kept-tail size for a session, resolved from the same config layers the fork's loader reads: tests cover
// the layers' precedence, JSONC and variable substitution, the project overlay flag, the database path, and every
// condition under which the resolver refuses to guess.
import { expect, test } from "bun:test"
import { Option, Result, Schema } from "effect"
import {
  HOST_KEEP_TOKENS,
  resolveTailTokens,
  wellKnownDatabasePath,
  wellKnownStateFromStored,
  type HostKeepEnv,
  type HostKeepFiles,
  type HostKeepInput,
} from "./host-keep.ts"

const GLOBAL = "/home/u/.config/opencode"
const MANAGED = "/Library/Managed Preferences"

const envOf = (entries: ReadonlyArray<readonly [string, string]>): HostKeepEnv => {
  const values = new Map(entries)
  return { get: (name) => Option.fromUndefinedOr(values.get(name)) }
}

const filesOf = (
  files: ReadonlyArray<readonly [string, string]>,
  dirs: ReadonlyArray<string> = [],
  listings: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [],
): HostKeepFiles => {
  const fileMap = new Map(files)
  const dirSet = new Set(dirs)
  const listMap = new Map(listings)
  return {
    readText: (path) => Option.fromUndefinedOr(fileMap.get(path)),
    isFile: (path) => fileMap.has(path),
    isDir: (path) => dirSet.has(path),
    exists: (path) => fileMap.has(path) || dirSet.has(path),
    resolve: (path) => path,
    readDirectory: (path) => Option.fromUndefinedOr(listMap.get(path)),
  }
}

const baseInput = (): HostKeepInput => ({
  directory: "/proj",
  projectID: Option.some("prj_1"),
  channel: "local",
  env: envOf([]),
  platform: "darwin",
  osHome: "/home/u",
  cwd: "/proj",
  execPath: "/usr/local/bin/opencode",
  consoleActive: false,
  wellknown: "none",
  files: filesOf([], ["/proj"]),
})

const outcome = (input: HostKeepInput): string =>
  Result.match(resolveTailTokens(input), {
    onFailure: (why) => "failed: " + why,
    onSuccess: (value) => "tokens: " + String(value),
  })

const JsonText = Schema.fromJsonString(Schema.Json)
const config = (body: Schema.Json): string => Schema.encodeSync(JsonText)(body)

test("with no setting the host's own 15,000 stands, and global and project layers override it", () => {
  expect(outcome(baseInput())).toBe("tokens: " + String(HOST_KEEP_TOKENS))
  const global = baseInput()
  expect(
    outcome({
      ...global,
      files: filesOf([[GLOBAL + "/opencode.json", config({ compaction: { keep: { tokens: 9_000 } } })]], ["/proj"]),
    }),
  ).toBe("tokens: 9000")
  expect(
    outcome({
      ...global,
      files: filesOf(
        [
          [GLOBAL + "/opencode.json", config({ compaction: { keep: { tokens: 9_000 } } })],
          ["/proj/opencode.json", config({ compaction: { keep: { tokens: 4_000 } } })],
        ],
        ["/proj"],
      ),
    }),
  ).toBe("tokens: 4000")
  expect(
    outcome({
      ...global,
      files: filesOf(
        [
          [GLOBAL + "/opencode.json", config({ compaction: { preserve_recent_tokens: 7_000 } })],
          [
            "/proj/opencode.json",
            config({ compaction: { preserve_recent_tokens: 8_000, keep: { tokens: 4_000 } } }),
          ],
        ],
        ["/proj"],
      ),
    }),
  ).toBe("tokens: 4000")
})

test("config files are JSONC, substitute env and file values, and load the explicit and content layers", () => {
  const withConfig = baseInput()
  expect(
    outcome({
      ...withConfig,
      env: envOf([["HOST_KEEP", "4100"]]),
      files: filesOf(
        [
          [
            GLOBAL + "/opencode.json",
            '{\n  // the owner\'s kept-tail size\n  "compaction": { "keep": { "tokens": {env:HOST_KEEP} }, },\n}\n',
          ],
        ],
        ["/proj"],
      ),
    }),
  ).toBe("tokens: 4100")
  expect(
    outcome({
      ...withConfig,
      env: envOf([["OPENCODE_CONFIG", "/cfg/opencode.json"]]),
      files: filesOf(
        [
          [GLOBAL + "/opencode.json", config({ compaction: { keep: { tokens: 9_000 } } })],
          ["/cfg/opencode.json", config({ compaction: { keep: { tokens: 3_000 } } })],
        ],
        ["/proj"],
      ),
    }),
  ).toBe("tokens: 3000")
  expect(
    outcome({
      ...withConfig,
      env: envOf([
        ["OPENCODE_CONFIG", "/cfg/opencode.json"],
        ["OPENCODE_ADJACENT_CONFIG", "1"],
      ]),
      files: filesOf(
        [
          [GLOBAL + "/opencode.json", config({ compaction: { keep: { tokens: 9_000 } } })],
          ["/cfg/opencode.json", config({ compaction: { keep: { tokens: 3_000 } } })],
        ],
        ["/proj"],
      ),
    }),
  ).toBe("tokens: 9000")
  expect(
    outcome({
      ...withConfig,
      env: envOf([["OPENCODE_CONFIG_CONTENT", config({ compaction: { keep: { tokens: 7_000 } } })]]),
      files: filesOf(
        [
          [GLOBAL + "/opencode.json", config({ compaction: { keep: { tokens: 9_000 } } })],
          ["/proj/opencode.json", config({ compaction: { keep: { tokens: 4_000 } } })],
        ],
        ["/proj"],
      ),
    }),
  ).toBe("tokens: 7000")
})

test("the project overlay applies only with its flag or a local/dev channel, after the project and before content", () => {
  const global = config({ compaction: { keep: { tokens: 9_000 } }, experimental: { project_overlay: true } })
  const project = config({ compaction: { keep: { tokens: 4_000 } } })
  const overlay = config({ compaction: { keep: { tokens: 6_000 } } })
  const overlayDir = GLOBAL + "/project/prj_1"
  const files = filesOf(
    [
      [GLOBAL + "/opencode.json", global],
      ["/proj/opencode.json", project],
      [overlayDir + "/opencode.json", overlay],
    ],
    [overlayDir, "/proj"],
  )
  expect(outcome({ ...baseInput(), channel: "prod", files })).toBe("tokens: 6000")
  expect(outcome({ ...baseInput(), channel: "local", files })).toBe("tokens: 6000")
  const off = config({ compaction: { keep: { tokens: 9_000 } } })
  const withoutFlag = filesOf(
    [
      [GLOBAL + "/opencode.json", off],
      ["/proj/opencode.json", project],
      [overlayDir + "/opencode.json", overlay],
    ],
    [overlayDir, "/proj"],
  )
  expect(outcome({ ...baseInput(), channel: "prod", files: withoutFlag })).toBe("tokens: 4000")
  expect(outcome({ ...baseInput(), channel: "prod", projectID: Option.none(), files: withoutFlag })).toBe("tokens: 4000")
  expect(outcome({ ...baseInput(), channel: "prod", projectID: Option.none(), files })).toBe("failed: project id unknown")
  expect(outcome({ ...baseInput(), channel: "local", projectID: Option.none(), files: withoutFlag })).toBe(
    "failed: project id unknown",
  )
})

test("a project disabled by environment is skipped", () => {
  const files = filesOf(
    [
      [GLOBAL + "/opencode.json", config({ compaction: { keep: { tokens: 9_000 } } })],
      ["/proj/opencode.json", config({ compaction: { keep: { tokens: 4_000 } } })],
    ],
    ["/proj"],
  )
  expect(
    outcome({ ...baseInput(), env: envOf([["OPENCODE_DISABLE_PROJECT_CONFIG", "1"]]), files }),
  ).toBe("tokens: 9000")
})

test("every condition the resolver cannot know for certain refuses with its reason", () => {
  expect(outcome({ ...baseInput(), platform: "win32" })).toContain("failed: ")
  expect(outcome({ ...baseInput(), osHome: "" })).toBe("failed: home directory unknown")
  expect(outcome({ ...baseInput(), consoleActive: true })).toBe("failed: Console config")
  expect(outcome({ ...baseInput(), wellknown: "present" })).toBe("failed: well-known config sources")
  expect(outcome({ ...baseInput(), wellknown: "unknown" })).toBe("failed: well-known config sources")
  expect(
    outcome({
      ...baseInput(),
      files: filesOf([], ["/proj", MANAGED], [[MANAGED, ["ai.opencode.managed.plist"]]]),
    }),
  ).toBe("failed: managed preferences")
  expect(
    outcome({
      ...baseInput(),
      files: filesOf([], ["/proj", MANAGED], [[MANAGED, []]]),
    }),
  ).toBe("tokens: " + String(HOST_KEEP_TOKENS))
  expect(
    outcome({
      ...baseInput(),
      platform: "linux",
      files: filesOf([], ["/proj", MANAGED], [[MANAGED, ["ai.opencode.managed.plist"]]]),
    }),
  ).toBe("tokens: " + String(HOST_KEEP_TOKENS))
})

test("the well-known sources database path follows OPENCODE_DB, channel and data directory", () => {
  const input = { env: envOf([]), channel: "local", osHome: "/home/u", cwd: "/work" }
  expect(wellKnownDatabasePath(input)).toBe("/home/u/.local/share/opencode/opencode-local.db")
  expect(wellKnownDatabasePath({ ...input, channel: "prod" })).toBe("/home/u/.local/share/opencode/opencode.db")
  expect(wellKnownDatabasePath({ ...input, env: envOf([["XDG_DATA_HOME", "/data"]]) })).toBe(
    "/data/opencode/opencode-local.db",
  )
  expect(wellKnownDatabasePath({ ...input, channel: "custom" })).toBe(
    "/home/u/.local/share/opencode/opencode-custom.db",
  )
  expect(
    wellKnownDatabasePath({ ...input, channel: "custom", env: envOf([["OPENCODE_DISABLE_CHANNEL_DB", "1"]]) }),
  ).toBe("/home/u/.local/share/opencode/opencode.db")
  expect(wellKnownDatabasePath({ ...input, env: envOf([["OPENCODE_DB", "/tmp/x.db"]]) })).toBe("/tmp/x.db")
  expect(wellKnownDatabasePath({ ...input, env: envOf([["OPENCODE_DB", "rel.db"]]) })).toBe(
    "/home/u/.local/share/opencode/rel.db",
  )
  expect(wellKnownDatabasePath({ ...input, env: envOf([["OPENCODE_DB", ":memory:"]]) })).toBe(":memory:")
})

test("a stored well-known sources value is present only when it is a non-empty array of origins", () => {
  expect(wellKnownStateFromStored(Option.none())).toBe("none")
  expect(wellKnownStateFromStored(Option.some("[]"))).toBe("none")
  expect(wellKnownStateFromStored(Option.some('["https://config.example"]'))).toBe("present")
  expect(wellKnownStateFromStored(Option.some('"not an array"'))).toBe("none")
  expect(wellKnownStateFromStored(Option.some('["origin", 1]'))).toBe("none")
  expect(wellKnownStateFromStored(Option.some("not json"))).toBe("none")
})
