// Row W9: the launch forecast prices a start by Worth, and the moves that made
// are pinned. Each
// provider's history is made through the pool's own model (completed jobs whose
// steps the model keeps both in the limit tally and as spends, and readings fed
// to both learners as the host feeds them), on stores in a scratch directory.
// The model is then booted over that one history with the host's Limits two
// ways: with no kept spends to price by (the tally alone, as before W9 and as a
// host with no spends still quotes), and as the host now runs it, Worth pricing
// each completed job (opencode/limits.ts `worthCosts`). Each fixture's fresh
// decision is made with each quote; the ones that differ are the judged list,
// pinned: a new move is red. With Worth readable the tally's rates are never
// read; with its spends unreadable the quote is the tally's, exactly.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Option, Path, Schema } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { scratch } from "../../../tests/scratch.ts"
import { PoolId } from "../account-pool.ts"
import { fleetPlans } from "../fleet-plans.ts"
import * as Model from "../model.ts"
import * as LimitsLive from "../opencode/limits.ts"
import * as SpendStoreLive from "../opencode/spend-store.ts"
import * as UsageStoreLive from "../opencode/usage-store.ts"
import { type Inflight, type Pace, poolPace } from "../pace.ts"
import { toUsage } from "../provider/adapt.ts"
import { PROVIDERS } from "../provider/catalog.ts"
import { AccountId, countedBy, familyOf, type Provider, recordsOf, type Tokens, WindowKey } from "../provider/domain.ts"
import { type ForecastCase, forecastLaws } from "../provider/laws.ts"
import { SpendStore, UsageStore, Worth } from "../provider/service.ts"
import * as MemorySpends from "../provider/memory/spend-store.ts"
import * as WorthLive from "../provider/worth-layer.ts"
import { ratesOf, startOf } from "../provider/worth.ts"
import type { QuotaReading } from "../quota.ts"
import type { Claim } from "../resets.ts"
import { Limits } from "../service.ts"
import type { AccountStatus, PlanRecords } from "../status.ts"
import { lineOf } from "../weekly-pace.ts"
import * as Fleet from "./fleet.ts"
import * as Ledger from "./ledger.ts"
import * as Logins from "./logins.ts"
import * as Owner from "./owner.ts"
import * as Peers from "./peers.ts"
import * as Quota from "./quota.ts"
import * as Resets from "./resets.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** The histories begin here; the decisions are made at `NOW`, two hours on. */
const START = Date.parse("2026-11-04T13:00:00Z")
const NOW = START + 2 * HOUR
const WEEK_RESET = START + 3.5 * DAY
const FIVE_RESET = START + 4 * HOUR
const ACCOUNT = "a"

/** A provider as the pool runs it: its data, the integration the pool paces, a model of it, its week and five-hour windows. */
interface Side {
  readonly provider: Provider
  readonly pool: PoolId
  readonly model: string
  readonly week: string
  readonly five: string
}

const dataOf = (id: string) => Option.getOrThrow(Arr.findFirst(PROVIDERS, (provider) => provider.id === id))
const sideOf = (id: string, model: string, week = "7d", five = "5h"): Side => {
  const provider = dataOf(id)
  return { provider, pool: PoolId.make(provider.integrations[0]), model, week, five }
}
const SIDES: ReadonlyArray<Side> = [
  sideOf("anthropic", "claude-opus-5-5"),
  sideOf("chatgpt", "gpt-6.1-sol"),
  sideOf("go", "kimi-k3"),
  sideOf("antigravity", "gemini-4-neon", "7d:gemini", "5h:gemini"),
]

/** One agent's step: what a coding agent sends most, cache reads, with some fresh input and output; cache writes only where the provider reports them. */
const stepOf = (side: Side): Tokens => ({
  input: 6_000,
  cacheWrite: Option.getOrElse(Option.map(Option.filter(Option.fromUndefinedOr(side.provider.models?.kinds), (kinds) => !kinds.includes("cacheWrite")), () => 0), () => 24_000),
  cacheRead: 420_000,
  output: 9_000,
})
const STEPS = 5
/** Jobs completed between consecutive readings, and the readings (each after its jobs). */
const JOBS_PER_READ = 2
const READS = 3

/** How the provider counts a token against its week: its price row's ratios scaled (`asPriced`), or the same with cache reads at a quarter of it. */
interface Truth {
  readonly name: string
  readonly cacheRead: number
  /** Whether the host has recorded tokens since before the week began (the limit tally fits only such periods), or only since the history's start. */
  readonly wholeWeek: boolean
}
const TRUTHS: ReadonlyArray<Truth> = [
  { name: "as priced", cacheRead: 1, wholeWeek: true },
  { name: "cache reads a quarter of priced", cacheRead: 0.25, wholeWeek: true },
  { name: "as priced, recorded since mid-week", cacheRead: 1, wholeWeek: false },
]
/** Points of the week one job is worth at the price row, by construction. */
const JOB_POINTS = 1.4

const priceRow = (side: Side): readonly [number, number, number, number] =>
  Option.getOrThrow(Option.map(Arr.findFirst(Object.entries(side.provider.models?.prices ?? {}), ([id]) => id === side.model), ([, row]) => row))
const priced = (side: Side, tokens: Tokens, truth: Truth): number => {
  const [input, write, read, output] = priceRow(side)
  return (tokens.input * input + tokens.cacheWrite * write + tokens.cacheRead * read * truth.cacheRead + tokens.output * output) / input
}
/** The truth's points per input-equivalent token: one job at the price row is JOB_POINTS. */
const scaleOf = (side: Side) => JOB_POINTS / (STEPS * priced(side, stepOf(side), TRUTHS[0]!))

const reading = (side: Side, at: number, week: number): QuotaReading => ({
  at,
  usage: { at, samples: 1 },
  windows: [{ name: side.five, utilization: 0.02, resetAt: FIVE_RESET }, { name: side.week, utilization: week, resetAt: WEEK_RESET }],
})

/** What the model answered for a fresh start, both ways, and what Worth makes of the start. */
interface Quoted {
  readonly side: Side
  readonly truth: Truth
  readonly today: Pace
  readonly worth: Pace
  /** Worth's quote over a tally that learned nothing. */
  readonly blank: Pace
  /** The quote when Worth's kept spends cannot be read. */
  readonly broken: Pace
  readonly joined: number
  readonly ids: number
  readonly start: Option.Option<number>
  readonly width: number
  readonly accounts: number
}

/** The history of one provider under one truth, through the live model; then the fresh start quoted with each learner. */
const quoted = (side: Side, truth: Truth) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Option.getOrElse(Option.liftPredicate(WEEK_RESET - 7 * DAY - MINUTE, () => truth.wholeWeek), () => START))
    const dir = yield* Effect.acquireRelease(Effect.sync(() => scratch("worth-forecast-")), (held) => Effect.sync(() => held[Symbol.dispose]()))
    const uses = new Map<string, Schema.Json>()
    const fleet = new Map<string, Schema.Json>()
    const ledger = new Map<string, Schema.Json>()
    const usageEntries = new Map<string, Schema.Json>()
    const readings = new Map<string, QuotaReading>()
    const stores = Layer.mergeAll(
      UsageStoreLive.layer(Ledger.storage(usageEntries)),
      SpendStoreLive.layer((yield* Path.Path).join(dir.path, SpendStoreLive.FILE)).pipe(Layer.orDie),
    )
    const kept = yield* Layer.build(Layer.provideMerge(WorthLive.layer(PROVIDERS), stores))
    const usage = Context.get(kept, UsageStore)
    const spends = Context.get(kept, SpendStore)
    const worth = Context.get(kept, Worth)
    const limits = Context.get(yield* Layer.build(LimitsLive.layer(Ledger.storage(uses), `${dir.path}/limits.json`)), Limits)
    const week = WindowKey.make(Option.getOrThrow(Arr.findFirst(side.provider.windows, (window) => window === side.week)))
    const family = familyOf(PROVIDERS, side.model)
    const counts = countedBy(Option.some(side.provider), side.week)
    const join = { ids: 0, joined: 0 }
    /** The host's Limits over this history's requests and tally file, pricing by Worth over `priced`'s stores when given (as the host's), else by the tally alone. */
    const hostLimits = (entries: Map<string, Schema.Json>, file: string, priced: Option.Option<Context.Context<Worth | SpendStore>>) =>
      Effect.map(Layer.build(Option.match(priced, { onNone: () => LimitsLive.layer(Ledger.storage(entries), file), onSome: (context) => LimitsLive.layer(Ledger.storage(entries), file).pipe(Layer.provide(Layer.succeedContext(context))) })), (built) => Context.get(built, Limits))
    const byWorth = yield* hostLimits(uses, `${dir.path}/limits.json`, Option.some(kept))
    /** The same Limits, counting how many of each completed job's message ids are kept spends' ids. */
    const traced = Limits.of({
      ...byWorth,
      workCosts: (pool, groups) =>
        Effect.flatMap(Effect.orDie(spends.since(side.provider.id, 0)), (all) => {
          const ids = new Set(all.filter((spend) => counts(spend.family)).map((spend) => spend.id))
          for (const group of groups) {
            const asked = Arr.dedupe(group.messageIDs)
            join.ids += asked.length
            join.joined += asked.filter((id) => ids.has(id)).length
          }
          return byWorth.workCosts(pool, groups)
        }),
    })
    /** Worth with a tally that learned nothing (no request, no reading): a quote that reads the tally's rates would differ. */
    const blank = yield* hostLimits(new Map(), `${dir.path}/blank/limits.json`, Option.some(kept))
    /** Worth whose kept spends cannot be read: the tally prices, as before. */
    const spoiled = yield* Layer.build(Layer.provideMerge(WorthLive.layer(PROVIDERS), Layer.merge(UsageStoreLive.layer(Ledger.storage(usageEntries)), MemorySpends.layer({ spends: new Map(), broken: Option.some("spoiled for the law") }))))
    const boot = (measuring: Limits["Service"]) =>
      Effect.gen(function* () {
        const externals = Layer.mergeAll(
          Layer.succeed(Limits, measuring),
          Logins.layer({ connections: new Map([[side.pool, [{ type: "credential", method: "oauth", id: ACCOUNT, label: side.provider.id }]]]), marks: [] }),
          Quota.layer(new Map([[side.pool, readings]])),
          Ledger.layer(ledger), Fleet.layer(fleet), Resets.layer(), Owner.layer(Owner.empty()), Peers.layer(new Map()),
          Layer.succeedContext(kept),
        )
        return Context.get(yield* Layer.build(Model.layer({ cacheLifeMs: HOUR, providers: { [side.pool]: side.pool } }).pipe(Layer.provide(externals))), Model.Pool)
      })
    /** A reading as the host keeps it: in the limit tally and in the kept usage (server.ts `recordingUsage`). */
    const read = (at: number, used: number) =>
      Effect.gen(function* () {
        const each = reading(side, at, used)
        readings.set(ACCOUNT, each)
        yield* limits.observe(side.pool, ACCOUNT, each)
        yield* Effect.orDie(usage.record(recordsOf(side.provider.id, AccountId.make(ACCOUNT), toUsage(each))))
      })
    yield* TestClock.setTime(START)
    const pool = yield* boot(limits)
    const scale = scaleOf(side)
    const step = stepOf(side)
    const exact = { points: 5 }
    yield* read(START, exact.points / 100)
    for (const round of Arr.range(0, READS - 1)) {
      for (const index of Arr.range(0, JOBS_PER_READ - 1)) {
        const job = round * JOBS_PER_READ + index
        const at = START + round * 30 * MINUTE + (index + 1) * 5 * MINUTE
        yield* TestClock.setTime(at)
        const launchID = `launch-${job}`
        const sessionID = `worker-${job}`
        yield* pool.reserveLaunch({ providerID: side.pool, model: side.model, sessionID: "parent", launchID })
        yield* pool.place({ providerID: side.pool, model: side.model, sessionID, kind: "primary" })
        for (const each of Arr.range(0, STEPS - 1)) yield* TestClock.setTime(at + each * 10_000).pipe(Effect.andThen(pool.stepEnded(sessionID, 0, `msg-${job}-${each}`, { providerID: side.pool, model: side.model, tokens: step })))
        yield* pool.release(sessionID)
        yield* pool.bindLaunch(launchID, sessionID)
        exact.points += STEPS * priced(side, step, truth) * scale
      }
      const at = START + (round + 1) * 30 * MINUTE
      yield* TestClock.setTime(at)
      yield* read(at, Math.round(exact.points) / 100)
      yield* limits.flush
    }
    yield* TestClock.setTime(NOW)
    yield* read(NOW, Math.round(exact.points) / 100)
    yield* limits.flush
    const today = yield* pool.pace(side.pool, side.model)
    // Built now, as a restarted host's: it reads every request kept so far and the tally's file.
    const broken = yield* hostLimits(uses, `${dir.path}/limits.json`, Option.some(spoiled))
    const worthPace = yield* (yield* boot(traced)).pace(side.pool, side.model)
    const blankPace = yield* (yield* boot(blank)).pace(side.pool, side.model)
    const brokenPace = yield* (yield* boot(broken)).pace(side.pool, side.model)
    const tokens = tokensByFamily((yield* Effect.orDie(spends.since(side.provider.id, 0))).filter((spend) => spend.id.startsWith("msg-0-")))
    const learned = yield* Effect.orDie(worth.learned(side.provider.id, week))
    const line = lineOf(WEEK_RESET, NOW) * 100
    return {
      side, truth, today, worth: worthPace, blank: blankPace, broken: brokenPace, joined: join.joined, ids: join.ids, family,
      start: startOf(ratesOf(PROVIDERS, side.provider, week, learned, Object.keys(tokens)), tokens),
      width: yield* Effect.orDie(worth.width({ provider: side.provider.id, account: AccountId.make(ACCOUNT), window: week }, NOW, line, tokens)),
      accounts: Math.round(exact.points),
    } satisfies Quoted & { readonly family: string }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.orDie)

const tokensByFamily = (found: ReadonlyArray<{ readonly family: string; readonly tokens: Tokens }>): Readonly<Record<string, Tokens>> =>
  Object.fromEntries(Arr.dedupe(found.map((spend) => spend.family)).map((family) => [family, found.filter((spend) => spend.family === family).reduce((sum, spend): Tokens => ({
    input: sum.input + spend.tokens.input, cacheWrite: sum.cacheWrite + spend.tokens.cacheWrite, cacheRead: sum.cacheRead + spend.tokens.cacheRead, output: sum.output + spend.tokens.output,
  }), { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })]))

// ── The pace tests' fresh-start fixtures (each passes a forecast as `nextCost`) ──

const PACE_NOW = Date.parse("2026-11-04T15:00:00Z")
const paceAccount = (used: number, reset: number): AccountStatus => ({ credentialID: "a", live: 1, load: 0, noRoom: false, reading: { at: PACE_NOW, windows: [{ name: "7d", utilization: used, resetAt: reset }, { name: "5h", utilization: 0.1, resetAt: PACE_NOW + HOUR }] } })
/** pace.test.ts "new launches cover their own estimate and frozen estimates of earlier launches": one login at 4.4% a week before its reset, with the fleet's earlier starts. */
const coverFixtures = [
  { name: "no start in flight", starts: [], costs: [] },
  { name: "one start in flight at 0.5%", starts: [PACE_NOW], costs: [0.005] },
  { name: "one start in flight at 0.6%", starts: [PACE_NOW], costs: [0.006] },
].map((each) => ({
  name: `pace.test cover: ${each.name}`,
  decide: (model: string, nextCost: number) => poolPace([paceAccount(0.044, PACE_NOW + 7 * DAY)], PACE_NOW, { starts: each.starts, costs: each.costs, cost: 0.005, nextCost, settleMs: 10 * MINUTE } satisfies Inflight, model),
}))
/** fleet-plans.test.ts "the measured case": two logins, a reset claimed on one, the line built from the claim. */
const FLEET_NOW = Date.parse("2026-11-26T04:00:50Z")
const fleetFixture = (() => {
  const resetAt = FLEET_NOW + 2 * DAY
  const week = (utilization: number, at: number) => ({ name: "7d", utilization, resetAt: at })
  const login = (credentialID: string, used: number, at: number): AccountStatus => ({
    credentialID, load: 0, live: 0, noRoom: false,
    reading: { at: FLEET_NOW - 1000, usage: { at: FLEET_NOW - 1000, samples: 2 }, windows: [week(used, at), { name: "5h", utilization: 0.1, resetAt: FLEET_NOW + HOUR }] },
  })
  const claim: Claim = {
    key: "k-a", pool: "anthropic", provider: "claude", credentialID: "a", label: "a", creditID: "g", requestID: "r",
    at: FLEET_NOW - 5.5 * HOUR, outcome: "reset", before: [week(0.86, resetAt)], after: [week(0.75, resetAt)], weekly: "kept",
  }
  const accounts = [login("a", 0.85, resetAt), login("b", 0.96, FLEET_NOW + 3 * DAY)]
  const records: PlanRecords = { claims: [claim], spends: [] }
  const plans = fleetPlans("claude", accounts, records, [], FLEET_NOW).plans
  return {
    name: "fleet-plans measured case: a start with one in flight",
    decide: (model: string, nextCost: number) => poolPace(accounts, FLEET_NOW, { starts: [FLEET_NOW - 60_000], cost: 0.005, settleMs: 600_000, nextCost }, model, plans),
  }
})()
/** Logins placed against the line: the week just under it by `room` (a share of the week), at PACE_NOW three and a half days before its reset. */
const LINE = lineOf(PACE_NOW + 3.5 * DAY, PACE_NOW)
const roomFixtures = [0.1, 0.02, 0.012, 0.008, 0.005, 0.002].map((room) => ({
  name: `one login ${(100 * room).toFixed(1)}% under the line`,
  decide: (model: string, nextCost: number) => poolPace([paceAccount(LINE - room, PACE_NOW + 3.5 * DAY)], PACE_NOW, { starts: [], cost: 0.005, nextCost, settleMs: 10 * MINUTE }, model),
}))
const FIXTURES = [...coverFixtures, fleetFixture, ...roomFixtures]

const costOf = (pace: Pace) => Option.getOrElse(Option.map(Option.fromUndefinedOr(pace.forecast), (each) => each.cost), () => Number.NaN)

const runs = Effect.forEach(SIDES.flatMap((side) => TRUTHS.map((truth) => ({ side, truth }))), ({ side, truth }) => quoted(side, truth))
type Run = Effect.Success<ReturnType<typeof quoted>>

/** One fixture's fresh decision both ways, with what moved it. */
interface Compared extends ForecastCase {
  readonly todayCost: number
  readonly worthCost: number
  readonly width: number
  readonly hold: string
}

const casesOf = (all: ReadonlyArray<Run>): ReadonlyArray<Compared> =>
  all.flatMap((run) => {
    const label = `${run.side.provider.id} (${run.truth.name})`
    const [todayCost, worthCost] = [costOf(run.today), costOf(run.worth)]
    const compared = (name: string, today: Pace, worth: Pace): Compared => ({
      name, today: today.ok, worth: worth.ok, todayCost, worthCost, width: run.width,
      hold: Option.getOrElse(Option.map(Arr.findFirst([today, worth], (pace) => !pace.ok), (pace) => pace.reason), () => ""),
    })
    return [compared(`${label}: the live model's start`, run.today, run.worth), ...FIXTURES.map((fixture) => compared(`${label}: ${fixture.name}`, fixture.decide(run.side.model, todayCost), fixture.decide(run.side.model, worthCost)))]
  })

/** The fresh decisions that move from the tally's quote to Worth's: the 29 the step 1 run reported, judged meant (W9 r2). */
const JUDGED: ReadonlyArray<string> = [
  "anthropic (as priced, recorded since mid-week): pace.test cover: no start in flight",
  "anthropic (as priced, recorded since mid-week): one login 2.0% under the line",
  "anthropic (as priced, recorded since mid-week): one login 1.2% under the line",
  "anthropic (as priced, recorded since mid-week): one login 0.8% under the line",
  "anthropic (as priced, recorded since mid-week): one login 0.5% under the line",
  "chatgpt (as priced, recorded since mid-week): pace.test cover: no start in flight",
  "chatgpt (as priced, recorded since mid-week): one login 2.0% under the line",
  "chatgpt (as priced, recorded since mid-week): one login 1.2% under the line",
  "chatgpt (as priced, recorded since mid-week): one login 0.8% under the line",
  "chatgpt (as priced, recorded since mid-week): one login 0.5% under the line",
  "go (cache reads a quarter of priced): one login 1.2% under the line",
  "go (as priced, recorded since mid-week): pace.test cover: no start in flight",
  "go (as priced, recorded since mid-week): one login 2.0% under the line",
  "go (as priced, recorded since mid-week): one login 1.2% under the line",
  "go (as priced, recorded since mid-week): one login 0.8% under the line",
  "go (as priced, recorded since mid-week): one login 0.5% under the line",
  "antigravity (as priced): pace.test cover: no start in flight",
  "antigravity (as priced): one login 2.0% under the line",
  "antigravity (as priced): one login 1.2% under the line",
  "antigravity (as priced): one login 0.8% under the line",
  "antigravity (as priced): one login 0.5% under the line",
  "antigravity (cache reads a quarter of priced): pace.test cover: no start in flight",
  "antigravity (cache reads a quarter of priced): one login 0.8% under the line",
  "antigravity (cache reads a quarter of priced): one login 0.5% under the line",
  "antigravity (as priced, recorded since mid-week): pace.test cover: no start in flight",
  "antigravity (as priced, recorded since mid-week): one login 2.0% under the line",
  "antigravity (as priced, recorded since mid-week): one login 1.2% under the line",
  "antigravity (as priced, recorded since mid-week): one login 0.8% under the line",
  "antigravity (as priced, recorded since mid-week): one login 0.5% under the line",
]

describe("the launch forecast over the live pace", () => {
  it.effect("each provider's history: every completed job's message ids are kept spends' ids, and each learner quotes the start", () =>
    Effect.gen(function* () {
      const all = yield* runs
      expect(all.map((run) => [run.ids, run.joined])).toEqual(all.map(() => [STEPS * JOBS_PER_READ * READS, STEPS * JOBS_PER_READ * READS]))
    }))

  it.effect("with Worth readable the tally's rates are never read for a quote: a tally that learned nothing quotes the same start", () =>
    Effect.gen(function* () {
      const all = yield* runs
      expect(all.map((run) => [run.blank.ok, run.blank.forecast])).toEqual(all.map((run) => [run.worth.ok, run.worth.forecast]))
    }))

  it.effect("where Worth's kept spends cannot be read, the start is quoted and decided exactly as the tally alone quotes it", () =>
    Effect.gen(function* () {
      const all = yield* runs
      expect(all.map((run) => [run.broken.ok, run.broken.forecast, run.broken.reason])).toEqual(all.map((run) => [run.today.ok, run.today.forecast, run.today.reason]))
    }))
})

forecastLaws("the launch forecast over the live pace, today's and Worth's", () => ({ cases: Effect.map(runs, casesOf), judged: JUDGED }))
