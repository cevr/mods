// Laws for pool_available under real-host load, cold start, and slow/dead provider sources:
// (1) worthCosts learns each distinct week window once across all completed jobs, not once per job;
// (2) Worth.standings matches per-account standing while reading spends once and history once per account/window;
// (3) when one provider's source is slow or dead, Pool.available still answers the healthy providers within budget
//     and marks the slow/dead one as unread (never losing the whole answer, never leaking labels/emails);
// (4) first inventory / first reading advances pool.changes so a cold-start "not listed yet" answer is not stuck in cache;
// (5) agy quote reads spends without writing to SpendStore and bounds a slow source.quote so it never drops other providers.
import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer, Match, Option, Ref, Schema } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { PoolId } from "../../mods/pool/account-pool.ts"
import * as Available from "../../mods/pool/available.ts"
import { GateDecision } from "../../mods/pool/antigravity/gate.ts"
import * as AgyLogins from "../../mods/pool/antigravity/logins.ts"
import { Answer } from "../../mods/pool/antigravity/state.ts"
import * as AgySource from "../../mods/pool/antigravity/source.ts"
import * as AgyWiring from "../../mods/pool/antigravity/wiring.ts"
import { Quote } from "../../mods/acp-agent/admission.ts"
import * as FleetTest from "../../mods/pool/memory/fleet.ts"
import * as LedgerTest from "../../mods/pool/memory/ledger.ts"
import * as LoginsTest from "../../mods/pool/memory/logins.ts"
import * as OwnerTest from "../../mods/pool/memory/owner.ts"
import * as PeersTest from "../../mods/pool/memory/peers.ts"
import * as QuotaTest from "../../mods/pool/memory/quota.ts"
import * as ResetsTest from "../../mods/pool/memory/resets.ts"
import * as Model from "../../mods/pool/model.ts"
import * as LimitsLive from "../../mods/pool/opencode/limits.ts"
import * as UsageStoreLive from "../../mods/pool/opencode/usage-store.ts"
import { PROVIDERS } from "../../mods/pool/provider/catalog.ts"
import { AccountId, ProviderId, type Spend, type UsageRecord, WindowKey } from "../../mods/pool/provider/domain.ts"
import { SpendStore, UsageStore, Worth } from "../../mods/pool/provider/service.ts"
import * as WorthLive from "../../mods/pool/provider/worth-layer.ts"
import type { Learned } from "../../mods/pool/provider/worth.ts"
import type { QuotaReading } from "../../mods/pool/quota.ts"
import { Limits } from "../../mods/pool/service.ts"
import { loginsView } from "./antigravity/host.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = Date.parse("2026-12-06T20:00:00Z")

const ANTHROPIC = PoolId.make("anthropic")
const OPENAI = PoolId.make("openai")
const GO = PoolId.make("opencode-go")

const reading = (at: number, fiveHour = 0.2, sevenDay = 0.2): QuotaReading => ({
  at,
  windows: [
    { name: "5h", utilization: fiveHour, resetAt: at + 3 * HOUR },
    { name: "7d", utilization: sevenDay, resetAt: at + 4 * DAY },
  ],
})

const spendOf = (id: string, provider: string, account: string, family: string, at: number): Spend => ({
  id,
  provider: ProviderId.make(provider),
  account: AccountId.make(account),
  family,
  at,
  tokens: { input: 5_000, cacheWrite: 10_000, cacheRead: 50_000, output: 2_000 },
})

const familyFor = (index: number) =>
  Match.value(index % 2 === 0).pipe(
    Match.when(true, () => "claude-opus-5-5"),
    Match.orElse(() => "claude-sonnet-5-5"),
  )

describe("pool_available live-host laws", () => {
  it.effect("worthCosts learns each distinct week window once across 60 completed jobs, not once per job", () =>
    Effect.gen(function* () {
      const spends = Array.from({ length: 60 }, (_, i) =>
        spendOf(`m-${i}`, "anthropic", `store:acct-${i % 7}`, familyFor(i), NOW - (60 - i) * MINUTE),
      )
      const groups = spends.map((spend, i) => ({ sessionID: `ses-${i}`, messageIDs: [spend.id] }))
      const learnedCalls = yield* Ref.make(0)
      const kept = SpendStore.of({
        record: () => Effect.void,
        since: () => Effect.succeed(spends),
        byIds: (_p, ids) => Effect.succeed(spends.filter((spend) => ids.includes(spend.id))),
        accounts: () => Effect.succeed([...new Set(spends.map((spend) => spend.account))].toSorted()),
        revision: () => Effect.succeed("0"),
      })
      const kind = (n: number) => ({ rate: n, low: n * 0.9, high: n * 1.1, tokens: 100_000 })
      const learnedRate: Learned = {
        rates: [
          { family: "claude-opus-5-5", regime: "kinds", free: [], rows: 4, rates: { input: kind(1), cacheWrite: kind(1.25), cacheRead: kind(0.05), output: kind(5) } },
          { family: "claude-sonnet-5-5", regime: "kinds", free: [], rows: 4, rates: { input: kind(0.5), cacheWrite: kind(0.6), cacheRead: kind(0.05), output: kind(2.5) } },
        ],
        unseen: [],
      }
      const rated = Worth.of({
        learned: () => Ref.update(learnedCalls, (n) => n + 1).pipe(Effect.as(learnedRate)),
        standing: () => Effect.die("unused"),
        standings: () => Effect.die("unused"),
        width: () => Effect.die("unused"),
      })
      const costs = yield* LimitsLive.worthCosts(kept, rated, ANTHROPIC, groups, NOW)
      expect(Object.keys(costs)).toHaveLength(60)
      expect(yield* Ref.get(learnedCalls)).toBe(1)
    }),
  )

  it.effect("Worth.standings matches per-account standing while reading spends once and history once per account/window", () =>
    Effect.scoped(Effect.gen(function* () {
      const provider = ProviderId.make("anthropic")
      const accounts = Array.from({ length: 7 }, (_, i) => AccountId.make(`store:claude-${i}`))
      const windows = [WindowKey.make("5h"), WindowKey.make("7d")]
      const spends = accounts.flatMap((account, a) =>
        Array.from({ length: 6 }, (_, i) => spendOf(`sp-${a}-${i}`, "anthropic", account, "claude-opus-4-6", NOW - (6 - i) * 30 * MINUTE)),
      )
      const records: ReadonlyArray<UsageRecord> = accounts.flatMap((account) =>
        windows.flatMap((window) =>
          Array.from({ length: 4 }, (_, i) => ({
            provider,
            account,
            window,
            at: NOW - (4 - i) * 30 * MINUTE,
            reading: { used: 0.1 + i * 0.05, resetsAt: NOW + 4 * DAY },
          })),
        ),
      )
      const spendReads = yield* Ref.make(0)
      const historyReads = yield* Ref.make(0)
      const latestReads = yield* Ref.make(0)
      const storage = LedgerTest.storage(new Map<string, Schema.Json>())
      const baseUsage = Context.get(yield* Layer.build(UsageStoreLive.layer(storage)), UsageStore)
      yield* baseUsage.record(records)
      const countedUsage = Layer.succeed(
        UsageStore,
        UsageStore.of({
          record: baseUsage.record,
          latest: (p, a) => Ref.update(latestReads, (n) => n + 1).pipe(Effect.andThen(baseUsage.latest(p, a))),
          history: (k, since) => Ref.update(historyReads, (n) => n + 1).pipe(Effect.andThen(baseUsage.history(k, since))),
          revision: baseUsage.revision,
        }),
      )
      const countedSpends = Layer.succeed(
        SpendStore,
        SpendStore.of({
          record: () => Effect.void,
          since: (_p, since) => Ref.update(spendReads, (n) => n + 1).pipe(Effect.as(spends.filter((s) => s.at >= since))),
          byIds: (_p, ids, since) => Ref.update(spendReads, (n) => n + 1).pipe(Effect.as(spends.filter((s) => s.at >= since && ids.includes(s.id)))),
          accounts: (_p, since) => Ref.update(spendReads, (n) => n + 1).pipe(Effect.as([...new Set(spends.filter((s) => s.at >= since).map((s) => s.account))].toSorted())),
          revision: () => Effect.succeed("0"),
        }),
      )
      const worth = Context.get(yield* Layer.build(WorthLive.layer(PROVIDERS).pipe(Layer.provide(Layer.merge(countedUsage, countedSpends)))), Worth)

      const expected = Object.fromEntries(
        yield* Effect.forEach(accounts, (account) =>
          Effect.map(
            Effect.forEach(windows, (window) => Effect.map(worth.standing({ provider, account, window }, NOW), (standing) => ({ window, standing }))),
            (rows) => [account, rows] as const,
          ),
        ),
      )
      yield* Ref.set(spendReads, 0)
      yield* Ref.set(historyReads, 0)
      yield* Ref.set(latestReads, 0)

      // A Worth that has read nothing yet: the one above keeps what it read while the stores are unchanged.
      const cold = Context.get(yield* Layer.build(WorthLive.layer(PROVIDERS).pipe(Layer.provide(Layer.merge(countedUsage, countedSpends)))), Worth)
      const batched = yield* cold.standings(provider, accounts, windows, NOW)
      expect(batched).toEqual(expected)
      expect(yield* Ref.get(spendReads)).toBe(1)
      expect(yield* Ref.get(historyReads)).toBe(accounts.length * windows.length)
      expect(yield* Ref.get(latestReads)).toBe(accounts.length)
    })),
  )

  it.effect("when one provider's source is slow or dead, Pool.available still answers the healthy providers within budget and names the slow one as unread", () =>
    Effect.scoped(Effect.gen(function* () {
      yield* TestClock.setTime(NOW)
      const secretLabel = "owner-secret-label-9b2a@example.com"
      const connections = new Map<PoolId, ReadonlyArray<{ readonly id: string; readonly label: string }>>([
        [ANTHROPIC, [{ id: "cred-anth-1", label: secretLabel }]],
        [OPENAI, [{ id: "cred-oai-1", label: "openai-secret@example.com" }]],
        [GO, [{ id: "cred-go-1", label: "go-secret-key" }]],
      ])
      const readings = new Map<PoolId, Map<string, QuotaReading>>([
        [ANTHROPIC, new Map([["cred-anth-1", reading(NOW)]])],
        [OPENAI, new Map([["cred-oai-1", reading(NOW)]])],
        [GO, new Map([["cred-go-1", reading(NOW)]])],
      ])
      const integration: LoginsTest.Integration = {
        connections: new Map(
          [...connections].map(([pool, logins]) => [pool, logins.map((login) => ({ type: "credential" as const, method: "oauth" as const, ...login }))]),
        ),
        marks: [],
      }
      const stored = new Map<string, Schema.Json>()
      const fleetState = new Map<string, Schema.Json>()
      const hung = yield* Deferred.make<Record<string, number>>()
      const faultOn = yield* Ref.make(false)
      const slowLimits = Layer.succeed(
        Limits,
        Limits.of({
          use: () => Effect.void,
          observe: () => Effect.void,
          tally: Effect.succeed({ at: NOW, since: NOW, peers: {}, recent: [], cumulative: [] }),
          report: Effect.succeed({ since: NOW, rows: [] }),
          takePeer: () => Effect.void,
          flush: Effect.void,
          workCosts: (pool) =>
            Effect.flatMap(Ref.get(faultOn), (armed) =>
              Match.value(armed).pipe(
                Match.when(false, () => Effect.succeed({})),
                Match.orElse(() =>
                  Match.value(pool).pipe(
                    Match.when(ANTHROPIC, () => Deferred.await(hung)),
                    Match.when(OPENAI, () => Effect.die("openai limits dead")),
                    Match.orElse(() => Effect.succeed({})),
                  ),
                ),
              ),
            ),
        }),
      )
      const layer = Model.layer({
        providers: { anthropic: ANTHROPIC },
        paced: { openai: OPENAI, "opencode-go": GO },
        cacheLifeMs: HOUR,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            LoginsTest.layer(integration),
            QuotaTest.layer(readings),
            LedgerTest.layer(stored),
            FleetTest.layer(fleetState),
            PeersTest.layer(new Map()),
            ResetsTest.layer(new Map()),
            OwnerTest.layer(OwnerTest.empty()),
            slowLimits,
          ),
        ),
      )
      const pool = Context.get(yield* Layer.build(layer), Model.Pool)
      yield* pool.pace("anthropic", "claude-opus-4-6", "ses-warm", true)
      yield* pool.pace("openai", "gpt-5.4", "ses-warm", true)
      yield* pool.pace("opencode-go", "deepseek-v4.1-flash", "ses-warm", true)
      // Record completed starts on anthropic (slow/hung) and openai (dead) so forecast calls workCosts on both.
      yield* pool.started("anthropic", "claude-opus-4-6", "launch-1", "ses-done-1")
      fleetState.set("fleet/completed/ses-done-1", { at: NOW, messageIDs: ["msg-1"] })
      yield* pool.started("openai", "gpt-5.4", "launch-2", "ses-done-2")
      fleetState.set("fleet/completed/ses-done-2", { at: NOW, messageIDs: ["msg-2"] })
      yield* Ref.set(faultOn, true)

      const fiber = yield* Effect.forkChild(
        pool.available(
          [
            { providerID: "anthropic", model: "claude-opus-4-6" },
            { providerID: "openai", model: "gpt-5.4" },
            { providerID: "opencode-go", model: "deepseek-v4.1-flash" },
          ],
          new Set(),
          "ses-ask",
        ),
      )
      yield* TestClock.adjust("900 millis")
      const answer = yield* Fiber.join(fiber)
      const built = { builtAt: NOW + 900, sabbath: Option.none(), pools: answer, unpaced: [], more: [], moreEnds: [] }
      const text = Available.availableText(built, NOW + 900)

      expect(Available.hasUnread(built)).toBe(true)
      expect(text).not.toContain(Available.NOT_ANSWERING)
      expect(text).toContain("anthropic: unread (")
      expect(text).toContain("openai: unread (")
      expect(text).toContain("opencode-go/deepseek-v4.1-flash: runs")
      expect(text).not.toContain(secretLabel)
      expect(text).not.toContain("@example.com")
      expect(text).not.toContain("go-secret-key")
    })),
  )

  it.effect("cold start: first inventory and first reading advance pool.changes so a cached unknown answer is rebuilt immediately", () =>
    Effect.scoped(Effect.gen(function* () {
      yield* TestClock.setTime(NOW)
      const integration: LoginsTest.Integration = {
        connections: new Map([[OPENAI, [{ type: "credential" as const, method: "oauth" as const, id: "cred-oai-1", label: "main" }]]]),
        marks: [],
      }
      const readings = new Map<PoolId, Map<string, QuotaReading>>([[OPENAI, new Map([["cred-oai-1", reading(NOW)]])]])
      const layer = Model.layer({
        providers: {},
        paced: { openai: OPENAI },
        cacheLifeMs: HOUR,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            LoginsTest.layer(integration),
            QuotaTest.layer(readings),
            LedgerTest.layer(new Map()),
            FleetTest.layer(),
            PeersTest.layer(new Map()),
            ResetsTest.layer(new Map()),
            OwnerTest.layer(OwnerTest.empty()),
          ),
        ),
      )
      const pool = Context.get(yield* Layer.build(layer), Model.Pool)
      const before = yield* pool.changes
      const cold = yield* pool.available([{ providerID: "openai", model: "gpt-5.4" }], new Set(), "ses-1")
      expect(Available.availableText({ builtAt: NOW, sabbath: Option.none(), pools: cold, unpaced: [], more: [], moreEnds: [] }, NOW)).toContain("its logins are not listed yet")

      yield* pool.pace("openai", "gpt-5.4", "ses-warm", true)
      const after = yield* pool.changes
      expect(after).toBeGreaterThan(before)
      const warm = yield* pool.available([{ providerID: "openai", model: "gpt-5.4" }], new Set(), "ses-1")
      expect(Available.availableText({ builtAt: NOW, sabbath: Option.none(), pools: warm, unpaced: [], more: [], moreEnds: [] }, NOW)).toContain("openai/gpt-5.4: runs")
    })),
  )

  it.effect("agy quote never writes to SpendStore and bounds a slow source.quote so the tool still answers within budget", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW)
      const writes = yield* Ref.make(0)
      const store = SpendStore.of({
        record: () => Ref.update(writes, (n) => n + 1),
        since: () => Effect.succeed([]),
        byIds: () => Effect.succeed([]),
        accounts: () => Effect.succeed([]),
        revision: () => Effect.succeed("0"),
      })
      const kept: AgyLogins.Readings = {
        labels: Effect.succeed(["main"]),
        seen: Effect.succeed([]),
        kick: Effect.succeedNone,
        refresh: Effect.void,
      }
      const view = loginsView(kept, { turns: Option.some({ turns: Effect.succeed([]) }), store: Option.some(store) })
      yield* AgyLogins.widthsOf(Option.some(view), NOW, "held")
      expect(yield* Ref.get(writes)).toBe(0)

      type QuoteAnswer = Effect.Success<NonNullable<AgySource.Source["quote"]>>
      const hungQuote = yield* Deferred.make<QuoteAnswer>()
      const admitted = GateDecision.cases.Admitted.make({ group: "gemini", measured: true, answer: Answer.cases.Open.make({}), geminiFleetCount: 1, geminiAgentCount: 1 })
      const slowSource: AgySource.Source = {
        lines: Effect.succeed([]),
        open: () => Effect.succeed([]),
        record: () => Effect.succeedNone,
        clear: () => Effect.void,
        read: () => Effect.succeed({ note: "", lines: [] }),
        report: Effect.succeed({ host: "local", at: NOW, readableSignIn: false, limits: [] }),
        gate: () => Effect.succeed(admitted),
        heartbeat: () => Effect.void,
        release: () => Effect.void,
        quote: Deferred.await(hungQuote),
      }
      const wired = AgyWiring.wire(
        AgyWiring.Availability.Present({ source: slowSource }),
        Effect.succeed([]),
        Effect.succeed(Option.some({ quote: Quote.cases.Runs.make({}), labels: ["secret-agy-label"] })),
      )
      const fiber = yield* Effect.forkChild(wired.available)
      yield* TestClock.adjust("600 millis")
      const agyLines = yield* Fiber.join(fiber)
      expect(agyLines.lines).toEqual(["agy (gemini): runs"])
    }),
  )
})
