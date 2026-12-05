// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Rate-limit resets on the simulated host, each test at 20 seeds (the refills;
// pool-resets.sim.test.ts holds the claims, split so each file keeps its CPU budget):
// tests/pool-resets.test.ts's names and claims that rest on the pool and the
// Anthropic auth plugin alone, moved off real OpenCode. The Claude logins
// OpenCode holds, the auth plugin and the pool sweeping every 6 s, against the
// world's Anthropic (sim/provider.ts: its usage endpoint lists each account's
// grants, its claim endpoint takes them). The pool's RPC is called as the pane
// calls it, on the world's clock.
import { Effect, Option, Schema } from "effect"
import { claimEffect, type FakeGrant, type FakeQuota } from "../../tests/fake-anthropic.ts"
import { line } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"
import { SECOND, HOUR, DAY, SESSION, CLAIM_LIMIT_MS, serve, Paced, row, resetsOf, leftOf } from "./pool-resets.fixture.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/pool/pool-resets-refill.sim.test.ts")

seeded(
  "an exhausted week refills despite a fresher account; a later Fable expiry gives its part of the week back, with one notice per claim",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const now = World.START
      // A day and a half left of both weeks. c: Fable's own week spent, its allowance half the weekly window; 60% of the week used,
      // while d's whole week is spent. c takes the running work; d is refilled only for work c cannot take.
      const quotas = new Map<string, FakeQuota>([
        [
          "c",
          {
            fiveHour: { utilization: 0.2, resetAt: now + 3 * HOUR },
            sevenDay: { utilization: 0.6, resetAt: now + 1.5 * DAY },
            fable: { utilization: 1, resetAt: now + 1.5 * DAY, ofWeekly: 0.5 },
          },
        ],
        ["d", { fiveHour: { utilization: 0.2, resetAt: now + 3 * HOUR }, sevenDay: { utilization: 1, resetAt: now + 1.5 * DAY } }],
      ])
      const quotaOf = (account: string) => Option.getOrThrow(Option.fromNullishOr(quotas.get(account)))
      // c's Fable reset ends in two hours, long before Fable's week resets: it is listed once the test says so.
      let fableListed = false
      const claimed = new Set<string>()
      const grantsOf = (account: string): ReadonlyArray<FakeGrant> => {
        if (account !== "c") return [{ id: "weekly-d", resetsLeft: 2 - Number(claimed.has("weekly-d")), endsAt: now + 60 * DAY, clears: ["seven_day"], type: "weekly" }]
        if (!fableListed) return []
        return [
          {
            id: "fable-c",
            resetsLeft: leftOf(claimed, "fable-c"),
            endsAt: now + 2 * HOUR,
            clears: ["five_hour", "seven_day_overage_included"],
            type: "full",
            givesBackWeekly: true,
          },
        ]
      }
      const { world, pool, questions, open, until, work } = yield* serve(seed, ["c", "d"], {
        quota: quotaOf,
        grants: grantsOf,
        claim: (account, grant) => {
          for (const found of grantsOf(account).filter((item) => item.id === grant)) quotas.set(account, claimEffect(quotaOf(account), found))
          claimed.add(grant)
          return "reset"
        },
      })
      const claims = () => world.provider().claims()

      // ── Demand: three agents busy, starts paced, d's weekly reset listed: c has room for the running work and takes the
      // starts, so d's week is left over half a minute of sweeps (README rule 2: no work waiting) ──
      yield* work(3)
      yield* until(() => false, "half a minute of sweeps", 30 * SECOND, false).pipe(Effect.ignore)
      expect(claims()).toEqual([])
      expect(yield* open).toEqual([])

      // ── A Fable start waits on c's own exhausted week and d's shared week: work c cannot take. d is refilled. ──
      expect(Schema.decodeUnknownSync(Paced)(yield* pool("pace", { providerID: "anthropic", model: "claude-fable-5-2", sessionID: SESSION })).ok).toBe(false)
      const weeklyNotice = yield* row(yield* until((rows) => rows.some((each) => each.header === "Pool reset claimed"), "the notice of d's claim"), "Pool reset claimed")
      expect(claims().map(({ account, grant }) => [account, grant])).toEqual([["d", "weekly-d"]])
      expect(weeklyNotice.question).toContain("the account reached its limit")
      expect(yield* questions("answer", { sessionID: SESSION, answers: [{ id: weeklyNotice.id, answer: "OK" }] })).toMatchObject({ ok: true })
      yield* until((rows) => !rows.some((each) => each.id === weeklyNotice.id), "d's notice withdrawn", CLAIM_LIMIT_MS, false)
      expect(yield* open).toEqual([])

      // ── Use it or lose it: c's Fable reset, listed now, is claimed by itself and the owner told ──
      fableListed = true
      const notice = yield* row(yield* until((rows) => rows.some((each) => each.header === "Pool reset claimed"), "the notice of c's claim"), "Pool reset claimed")
      expect(notice.question).toStartWith("Claimed the Fable reset on Claude c: ")
      expect(notice.question).toContain("(about to expire unused: ")
      // Fable's part of the week, as the usage endpoint reports it (`used_percent_of_weekly`: its use times its allowance share).
      expect(notice.question).toMatch(/weekly 60% used of 100% → ~10% used, next reset [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}:\d{2} [AP]M (?:EST|EDT) \(Fable's part 50% of the week as the usage endpoint reports it\)/)
      expect(claims().map(({ account, grant }) => [account, grant])).toEqual([["d", "weekly-d"], ["c", "fable-c"]])
      const settled = yield* resetsOf(yield* pool("resets"))
      const fable = settled.claims.find((claim) => claim.label === "Claude c")
      expect(fable).toMatchObject({ outcome: "reset", weekly: "kept" })
      // The reading after the claim: Fable's week empty, the weekly window with Fable's part given back.
      expect(fable?.after?.find((window) => window.name === "7d:Fable")?.utilization).toBe(0)
      expect(fable?.after?.find((window) => window.name === "7d")?.utilization).toBeCloseTo(0.1)
      expect(settled.resets.find((reset) => reset.label === "Claude c")).toMatchObject({ why: "expiring", kind: "fable", stage: "settled" })

      // The owner reads the notice: it leaves the tray.
      expect(yield* questions("answer", { sessionID: SESSION, answers: [{ id: notice.id, answer: "OK" }] })).toMatchObject({ ok: true })
      yield* until((rows) => !rows.some((each) => each.id === notice.id), "the notice withdrawn", CLAIM_LIMIT_MS, false)
      // Each claim once.
      yield* world.advance(7 * SECOND)
      expect(claims()).toHaveLength(2)
      expect(yield* open).toEqual([])
    }),
)

seeded(
  "one spent week with two weekly resets about to expire spends one: the reading after it shows the week back, so the second is kept",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const now = World.START
      // The round-1 verifier's case: the week spent, resetting in three days; two weekly grants ending in two hours.
      let quota: FakeQuota = { fiveHour: { utilization: 0.2, resetAt: now + HOUR }, sevenDay: { utilization: 1, resetAt: now + 3 * DAY } }
      const claimed = new Set<string>()
      const grantsOf = (): ReadonlyArray<FakeGrant> =>
        ["g1", "g2"].map((id) => ({ id, resetsLeft: leftOf(claimed, id), endsAt: now + 2 * HOUR, clears: ["seven_day"], type: "weekly" as const }))
      const { world, pool } = yield* serve(seed, ["e"], {
        quota: () => quota,
        grants: grantsOf,
        claim: (_account, grant) => {
          for (const found of grantsOf().filter((item) => item.id === grant)) quota = claimEffect(quota, found)
          claimed.add(grant)
          return "reset"
        },
      })
      const claims = () => world.provider().claims()
      // The pane paces a start each second until the pool claims.
      for (let waited = 0; claims().length === 0 && waited < CLAIM_LIMIT_MS; waited += SECOND) {
        yield* pool("pace", { providerID: "anthropic", sessionID: SESSION })
        yield* world.advance(SECOND)
      }
      // Three sweeps (6 s each) after it, each reading the week back to 0%: no second grant goes.
      for (let second = 0; second < 20; second++) {
        yield* world.advance(SECOND)
        yield* pool("pace", { providerID: "anthropic", sessionID: SESSION })
      }
      expect(claims().map(({ account, grant, result }) => ({ account, grant, result }))).toEqual([{ account: "e", grant: "g1", result: "reset" }])
      const settled = yield* resetsOf(yield* pool("resets"))
      expect(settled.claims).toHaveLength(1)
      expect(settled.claims[0]?.after?.find((window) => window.name === "7d")?.utilization, line(settled)).toBe(0)
    }),
)
