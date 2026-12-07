// No pool log line names a login's label, email, or secret key, for any provider.
// Proves both OpenCode Go (labelled API keys answering 429 then 401, plus unread usage)
// and a Claude store login (store refresh + 429 + 401 + unread usage) emit the expected
// pool warnings/info lines without ever writing a label, email, or key to any log.
import { Effect, Option } from "effect"
import * as MemorySlots from "@dotfiles/opencode-pool/memory/slots"
import { encodeRefresh } from "@dotfiles/opencode-pool/anthropic/store/store"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-log-privacy.sim.test.ts")

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WORK = "/scratch/log-privacy"
const STORE = "/scratch/log-privacy-store"
const RUN_LIMIT_MS = 120_000
const GO_MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const CLAUDE_MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }

const GO_KEY_A = "sim-go-secret-alpha-9101"
const GO_KEY_B = "sim-go-secret-beta-9202"
const GO_KEY_C = "sim-go-secret-gamma-9303"
const GO_LABEL_A = "vfy-go-label-alpha-7c1a"
const GO_LABEL_B = "owner-go-beta@example.invalid"
const GO_LABEL_C = "vfy-go-label-gamma-5e3c"

const CLAUDE_LABEL_A = "vfy-claude-label-alpha-4b2d"
const CLAUDE_LABEL_B = "owner-claude-beta@example.invalid"
const CLAUDE_LABEL_C = "vfy-claude-label-gamma-9f8e"

const bearerOf = (request: Request): string =>
  Option.getOrElse(Option.fromNullishOr(request.headers.get("authorization")), () => "").replace(/^Bearer\s+/iu, "")

const slot = (label: string) => `${STORE}/.slots/anthropic/${encodeURIComponent(label)}`

const signIn = (slots: MemorySlots.MemorySlots, label: string, tokens: { readonly access: string; readonly refresh: string; readonly expires: number }) =>
  slots.put(slot(label), encodeRefresh({ type: "oauth", ...tokens, metadata: { owner: "store" } }, tokens))

const turn = (world: World.World, text: string, limitMs = 10_000) =>
  Effect.gen(function* () {
    const id = yield* world.session(WORK, { title: "No auxiliary title request" })
    yield* world.prompt(id, text)
    yield* world.until(() => world.sessions.get(id)?.running === false, limitMs)
    return id
  })

const logMessages = (world: World.World) => world.logs().map((entry) => entry.message)

seeded("OpenCode Go 429, 401, and unread usage logs contain zero labels, emails, or keys", ({ seed, expect }) =>
  Effect.gen(function* () {
    const backend = Go.make()
    const fresh: Go.Account = {
      rolling: Go.meter(5, World.START + 4 * HOUR),
      weekly: Go.meter(10, World.START + 4 * DAY),
      monthly: Go.meter(5, World.START + 25 * DAY),
    }
    backend.accounts.set(GO_KEY_A, fresh)
    backend.accounts.set(GO_KEY_B, fresh)
    backend.accounts.set(GO_KEY_C, fresh)

    let phase: "refuse-429" | "refuse-401" = "refuse-429"
    let key429 = Option.none<string>()
    let key401 = Option.none<string>()
    let unreadUsage = false

    const world = World.make({
      seed,
      model: GO_MODEL,
      latency: [1, 10],
      script: () => World.say("done"),
      provider: {
        id: "opencode-go",
        baseURL: "http://127.0.0.1:11",
        handle: (request) =>
          Effect.sync(() => {
            const key = bearerOf(request)
            if (phase === "refuse-429") {
              if (Option.isNone(key429)) key429 = Option.some(key)
              if (Option.contains(key429, key)) {
                return Response.json(
                  { type: "error", error: { type: "rate_limit_error", message: "Go rate limit" } },
                  { status: 429, headers: { "retry-after": "300" } },
                )
              }
            }
            if (phase === "refuse-401") {
              if (Option.isNone(key401)) key401 = Option.some(key)
              if (Option.contains(key401, key)) {
                return Response.json(
                  { type: "error", error: { type: "authentication_error", message: "Invalid key" } },
                  { status: 401 },
                )
              }
            }
            return new Response('data: {"type":"message_stop"}\n\n')
          }),
      },
      integrations: {
        "opencode-go": [
          { id: "cred_go_a", label: GO_LABEL_A, access: GO_KEY_A, refresh: "", expires: World.START + 30 * DAY, method: "key" },
          { id: "cred_go_b", label: GO_LABEL_B, access: GO_KEY_B, refresh: "", expires: World.START + 30 * DAY, method: "key" },
          { id: "cred_go_c", label: GO_LABEL_C, access: GO_KEY_C, refresh: "", expires: World.START + 30 * DAY, method: "key" },
        ],
      },
    })
    const wrappedBackend: Provider.Backend = {
      origin: backend.origin,
      handle: (request) =>
        Effect.suspend(() => {
          if (unreadUsage) return Effect.succeed(new Response("unauthorized", { status: 401 }))
          return backend.handle(request)
        }),
    }
    const network = Provider.make({ seed, accounts: {}, backends: [wrappedBackend] }, world.runtime)
    yield* world.load(Plugins.anthropicAuth(network), { directory: WORK })
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: WORK,
      options: {
        providers: {},
        paced: { "opencode-go": "opencode-go" },
        sweepMinutes: 1,
        resets: false,
        usageURLs: { "opencode-go": Go.USAGE_URL },
        limitsFile: "/nonexistent/sim/limits.json",
      },
    })

    // Trigger a 429 hold and failover.
    yield* turn(world, "trigger go 429")
    // Trigger a 401 hold and failover.
    phase = "refuse-401"
    yield* turn(world, "trigger go 401")
    // Trigger an unread usage warning on sweep past the usage cache window.
    unreadUsage = true
    yield* world.advance(15 * MINUTE)
    yield* world.until(() => logMessages(world).some((entry) => entry.includes("came back unread")), 2 * MINUTE)

    const messages = logMessages(world)
    const held429 = messages.filter((entry) => entry.includes("pool: held") && entry.includes("429"))
    const held401 = messages.filter((entry) => entry.includes("pool: held") && entry.includes("401"))
    const unreadLines = messages.filter((entry) => entry.includes("came back unread"))
    expect(held429.length).toBeGreaterThan(0)
    expect(held401.length).toBeGreaterThan(0)
    expect(unreadLines.length).toBeGreaterThan(0)
    for (const entry of [...held429, ...held401, ...unreadLines]) {
      expect(entry).toMatch(/acct:[0-9a-f]{12}/)
    }

    const allLogs = world.logs().map(line).join("\n")
    for (const secret of [GO_KEY_A, GO_KEY_B, GO_KEY_C, GO_LABEL_A, GO_LABEL_B, GO_LABEL_C]) {
      expect(allLogs).not.toContain(secret)
    }
  }),
)

seeded("Claude store login 429, 401, refresh, and unread usage logs contain zero labels, emails, or tokens", ({ seed, expect }) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, [CLAUDE_LABEL_A, CLAUDE_LABEL_B, CLAUDE_LABEL_C])
    let phase: "refuse-429" | "refuse-401" = "refuse-429"
    let acct429 = Option.none<string>()
    let acct401 = Option.none<string>()
    let failUsage = false

    const world = World.make({
      seed,
      model: CLAUDE_MODEL,
      script: () => World.say(""),
      anthropic: {
        accounts,
        token: () => ({ kind: "rotate" }),
        usageRefused: () => failUsage,
        script: ({ account, body }): Provider.Answer => {
          const tools = body["tools"]
          if (!Array.isArray(tools) || tools.length === 0) return { kind: "ok", text: "Greeting" }
          if (phase === "refuse-429") {
            if (Option.isNone(acct429) && account !== "") acct429 = Option.some(account)
            if (Option.contains(acct429, account)) {
              return { kind: "usage-429", claim: "five_hour", resetAt: World.START + 3 * HOUR }
            }
          }
          if (phase === "refuse-401") {
            if (Option.isNone(acct401) && account !== "") acct401 = Option.some(account)
            if (Option.contains(acct401, account)) {
              return { kind: "unauthorized" }
            }
          }
          return { kind: "ok", text: "Served on Claude store." }
        },
      },
    })
    const slots = MemorySlots.make()
    // First slot starts expired so store refresh runs and logs too.
    signIn(slots, CLAUDE_LABEL_A, { ...accounts[CLAUDE_LABEL_A], expires: World.START - 1000 })
    signIn(slots, CLAUDE_LABEL_B, { ...accounts[CLAUDE_LABEL_B], expires: World.START + 8 * HOUR })
    signIn(slots, CLAUDE_LABEL_C, { ...accounts[CLAUDE_LABEL_C], expires: World.START + 8 * HOUR })
    const stores = Plugins.stores(slots, world.provider())
    yield* world.load(Plugins.anthropicAuth(world.provider(), stores.registry), { directory: WORK })
    yield* world.load(Plugins.pool(new Map(), stores), {
      directory: WORK,
      options: {
        sweepMinutes: 1,
        limitsFile: "/nonexistent/sim/limits.json",
        sources: [{ kind: "store", dir: STORE, tokenURL: `${Provider.ORIGIN}/v1/oauth/token` }],
      },
    })

    yield* turn(world, "trigger claude 429", RUN_LIMIT_MS)
    phase = "refuse-401"
    yield* turn(world, "trigger claude 401", RUN_LIMIT_MS)
    failUsage = true
    yield* world.advance(45 * MINUTE)
    yield* world.until(() => logMessages(world).some((entry) => entry.includes("came back unread")), 2 * MINUTE)

    const messages = logMessages(world)
    const held429 = messages.filter((entry) => entry.includes("pool: held") && entry.includes("429"))
    const held401 = messages.filter((entry) => entry.includes("pool: held") && entry.includes("401"))
    const refreshes = messages.filter((entry) => entry.includes("store refresh"))
    const unreadLines = messages.filter((entry) => entry.includes("came back unread"))
    expect(held429.length).toBeGreaterThan(0)
    expect(held401.length).toBeGreaterThan(0)
    expect(refreshes.length).toBeGreaterThan(0)
    expect(unreadLines.length).toBeGreaterThan(0)
    for (const entry of [...held429, ...held401, ...refreshes, ...unreadLines]) {
      expect(entry).toMatch(/acct:[0-9a-f]{12}/)
    }

    const allLogs = world.logs().map(line).join("\n")
    for (const label of [CLAUDE_LABEL_A, CLAUDE_LABEL_B, CLAUDE_LABEL_C]) {
      expect(allLogs).not.toContain(label)
    }
    for (const account of Object.values(accounts)) {
      expect(allLogs).not.toContain(account.access)
      expect(allLogs).not.toContain(account.refresh)
    }
  }),
)
