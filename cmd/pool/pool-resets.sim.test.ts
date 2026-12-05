// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Rate-limit resets on the simulated host, each test at 20 seeds (the claims;
// pool-resets-refill.sim.test.ts holds the refills, split so each file keeps its CPU budget):
// tests/pool-resets.test.ts's names and claims that rest on the pool and the
// Anthropic auth plugin alone, moved off real OpenCode. The Claude logins
// OpenCode holds, the auth plugin and the pool sweeping every 6 s, against the
// world's Anthropic (sim/provider.ts: its usage endpoint lists each account's
// grants, its claim endpoint takes them). The pool's RPC is called as the pane
// calls it, on the world's clock.
import { Effect, Option, Schema } from "effect"
import { type FakeQuota } from "../../tests/fake-anthropic.ts"
import { spentAccount } from "../../tests/fake-chatgpt.ts"
import * as ChatGPT from "../../sim/chatgpt.ts"
import { line } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"
import { SECOND, HOUR, DAY, SESSION, CLAIM_LIMIT_MS, CHATGPT, serve, Paced, resetsOf } from "./pool-resets.fixture.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/pool/pool-resets.sim.test.ts")

seeded(
  "with agents running, a Codex credit and a Claude grant are each claimed on their own, once, and the owner told after; with no agent running and no start held, nothing is claimed and nothing asked",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const now = World.START
      // ── The world's ChatGPT backend: one account, its shared week spent, one credit that ends before its week resets ──
      const backend = ChatGPT.make()
      // a and b: both 5-hour windows spent for two hours, a's week resetting in three days, b's in two.
      const quotas = new Map<string, FakeQuota>([
        ["a", { fiveHour: { utilization: 1, resetAt: now + 2 * HOUR }, sevenDay: { utilization: 0.4, resetAt: now + 3 * DAY } }],
        ["b", { fiveHour: { utilization: 1, resetAt: now + 2 * HOUR }, sevenDay: { utilization: 0.4, resetAt: now + 2 * DAY } }],
      ])
      const quotaOf = (account: string): FakeQuota => Option.getOrThrow(Option.fromNullishOr(quotas.get(account)))
      // The world's clock, once the world is made.
      const clock = { now: () => now }
      const usedGrants = new Set<string>()
      const { world, accounts, pool, open, until, work } = yield* serve(seed, ["a", "b"], {
        chatgpt: backend,
        quota: quotaOf,
        // Two resets in hand on each account: not the last one, kept in reserve.
        grants: (account) => [{ id: `grant-${account}`, resetsLeft: 2 - Number(usedGrants.has(`grant-${account}`)), endsAt: now + 120 * DAY, clears: ["five_hour", "seven_day_overage_included"] }],
        claim: (account, grant) => {
          usedGrants.add(grant)
          quotas.set(account, { ...quotaOf(account), fiveHour: { utilization: 0, resetAt: clock.now() + 5 * HOUR } })
          return "reset"
        },
      })
      clock.now = world.now
      // The 5-hour window spent, the week at 40%: a Codex reset restarts the week, so it waits for the week (README rule 3).
      backend.accounts.set("acct-1", spentAccount(accounts[CHATGPT].access, "credit-1", now, 40, 2 * DAY))
      const claims = () => world.provider().claims()

      // ── No work: nothing running and no start held, the pool sweeping on ──
      yield* until(() => false, "half a minute of sweeps", 30 * SECOND, false).pipe(Effect.ignore)
      expect(claims()).toEqual([])
      expect(backend.consumes()).toEqual([])
      expect(yield* open).toEqual([])

      // ── Codex: three starts running, a start held, only the 5-hour window spent: not claimed over half a minute of sweeps ──
      for (let start = 0; start < 3; start++) yield* pool("started", { providerID: "openai" })
      const codexPace = yield* Schema.decodeUnknownEffect(Paced)(yield* pool("pace", { providerID: "openai", sessionID: SESSION }))
      expect(codexPace.ok).toBe(false)
      yield* world.advance(30 * SECOND)
      expect(backend.consumes()).toEqual([])
      expect(yield* open).toEqual([])
      // ── The week spent under the same work: claimed on its own, once ──
      backend.accounts.set("acct-1", spentAccount(accounts[CHATGPT].access, "credit-1", now, 100, 2 * DAY))
      yield* pool("pace", { providerID: "openai", sessionID: SESSION })
      yield* world.until(() => backend.consumes().length > 0, CLAIM_LIMIT_MS, 250)
      yield* pool("pace", { providerID: "openai", sessionID: SESSION })
      yield* world.advance(SECOND)
      expect(backend.consumes().map(({ account, creditID, code }) => ({ account, creditID, code }))).toEqual([
        { account: "acct-1", creditID: "credit-1", code: "reset" },
      ])

      // ── Claude: three agents put to work while the 5-hour windows had room, then the windows spent under them; busy, with no start recorded:
      // one exhausted account is refilled on its own, nothing asked ──
      const spent = new Map(quotas)
      for (const [account, quota] of spent) quotas.set(account, { ...quota, fiveHour: { ...quota.fiveHour, utilization: 0.5 } })
      yield* world.advance(7 * SECOND)
      yield* work(3)
      for (const [account, quota] of spent) quotas.set(account, quota)
      yield* world.until(() => claims().length > 0, CLAIM_LIMIT_MS, 250)
      // The refilled account takes the running work, and the start held before the claim was the claim's to answer:
      // no work waits for the other, so it is not claimed (README rule 2).
      yield* until(() => false, "the pane pacing on", 20 * SECOND).pipe(Effect.ignore)
      expect(claims().map(({ grant, result }) => ({ grant, result }))).toMatchObject([{ result: "reset" }])
      expect(claims()).toHaveLength(1)
      expect(String(claims()[0]?.requestID)).toMatch(/^pool-[0-9a-f]{24}$/)
      // The work spends the refill to the 5-hour hold line: a start held there, which the refilled account cannot take,
      // refills the other spent account once the first refill is observed (its 5-hour window read back), once.
      const first = String(claims()[0]?.account)
      const other = ["a", "b"].filter((account) => account !== first).join("")
      quotas.set(first, { ...quotaOf(first), fiveHour: { utilization: 0.95, resetAt: clock.now() + 4 * HOUR } })
      yield* until(() => claims().length > 1, "the other spent account's refill", CLAIM_LIMIT_MS)
      yield* until(() => false, "the pane pacing on", 20 * SECOND).pipe(Effect.ignore)
      expect(claims().map(({ account, result }) => ({ account, result }))).toEqual([
        { account: first, result: "reset" },
        { account: other, result: "reset" },
      ])
      // The tray holds one notice per claim and nothing else; each says why.
      const rows = yield* open
      expect(rows.map((each) => each.header)).toEqual(["Pool reset claimed", "Pool reset claimed", "Pool reset claimed"])
      expect(rows.map((each) => each.question).join("\n")).toContain("Claimed the Codex reset on ChatGPT")
      expect(rows.map((each) => each.question).join("\n")).toMatch(/Claimed the full reset on Claude [ab]: 5h 100% used of 100% → 0% used \(the account reached its limit: 5h 100% used, 3 agents running, \d+ starts? held; refill the measured limit\)/)
      const settled = yield* resetsOf(yield* pool("resets"))
      expect(settled.claims.map(({ provider, outcome }) => [provider, outcome]).toSorted()).toEqual([
        ["claude", "reset"],
        ["claude", "reset"],
        ["codex", "reset"],
      ])
      expect(settled.claims.filter((claim) => claim.provider === "claude").map((claim) => claim.weekly)).toEqual(["kept", "kept"])
      expect(settled.claims.find((claim) => claim.provider === "codex")?.weekly).toBe("moved")
      // No token ever shows in what the pool answers or logs.
      const shown = line(settled) + line(world.logs())
      for (const token of [accounts.a.access, accounts.b.access, accounts.a.refresh, accounts[CHATGPT].access, accounts[CHATGPT].refresh])
        expect(shown).not.toContain(token)
    }),
)
