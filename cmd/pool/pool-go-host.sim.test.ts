// OpenCode Go in the pool as an installed host has it: the pool's options are the ones daily writes for one of the
// owner's hosts (scripts/host-settings.ts `poolEntry`, here bite-cristian-hel's), the Go key signed in the normal way (an
// `opencode-go` credential of method key, active), and the usage endpoint the world's fake (sim/go.ts; nothing reaches
// opencode.ai). The Go pool is a pool like any other: its status shows its three windows, each with its reset. And
// where no pool paces a provider a session runs on, the push status says so in words rather than list nothing.
import { Effect, Match, Option, Schema } from "effect"
import { decodePools, poolStatusRows } from "../../mods/orchestrate/pool-status.ts"
import { poolEntry } from "../../scripts/host-settings.ts"
import * as Go from "../../sim/go.ts"
import type { Login } from "../../sim/host.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-go-host.sim.test.ts")
const decodeText = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))
const decodeOptions = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const DIRECTORY = "/scratch/go-host"
const POOL = "dotfiles-opencode.pool"
const HOST = "bite-cristian-hel"
const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const KEY = "sim-go-host-key"
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * The pool's options daily writes for the host (its login store a sim directory), with the fake's usage endpoint and no
 * outside file or sweep; `paced` "openai only" is the base's entry, which paced no OpenCode Go.
 */
const hostOptions = (paced: "installed" | "openai only") => {
  const overrides = Match.value(paced).pipe(Match.when("openai only", () => ({ paced: { openai: "openai" } })), Match.orElse(() => ({})))
  const options = Match.value(poolEntry("/installed/mods/pool", "/nonexistent/sim/pool-auth", { host: HOST, user: "first-user" })).pipe(
    Match.when(Match.string, () => ({})),
    Match.orElse((entry) => Option.getOrElse(Option.fromUndefinedOr(entry.options), () => ({}))),
  )
  return decodeOptions({ ...options, ...overrides, sweepMinutes: 0, usageURLs: { "opencode-go": Go.USAGE_URL }, limitsFile: "/nonexistent/sim/limits.json" })
}

/** A host with the Go key signed in (`key` "signed in", else none), its pool loaded with `options`, and a session on OpenCode Go's swarm model. */
const hostWorld = (seed: number, options: ReturnType<typeof hostOptions>, key: "signed in" | "none" = "signed in", start: "start" | "no start" = "start") => Effect.gen(function* () {
  const backend = Go.make()
  backend.accounts.set(KEY, {
    rolling: Go.meter(40, World.START + 3 * HOUR),
    weekly: Go.meter(20, World.START + 4 * DAY),
    monthly: Go.meter(5, World.START + 25 * DAY),
  })
  const world = World.make({
    seed, model: MODEL, latency: [1, 10], script: () => World.say("done"),
    provider: { id: "opencode-go", baseURL: "http://127.0.0.1:11", handle: () => Effect.succeed(new Response("data: {\"type\":\"message_stop\"}\n\n")) },
    integrations: { "opencode-go": Match.value(key).pipe(
      Match.when("none", (): ReadonlyArray<Login> => []),
      Match.orElse((): ReadonlyArray<Login> => [{ id: "cred_go", label: "Go", access: KEY, refresh: "", expires: World.START + 30 * DAY, method: "key" }]),
    ) },
  })
  const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
  yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), { directory: DIRECTORY, options })
  if (start === "no start") return world
  const session = yield* world.session(DIRECTORY, { title: "DeepSeek worker", model: MODEL })
  yield* world.prompt(session, "say done")
  yield* world.advance(MINUTE)
  return world
})

seeded("on an installed host with the Go key signed in, the pool's status and its push status show OpenCode Go's three windows, each with its reset", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = yield* hostWorld(seed, hostOptions("installed"))
    const status = yield* world.rpc(POOL, "status", {})
    expect(status).toMatchObject({ "opencode-go": { accounts: [{ credentialID: "cred_go", reading: { windows: [
      { name: "5h", utilization: 0.4, resetAt: World.START + 3 * HOUR },
      { name: "7d", utilization: 0.2, resetAt: World.START + 4 * DAY },
      { name: "1mo", utilization: 0.05, resetAt: World.START + 25 * DAY },
    ] } }] } })
    const push = decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text
    expect(push).toMatch(/Pool opencode-go: 5h 40%[^·]*, reset .* · 7d 20%[^·]*, reset .* · 1mo 5%[^·]*, reset /u)
    expect(push).not.toContain("no pool here paces it")
    expect(printed([status, push, world.logs()])).not.toContain(KEY)
  }))

seeded("on an installed host with the Go key signed in, before any start and again after a restart, pool_push never says no key is signed in", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = yield* hostWorld(seed, hostOptions("installed"), "signed in", "no start")
    // Unread until the next start, or its windows when a read has happened: never "not tracked".
    const said = (text: string) => {
      expect(text).not.toContain("not tracked")
      expect(text).toMatch(/Pool opencode-go( \(unread: its meters are read at the next start on it\)|: 5h 40%)/u)
    }
    said(decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text)
    yield* world.advance(1_000)
    said(decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text)
    yield* world.restart
    said(decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text)
    expect(poolStatusRows(decodePools(yield* world.rpc(POOL, "status", {})), Option.none()).some((row) => row.startsWith("opencode-go · not tracked"))).toBe(false)
  }))

seeded("a session on OpenCode Go where no pool paces it: the push status says so in words, not nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = yield* hostWorld(seed, hostOptions("openai only"))
    const status = yield* world.rpc(POOL, "status", {})
    expect(Object.keys(decodeOptions(status))).not.toContain("opencode-go")
    const push = decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text
    expect(push).toContain(`Provider opencode-go: 1 session ran on it on ${HOST} in the last hour, but no pool here paces it`)
    // An hour on, with no step since, it is in use no more.
    yield* world.advance(HOUR)
    expect(decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text).not.toContain("Provider opencode-go")
  }))

seeded("on an installed host with no Go key, a start on OpenCode Go runs unpaced, never held or refused, and the status says why", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = yield* hostWorld(seed, hostOptions("installed"), "none")
    const pace = yield* world.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id })
    expect(pace).toMatchObject({ ok: true, measured: false, tracking: "not-tracked-no-pool-login" })
    const launch = yield* world.rpc(POOL, "reserveLaunch", { ...MODEL, model: MODEL.id, sessionID: "parent", launchID: "no-key" })
    expect(launch).toMatchObject({ ok: true, tracking: "not-tracked-no-pool-login" })
    const status = yield* world.rpc(POOL, "status", {})
    expect(status).toMatchObject({ "opencode-go": { accounts: [], untrackedRoutes: { "opencode-go": "not-tracked-no-pool-login" } } })
    // Both statuses say it in words: not tracked, why, that starts run unpaced, and how to sign in; never "unread".
    const push = decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text
    expect(push).toContain("Pool opencode-go is not tracked: no OpenCode Go key or login is signed in on this host, so starts on it run unpaced. To track it, sign in: opencode auth login.")
    expect(push).not.toContain("unread")
    expect(poolStatusRows(decodePools(status), Option.none())).toContain(
      "opencode-go · not tracked: no key or login is signed in for it on this host, so starts on it run unpaced. To track it, sign in: opencode auth login",
    )
  }))
