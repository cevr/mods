// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A refusal of one model holds that model, never the account (workbox, 2026-11-28: a `-fast` start refused on every
// login held every login for every model, and every session on the host ended on "all pool accounts are held").
// Three Anthropic logins, the auth plugin and the pool, against the world's Anthropic, which refuses every request of
// the fast model with a 429 while the account's own windows say it is allowed. A session on the fast model goes out on
// each login, is refused on each, and its start is held with the model's own words; a session on another model is
// served at once, however often the fast start goes again. A refusal the provider reports on the account's own window
// (its plan's five hours, rejected) still holds the account for every model.
// Split with pool-model-refusal.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-model-refusal.fixture.ts).
import { Effect } from "effect"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { FAST, OTHER, SERVED, world, turn, paceOf, fastTurns } from "./pool-model-refusal.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-model-refusal-window.sim.test.ts")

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
