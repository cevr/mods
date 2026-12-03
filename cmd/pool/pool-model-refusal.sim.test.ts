// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A refusal of one model holds that model, never the account (workbox, 2026-11-28: a `-fast` start refused on every
// login held every login for every model, and every session on the host ended on "all pool accounts are held").
// Three Anthropic logins, the auth plugin and the pool, against the world's Anthropic, which refuses every request of
// the fast model with a 429 while the account's own windows say it is allowed. A session on the fast model goes out on
// each login, is refused on each, and its start is held with the model's own words; a session on another model is
// served at once, however often the fast start goes again. A refusal the provider reports on the account's own window
// (its plan's five hours, rejected) still holds the account for every model.
import { Effect, Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-model-refusal.sim.test.ts")

const HOUR = 3_600_000
const WORK = "/scratch/work"
const RUN_LIMIT_MS = 120_000
const POOL = "dotfiles-opencode.pool"
const FAST = { providerID: "anthropic", id: "claude-opus-5-5-fast" }
const OTHER = { providerID: "anthropic", id: "claude-opus-5-5" }
const RETRY_AFTER_S = 300
const SERVED = "Served on another model."
const decodePace = Schema.decodeUnknownSync(Pace)

const isTurn = (body: Provider.RequestInfo["body"]) => Array.isArray(body["tools"]) && body["tools"].length > 0

/** The fast model's turns are refused on every login: `scope` says whether the account's own window is spent. */
const fastRefused = (scope: "model" | "account") => ({ body }: Provider.RequestInfo): Provider.Answer => {
  if (!isTurn(body)) return { kind: "ok", text: "Greeting" }
  if (body["model"] !== FAST.id) return { kind: "ok", text: SERVED }
  if (scope === "account") return { kind: "usage-429", claim: "five_hour", resetAt: World.START + 3 * HOUR }
  return { kind: "transient-429", retryAfterSeconds: RETRY_AFTER_S }
}

const world = (seed: number, scope: "model" | "account") =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second", "third"])
    const made = World.make({
      seed,
      script: () => World.say(""),
      anthropic: { accounts, script: fastRefused(scope) },
      integrations: {
        anthropic: Object.entries(accounts).map(([name, account], index) => ({
          id: `cred_${name}`, label: `Anthropic ${index + 1}`, ...account, expires: World.START + 8 * HOUR,
        })),
      },
    })
    yield* made.load(Plugins.anthropicAuth(made.provider()), { directory: WORK })
    yield* made.load(Plugins.pool(), { directory: WORK, options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json" } })
    return made
  })

/** One turn of a new session on `model`, to its rest: its transcript. */
const turn = (made: World.World, model: typeof FAST) =>
  Effect.gen(function* () {
    const session = yield* made.session(WORK, { model })
    yield* made.prompt(session, "say hello")
    yield* made.until(() => made.sessions.get(session)?.running === false, RUN_LIMIT_MS)
    return made.messages(session).map(line).join("\n")
  })

const paceOf = (made: World.World, model: typeof FAST) =>
  Effect.map(made.rpc(POOL, "pace", { providerID: model.providerID, model: model.id, dispatch: true }), decodePace)

const fastTurns = (made: World.World) =>
  made.provider().received().filter((request) => request.path === "/v1/messages" && request.tools > 0 && request.model === FAST.id)

seeded("a refusal of one model on every login holds that model only: another model is served at once, however often the start goes again", ({ seed, expect }) =>
  Effect.gen(function* () {
    const made = yield* world(seed, "model")
    yield* turn(made, FAST)
    // The fast start went out on each login and each refused it.
    expect(new Set(fastTurns(made).map((request) => request.account))).toEqual(new Set(["first", "second", "third"]))
    for (let attempt = 0; attempt < 4; attempt++) {
      // Another model on the same pool is served at once.
      const other = yield* turn(made, OTHER)
      expect(other).not.toContain("all pool accounts are held")
      expect(other).toContain(SERVED)
      expect(yield* paceOf(made, OTHER)).toMatchObject({ ok: true })
      // The start of the fast model is held in the model's own words, and when it opens: the provider's retry-after.
      const held = yield* paceOf(made, FAST)
      expect(held.ok).toBe(false)
      if (held.ok) return
      expect(held.reasonCode).toBe("model-limit")
      expect(held.reason).toContain(FAST.id)
      expect(held.reason).not.toContain("all pool accounts are held")
      expect(held.retryAt).toBeLessThanOrEqual(made.now() + RETRY_AFTER_S * 1000)
      // The start goes again when the pool says it may: refused again, it holds the fast model again, never the other.
      yield* made.advance(Math.max(0, held.retryAt - made.now()))
      yield* turn(made, FAST)
    }
    expect(yield* paceOf(made, OTHER)).toMatchObject({ ok: true })
    // Each hold is logged once, by the login's label, the model and the provider's status; never a token.
    const holds = made.logs().map(line).filter((entry) => entry.includes("pool: held"))
    expect(holds.length).toBeGreaterThan(0)
    expect(holds.every((entry) => entry.includes(FAST.id) && entry.includes("429"))).toBe(true)
    expect(holds.join("\n")).toMatch(/Anthropic [123]/)
    expect(holds.join("\n")).not.toContain("cred_")
  }),
)

seeded("a refusal the provider reports on the account's own window still holds the account for every model", ({ seed, expect }) =>
  Effect.gen(function* () {
    const made = yield* world(seed, "account")
    yield* turn(made, FAST)
    expect(new Set(fastTurns(made).map((request) => request.account))).toEqual(new Set(["first", "second", "third"]))
    const other = yield* paceOf(made, OTHER)
    expect(other).toMatchObject({ ok: false })
    const transcript = yield* turn(made, OTHER)
    expect(transcript).not.toContain(SERVED)
    const holds = made.logs().map(line).filter((entry) => entry.includes("pool: held"))
    expect(holds.some((entry) => entry.includes("every model"))).toBe(true)
  }),
)
