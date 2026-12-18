import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { Health, healthOf } from "../health.ts"
import { proven, recordText } from "../record.ts"
import { it } from "effect-bun-test"
import { settingsFor } from "./install.ts"
import { accountsOf, configuredBy, configuredOf, connectedOf, listedOf, pidOf, pooledOf, providersOf, restartPlace, serverConfigsOf, sessionOf } from "./service.ts"

const SETTINGS = settingsFor({ host: "h", home: "/h", state: "/h/.local/state", checkout: "/h/dotfiles", fork: "/h/opencode", bun: "/h/bin/bun", resident: "/h/resident", launcher: "/h/bin/opencode" })
const STEP_ENV = { PATH: "/h/bin:/usr/bin", OPENCODE_DEV: "/h/opencode" }
const LINGER = { platform: "linux", uid: Option.some(1000), present: ["/run/user/1000", "/run/user/1000/bus"] }

describe("the environment the handoff gives the service's restart", () => {
  test("a handoff run from a cron-started service gives the restart the user's session names", () => {
    const { place, said } = restartPlace(SETTINGS, STEP_ENV, { HOME: "/h", PATH: "/usr/bin" }, LINGER)
    expect(place).toEqual({ cwd: "/h/dotfiles", env: { ...STEP_ENV, XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" } })
    expect(said).toBe("session environment: added XDG_RUNTIME_DIR; added DBUS_SESSION_BUS_ADDRESS")
  })

  test("names the inherited environment already has are left as they are", () => {
    const { place, said } = restartPlace(SETTINGS, STEP_ENV, { XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:abstract=x" }, LINGER)
    expect(place.env).toEqual(STEP_ENV)
    expect(said).toBe("session environment: XDG_RUNTIME_DIR already set; DBUS_SESSION_BUS_ADDRESS already set")
  })

  test("no runtime directory, or macOS: nothing is added, and the line says why", () => {
    expect(restartPlace(SETTINGS, STEP_ENV, {}, { ...LINGER, present: [] })).toEqual({
      place: { cwd: "/h/dotfiles", env: STEP_ENV },
      said: "session environment: XDG_RUNTIME_DIR not added: /run/user/1000 is absent; DBUS_SESSION_BUS_ADDRESS not added: /run/user/1000/bus is absent",
    })
    expect(restartPlace(SETTINGS, STEP_ENV, {}, { platform: "darwin", uid: Option.some(501), present: [] })).toEqual({ place: { cwd: "/h/dotfiles", env: STEP_ENV }, said: "session environment: nothing added on darwin" })
  })
})

describe("the running service's own session environment, as the handoff reads it", () => {
  const files = (entries: Record<string, string>) => (path: string) => Effect.succeed(Option.fromNullishOr(entries[path]))
  const REG = "/h/.local/state/opencode/service.json"

  it.effect("read from /proc/<pid>/environ of the registered service, on Linux", () =>
    Effect.gen(function* () {
      const read = files({ [REG]: `{"url":"http://127.0.0.1:4096","pid":4242}`, "/proc/4242/environ": "HOME=/h\0PATH=/usr/bin\0" })
      expect(yield* sessionOf("linux", REG, read)).toEqual(Option.some("missing XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS"))
      const healed = files({ [REG]: `{"url":"u","pid":7}`, "/proc/7/environ": "XDG_RUNTIME_DIR=/run/user/1000\0DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus\0" })
      expect(yield* sessionOf("linux", REG, healed)).toEqual(Option.some("ok"))
    }),
  )

  it.effect("none off Linux, or when the registration names no pid", () =>
    Effect.gen(function* () {
      expect(yield* sessionOf("darwin", REG, files({ [REG]: `{"pid":1}`, "/proc/1/environ": "" }))).toEqual(Option.none())
      expect(yield* sessionOf("linux", REG, files({ [REG]: `{"url":"u"}` }))).toEqual(Option.none())
      expect(pidOf("not json")).toEqual(Option.none())
    }),
  )
})

describe("what the restarted service says, as the handoff reads it", () => {
  test("its plugin list: each local plugin's directory, and the error of one that failed", () => {
    const text = `{"location":{"directory":"/r"},"data":[{"id":"opencode.agent","source":{"type":"builtin"},"features":{"server":true},"state":{"status":"active"}},{"id":"dotfiles-opencode.pool","source":{"type":"local","path":"/d/opencode/cmd/pool"},"features":{"server":true},"state":{"status":"failed","error":"Cannot find package"}},{"source":{"type":"local","path":"/d/opencode/cmd/queue"},"features":{},"state":{"status":"active"}}]}`
    expect(listedOf(text)).toEqual(
      Option.some([
        { path: Option.none(), failed: Option.none() },
        { path: Option.some("/d/opencode/cmd/pool"), failed: Option.some("Cannot find package") },
        { path: Option.some("/d/opencode/cmd/queue"), failed: Option.none() },
      ]),
    )
    expect(listedOf("not json")).toEqual(Option.none())
  })

  test("the pool's status answer: its accounts over every pool", () => {
    expect(accountsOf(`{"output":{"anthropic":{"accounts":[{"credentialID":"a","load":0}, {"credentialID":"b"}]},"openai":{"accounts":[{"credentialID":"c"}]}}}`)).toEqual(Option.some(3))
    expect(accountsOf(`{"output":{}}`)).toEqual(Option.some(0))
    expect(accountsOf("Error: no RPC dotfiles-opencode.pool")).toEqual(Option.none())
  })

  test("the server config's local plugins: the entries that are directories, bare or with options", () => {
    expect(configuredOf(`{"plugins":["/d/cmd/queue",{"package":"/d/cmd/pool","options":{}},"-opencode.tool.schedule","some-npm-plugin"]}`)).toEqual(["/d/cmd/queue", "/d/cmd/pool"])
    expect(configuredOf("")).toEqual([])
  })

  test("the providers the config's models use: the default model, each agent's, the planner's", () => {
    const config = `{"model":"anthropic/claude-opus-5-5#medium","plugins":["/d/cmd/queue",{"package":"/d/cmd/orchestrate","options":{"codex":{"pool":true},"planner":{"model":"fable/claude-fable-5-2"}}},{"package":"/d/cmd/pool","options":{"planner":3}}],"agents":{"planner":{"model":"anthropic/claude-opus-5-5"},"worker":{"model":"openai/sol-6"},"plain":{"steps":3}}}`
    expect(providersOf([config])).toEqual(["anthropic", "openai", "fable"])
    expect(providersOf([`{"model":"no-provider"}`])).toEqual([])
    // Each place a model sits names its provider on its own.
    expect(providersOf([`{"model":"anthropic/claude-opus-5-5","agents":{"plain":{"steps":3}}}`])).toEqual(["anthropic"])
    expect(providersOf([`{"agents":{"worker":{"model":"openai/sol-6"}}}`])).toEqual(["openai"])
    expect(providersOf([`{"plugins":[{"package":"/d/cmd/orchestrate","options":{"planner":{"model":"fable/claude-fable-5-2"}}}]}`])).toEqual(["fable"])
    expect(providersOf([""])).toEqual([])
  })

  test("over the global config and the tree's, as the fork folds them: the last config's model per agent and default, every planner", () => {
    const globalConfig = `{"model":"groq/fast","agents":{"worker":{"model":"openai/sol-6","steps":4},"build":{"model":"xai/grok"}}}`
    const tree = `{"model":"anthropic/claude-opus-5-5","agents":{"worker":{"model":"anthropic/claude-opus-5-5"},"planner":{"model":"fable/claude-fable-5-2"}}}`
    // The owner's hand-set worker model and default lose to the tree's; his other agent's model stands.
    expect(providersOf([globalConfig, tree]).toSorted()).toEqual(["anthropic", "fable", "xai"])
    // In the other order the global would win: the order is the fork's load order, never a union.
    expect(providersOf([tree, globalConfig]).toSorted()).toEqual(["fable", "groq", "openai", "xai"])
  })

  test("the logins: providers whose pool lists an account, and integrations with a connection", () => {
    expect(pooledOf(`{"output":{"anthropic":{"accounts":[]},"openai":{"accounts":[{"credentialID":"c"}]}}}`)).toEqual(["openai"])
    expect(pooledOf("Error")).toEqual([])
    const integrations = `{"location":{"directory":"/r"},"data":[{"id":"anthropic","name":"Anthropic","methods":[],"connections":[]},{"id":"openai","name":"OpenAI","methods":[],"connections":[{"type":"credential","id":"x","label":"l","method":"oauth"}]},{"id":"groq","name":"Groq","methods":[],"connections":[{"type":"env","name":"GROQ_API_KEY"}]}]}`
    expect(connectedOf(integrations)).toEqual(Option.some(["openai", "groq"]))
    expect(connectedOf("not json")).toEqual(Option.none())
  })
})

describe("the configs the health check reads, on a tree build", () => {
  const VERSION = "2.3.0-prime.056a7066.1c82e080"
  const record = recordText(proven({ version: VERSION, command: [`/s/opencode-${VERSION}`], dotfiles: "d".repeat(40), fork: "f".repeat(40) }))

  test("are the global server config and the installed build's tree's, which the fork binds over it", () => {
    expect(serverConfigsOf("/h/.config/opencode/opencode.json", Option.some(record))).toEqual(["/h/.config/opencode/opencode.json", `/s/opencode-${VERSION}.plugins/config/opencode.json`])
    expect(serverConfigsOf("/h/.config/opencode/opencode.json", Option.none())).toEqual(["/h/.config/opencode/opencode.json"])
  })

  test("after the strip our plugins are configured by the tree's config alone, and the providers come from both", () => {
    const stripped = `{"model":"anthropic/claude-opus","plugins":["/elsewhere/plugin"]}`
    const tree = `{"plugins":["/s/t.plugins/entries/server/pool","/elsewhere/plugin"],"agents":{"planner":{"model":"openai/gpt"}}}`
    expect(configuredBy([stripped, tree])).toEqual({ configured: ["/elsewhere/plugin", "/s/t.plugins/entries/server/pool"], providers: ["anthropic", "openai"] })
  })

  const reading = (providers: ReadonlyArray<string>, logins: ReadonlyArray<string>) => ({ configured: [], listed: [], accounts: Option.some(1), providers, logins, placement: Option.none() })

  test("a role model the owner set by hand and the tree overrides fails no build, though its provider has no login", () => {
    const globalConfig = `{"agents":{"worker":{"model":"openai/sol-6","steps":4}}}`
    const tree = `{"agents":{"worker":{"model":"anthropic/claude-opus-5-5"}}}`
    expect(healthOf(reading(configuredBy([globalConfig, tree]).providers, ["anthropic"]), ["anthropic", "openai"])).toEqual(Health.Healthy())
  })

  test("the tree's own role model with no login fails the build that had one before, and is reported when there was none", () => {
    const globalConfig = `{"agents":{"worker":{"model":"anthropic/claude-opus-5-5"}}}`
    const tree = `{"agents":{"worker":{"model":"fable/claude-fable-5-2"}}}`
    const providers = configuredBy([globalConfig, tree]).providers
    expect(Health.$is("Sick")(healthOf(reading(providers, ["anthropic"]), ["anthropic", "fable"]))).toBe(true)
    expect(healthOf(reading(providers, ["anthropic"]), ["anthropic"])).toEqual(Health.Unsigned({ providers: ["fable"] }))
  })
})
