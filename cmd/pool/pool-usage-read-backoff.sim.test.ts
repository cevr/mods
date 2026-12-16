// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A rate-limited usage read backs off: an Anthropic usage endpoint that answers
// 429 with retry-after 0 (or missing, or negative) makes the next usage read of
// that account wait at least 60 s of virtual time, consecutive such answers
// back off to 120 s and stay capped there, a successful read resets it, and a
// longer retry-after is honoured as before (never shortened). The warning line
// is logged once per backoff step, not once per attempt, and another account
// keeps its own wait.
import { Effect, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { decodePace } from "./pool-reset-backed-pace.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-usage-read-backoff.sim.test.ts")

const POOL = "dotfiles-opencode.pool"
const WORK = "/scratch/usage-read-backoff"
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }

type Reply = { readonly kind: "ok" } | { readonly kind: "rate-limited"; readonly retryAfter: Option.Option<string> }

/** A world of Anthropic logins over the simulated provider, where a test scripts the usage endpoint's answers per account. */
const setup = (seed: number, names: ReadonlyArray<string>, reply: (account: string) => Reply) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, names)
    const now = World.START
    let at = () => now
    const refused = (account: string) => {
      if (reply(account).kind === "rate-limited") return true
      return false
    }
    const retryAfterOf = (account: string) => {
      const answer = reply(account)
      if (answer.kind === "rate-limited") return answer.retryAfter
      return Option.none<string>()
    }
    const world = World.make({
      seed,
      model: MODEL,
      script: () => World.say(""),
      anthropic: {
        accounts,
        quota: () => ({
          fiveHour: { utilization: 0.2, resetAt: at() + 3 * HOUR },
          sevenDay: { utilization: 0.1, resetAt: at() + 3.5 * DAY },
          fable: { utilization: 0.1, resetAt: at() + 3.5 * DAY, ofWeekly: 0.5 },
        }),
        usageRefused: refused,
        usageRetryAfter: retryAfterOf,
      },
      integrations: {
        anthropic: names.map((id) => ({ id, label: id, ...accounts[id]!, expires: now + 10 * HOUR })),
      },
    })
    at = () => world.now()
    const provider = world.provider()
    yield* world.load(Plugins.anthropicAuth(provider), { directory: WORK })
    yield* world.load(Plugins.pool(new Map(), Plugins.network(provider)), {
      directory: WORK,
      options: { sweepMinutes: 0, limitsFile: "/nonexistent/usage-read-backoff/limits.json" },
    })
    const session = yield* world.session(WORK, { id: "ses_usage_read_backoff", title: "No auxiliary title request" })
    const pace = () => Effect.map(world.rpc(POOL, "pace", { providerID: "anthropic", model: MODEL.id, sessionID: session }), decodePace)
    yield* world.advance(7_000)
    return { world, provider, pace }
  })

const usageReads = (provider: Provider.Provider, account: string) =>
  provider.received().filter((request) => request.path === "/api/oauth/usage" && request.account === account)
const unreadWarnings = (world: World.World) =>
  world.logs().filter((entry) => entry.level === "Warn" && entry.message.includes("usage read of") && entry.message.includes("came back unread"))

seeded("a rate-limited usage read with retry-after 0, missing or negative backs off 60 s, then 120 s capped, and a successful read resets it", ({ seed, expect }) =>
  Effect.gen(function* () {
    let reply: (account: string) => Reply = () => ({ kind: "ok" })
    const { world, provider, pace } = yield* setup(seed, ["a"], (account) => reply(account))
    expect(yield* pace()).toMatchObject({ ok: true, measured: true, eligible: ["a"] })
    for (const [label, retryAfter] of [["retry-after 0", Option.some("0")], ["missing retry-after", Option.none<string>()], ["negative retry-after", Option.some("-1")]] as const) {
      const readBefore = usageReads(provider, "a").length
      const warningsBefore = unreadWarnings(world).length
      // The account's reading is stale, so the next pace reads usage.
      yield* world.advance(31 * MINUTE)
      reply = () => ({ kind: "rate-limited", retryAfter })
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: false, eligible: ["a"] })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 1)
      const first = usageReads(provider, "a").at(-1)!.at
      // No usage read and no warning line before 60 s of virtual time, however many paces ask.
      for (const step of [1_000, 2_000, 56_000]) {
        yield* world.advance(step)
        expect((yield* pace()).ok, label).toBe(true)
      }
      expect([usageReads(provider, "a").length, unreadWarnings(world).length], label).toEqual([readBefore + 1, warningsBefore + 1])
      // At 60 s the next read happens, fails again, and the back-off grows to 120 s.
      yield* world.advance(1_000)
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: false })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 2)
      const second = usageReads(provider, "a").at(-1)!.at
      expect(second - first, label).toBe(MINUTE)
      expect(unreadWarnings(world).length, label).toBe(warningsBefore + 2)
      // Not before 120 s from the second answer; at 120 s it reads again, still capped at 120 s after.
      yield* world.advance(60_000)
      expect((yield* pace()).ok, label).toBe(true)
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 2)
      yield* world.advance(59_000)
      expect((yield* pace()).ok, label).toBe(true)
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 2)
      yield* world.advance(1_000)
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: false })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 3)
      const third = usageReads(provider, "a").at(-1)!.at
      expect(third - second, label).toBe(2 * MINUTE)
      expect(unreadWarnings(world).length, label).toBe(warningsBefore + 3)
      yield* world.advance(119_000)
      expect((yield* pace()).ok, label).toBe(true)
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 3)
      yield* world.advance(1_000)
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: false })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 4)
      const fourth = usageReads(provider, "a").at(-1)!.at
      expect(fourth - third, label).toBe(2 * MINUTE)
      expect(unreadWarnings(world).length, label).toBe(warningsBefore + 4)
      // A successful read at the wait's end clears the back-off: the next 429 waits 60 s again, not 120 s.
      reply = () => ({ kind: "ok" })
      yield* world.advance(2 * MINUTE)
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: true, eligible: ["a"] })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 5)
      expect(unreadWarnings(world).length, label).toBe(warningsBefore + 4)
      yield* world.advance(31 * MINUTE)
      reply = () => ({ kind: "rate-limited", retryAfter: Option.some("0") })
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: false })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 6)
      yield* world.advance(MINUTE)
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: false })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 7)
      expect(unreadWarnings(world).length, label).toBe(warningsBefore + 6)
      // Settle the reset run so the next variant starts from a successful reading.
      reply = () => ({ kind: "ok" })
      yield* world.advance(2 * MINUTE)
      expect(yield* pace(), label).toMatchObject({ ok: true, measured: true, eligible: ["a"] })
      expect(usageReads(provider, "a").length, label).toBe(readBefore + 8)
    }
  }),
)

seeded("a longer retry-after is honoured as before and each account keeps its own back-off, with one warning line per step", ({ seed, expect }) =>
  Effect.gen(function* () {
    let reply: (account: string) => Reply = () => ({ kind: "ok" })
    const { world, provider, pace } = yield* setup(seed, ["a", "b"], (account) => reply(account))
    expect(yield* pace()).toMatchObject({ ok: true, measured: true, eligible: ["a", "b"] })
    expect(usageReads(provider, "a")).toHaveLength(1)
    expect(usageReads(provider, "b")).toHaveLength(1)
    const warningsBefore = unreadWarnings(world).length
    yield* world.advance(31 * MINUTE)
    reply = (account) => {
      if (account === "a") return { kind: "rate-limited", retryAfter: Option.some("300") }
      return { kind: "rate-limited", retryAfter: Option.some("0") }
    }
    expect(yield* pace()).toMatchObject({ ok: true, measured: false })
    expect([usageReads(provider, "a").length, usageReads(provider, "b").length]).toEqual([2, 2])
    const start = usageReads(provider, "b").at(-1)!.at
    expect(unreadWarnings(world).length).toBe(warningsBefore + 2)
    // b's second read comes at its 60 s floor; a's 300 s wait is not shortened.
    yield* world.advance(59_000)
    expect((yield* pace()).ok).toBe(true)
    expect([usageReads(provider, "a").length, usageReads(provider, "b").length]).toEqual([2, 2])
    yield* world.advance(1_000)
    expect(yield* pace()).toMatchObject({ ok: true, measured: false })
    expect([usageReads(provider, "a").length, usageReads(provider, "b").length]).toEqual([2, 3])
    expect(unreadWarnings(world).length).toBe(warningsBefore + 3)
    // b's consecutive answer backs off to 120 s; a still waits for its 300 s.
    yield* world.advance(119_000)
    expect((yield* pace()).ok).toBe(true)
    expect([usageReads(provider, "a").length, usageReads(provider, "b").length]).toEqual([2, 3])
    yield* world.advance(1_000)
    expect(yield* pace()).toMatchObject({ ok: true, measured: false })
    expect([usageReads(provider, "a").length, usageReads(provider, "b").length]).toEqual([2, 4])
    expect(unreadWarnings(world).length).toBe(warningsBefore + 4)
    // At 299 s neither reads; at 300 s both do, then succeed and clear.
    yield* world.advance(119_000)
    expect((yield* pace()).ok).toBe(true)
    expect([usageReads(provider, "a").length, usageReads(provider, "b").length]).toEqual([2, 4])
    yield* world.advance(1_000)
    expect(world.now() - start).toBe(300_000)
    reply = () => ({ kind: "ok" })
    expect(yield* pace()).toMatchObject({ ok: true, measured: true, eligible: ["a", "b"] })
    expect([usageReads(provider, "a").length, usageReads(provider, "b").length]).toEqual([3, 5])
    expect(unreadWarnings(world).length).toBe(warningsBefore + 4)
  }),
)
