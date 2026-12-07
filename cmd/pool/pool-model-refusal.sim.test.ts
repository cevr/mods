// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A refusal of one model holds that model, never the account (workbox, 2026-11-28: a `-fast` start refused on every
// login held every login for every model, and every session on the host ended on "all pool accounts are held").
// Three Anthropic logins, the auth plugin and the pool, against the world's Anthropic, which refuses every request of
// the fast model with a 429 while the account's own windows say it is allowed. A session on the fast model goes out on
// each login, is refused on each, and its start is held with the model's own words; a session on another model is
// served at once, however often the fast start goes again. A refusal the provider reports on the account's own window
// (its plan's five hours, rejected) still holds the account for every model.
// Split with pool-model-refusal-window.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-model-refusal.fixture.ts).
import { Effect } from "effect"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { FAST, OTHER, RETRY_AFTER_S, SERVED, world, turn, paceOf, fastTurns } from "./pool-model-refusal.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-model-refusal.sim.test.ts")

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
    // Each hold is logged once, by the login's hashed account id, the model and the provider's status; never a label or token.
    const holds = made.logs().map(line).filter((entry) => entry.includes("pool: held"))
    expect(holds.length).toBeGreaterThan(0)
    expect(holds.every((entry) => entry.includes(FAST.id) && entry.includes("429"))).toBe(true)
    expect(holds.join("\n")).toMatch(/acct:[0-9a-f]{12}/)
    expect(holds.join("\n")).not.toMatch(/Anthropic [123]/)
    expect(holds.join("\n")).not.toContain("cred_")
  }),
)
