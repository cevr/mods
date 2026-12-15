// The worth module's laws of work, counted, never timed. A learning refits
// once for each interval it marks unseen and once more, each fit building its
// normal equations once (not once for each subset of columns) and working out
// each row's column values once for the whole learning. A Worth call reads
// each kept spend at most once; over unchanged stores it reads no record and
// fits nothing, and a write is seen at the next call; two calls at once
// compute once; and other work runs between two fits. What it answers is the
// old code's answer to the last bit: the old learning is kept here as the
// oracle, on a shared plan's history and on one where each account's meter
// has its own capacity (so the one rate a family fits misses every account but
// one, and hundreds of intervals are marked).
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Fiber, Layer, Option, Order } from "effect"
import { it } from "effect-bun-test"
import { inverse, type Point, type Rate, t95 } from "../limits.ts"
import { AccountId, type Provider, TOKEN_KINDS, type TokenKind, type Tokens, type UsageRecord } from "./domain.ts"
import { PRICED, seeded, T0, WORTH_PROVIDER, WORTH_WINDOW, worthOf } from "./laws.ts"
import * as MemorySpends from "./memory/spend-store.ts"
import * as MemoryUsage from "./memory/usage-store.ts"
import { SpendStore, UsageStore, Worth } from "./service.ts"
import {
  type Blind,
  FIT_COLUMNS,
  type FamilyRate,
  FREE_POINTS,
  FREE_ROWS,
  type Interval,
  intervalsOf,
  type KindRate,
  type Learned,
  learn,
  NO_TOKENS,
  priorOf,
  type Spend,
  UNSEEN_POINTS,
  UNSEEN_ROWS,
  UNSEEN_SPREAD,
} from "./worth.ts"
import * as WorthLayer from "./worth-layer.ts"

const MINUTE = 60_000
const PERIOD = 12 * 60 * MINUTE
const STEP = 10 * MINUTE
const MTOK = 1_000_000

type Prior = (family: string) => Readonly<Record<TokenKind, number>>

// ── The oracle: the learning as it was before its fits were made cheap (mods 1232f9a0), its least squares written out as they were ──

interface Best {
  readonly k: ReadonlyArray<number>
  readonly cols: ReadonlyArray<number>
  readonly inv: Option.Option<ReadonlyArray<ReadonlyArray<number>>>
  readonly sse: number
}

const oldNnls = (points: ReadonlyArray<Point>, columns: number): ReadonlyArray<Rate> => {
  const sse = (k: ReadonlyArray<number>) => points.reduce((sum, p) => sum + (p.y - p.x.reduce((s, x, j) => s + x * (k[j] ?? 0), 0)) ** 2, 0)
  const keys = Array.from({ length: columns }, (_, j) => j)
  const start: Best = { k: keys.map(() => 0), cols: [], inv: Option.none(), sse: sse([]) }
  const best = Array.from({ length: (1 << columns) - 1 }, (_, index) => index + 1).reduce((held: Best, mask) => {
    const cols = keys.filter((j) => (mask & (1 << j)) !== 0)
    const xtx = cols.map((i) => cols.map((j) => points.reduce((s, p) => s + (p.x[i] ?? 0) * (p.x[j] ?? 0), 0)))
    const xty = cols.map((i) => points.reduce((s, p) => s + (p.x[i] ?? 0) * p.y, 0))
    return Option.getOrElse(
      Option.flatMap(Option.fromUndefinedOr(inverse(xtx)), (inv) => {
        const solved = inv.map((row) => row.reduce((s, v, j) => s + v * (xty[j] ?? 0), 0))
        return Option.flatMap(Option.liftPredicate(solved, (each) => each.every((v) => v >= 0)), () => {
          const k = keys.map((j) => Option.match(Option.liftPredicate(cols.indexOf(j), (at) => at >= 0), { onNone: () => 0, onSome: (at) => solved[at] ?? 0 }))
          const error = sse(k)
          return Option.liftPredicate({ k, cols, inv: Option.some(inv), sse: error }, () => error < held.sse - 1e-12)
        })
      }),
      () => held,
    )
  }, start)
  const df = points.length - best.cols.length
  const variance = Option.match(Option.liftPredicate(df, (each) => each > 0), { onNone: () => Number.NaN, onSome: (each) => best.sse / each })
  return best.k.map((rate, j) =>
    Option.getOrElse(
      Option.flatMap(
        Option.filter(Option.all({ at: Option.liftPredicate(best.cols.indexOf(j), (at) => at >= 0), inv: best.inv }), () => Number.isFinite(variance)),
        ({ at, inv }) => Option.map(Option.fromUndefinedOr(inv[at]?.[at]), (diagonal) => {
          const half = t95(df) * Math.sqrt(Math.max(variance * diagonal, 0))
          return { rate, low: Math.max(rate - half, 0), high: rate + half }
        }),
      ),
      (): Rate => ({ rate }),
    ),
  )
}

const mtok = (tokens: Tokens, kind: TokenKind): number => tokens[kind] / MTOK
const tokensIn = (row: Interval, family: string): Tokens => Option.getOrElse(Option.fromUndefinedOr(row.tokens[family]), () => NO_TOKENS)
const dot = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): number => left.reduce((sum, value, index) => sum + value * Option.getOrElse(Option.fromUndefinedOr(right[index]), () => 0), 0)

interface Column {
  readonly family: string
  /** The kinds the column stands for: one freed kind, or every kind of the family still tied to the prior. */
  readonly kinds: ReadonlyArray<TokenKind>
  readonly values: ReadonlyArray<number>
}


const tied = (rows: ReadonlyArray<Interval>, prior: Prior, family: string, kinds: ReadonlyArray<TokenKind>): ReadonlyArray<number> =>
  rows.map((row) => kinds.reduce((sum, kind) => sum + prior(family)[kind] * mtok(tokensIn(row, family), kind), 0))

/** How many points the part of a kind's tokens that the family's other tokens cannot stand for would move the meter, at the scale the rows fitted. */
const signal = (rows: ReadonlyArray<Interval>, prior: Prior, family: string, kind: TokenKind, scale: number): number => {
  const own = tied(rows, prior, family, [kind])
  const rest = tied(rows, prior, family, TOKEN_KINDS.filter((each) => each !== kind))
  const [ownSquare, restSquare] = [dot(own, own), dot(rest, rest)]
  const apart = Option.match(Option.liftPredicate(restSquare, (square) => square > 0), { onNone: () => ownSquare, onSome: (square) => ownSquare - dot(own, rest) ** 2 / square })
  return scale * Math.sqrt(Math.max(apart, 0))
}

const fit = (rows: ReadonlyArray<Interval>, columns: ReadonlyArray<Column>) =>
  oldNnls(rows.map((row, at) => ({ y: row.rise, x: columns.map((column) => Option.getOrElse(Option.fromUndefinedOr(column.values[at]), () => 0)) })), columns.length)

const rangeOf = (fitted: { readonly rate: number; readonly low?: number; readonly high?: number }, weight: number): KindRate => ({
  rate: fitted.rate * weight,
  low: Option.getOrElse(Option.fromUndefinedOr(fitted.low), () => 0) * weight,
  high: Option.getOrElse(Option.fromUndefinedOr(fitted.high), () => Number.POSITIVE_INFINITY) * weight,
})

const NO_RATE: KindRate = { rate: 0, low: 0, high: 0 }

const fitted = (rows: ReadonlyArray<Interval>, prior: Prior): ReadonlyArray<FamilyRate> => {
  const families = Arr.sort(Arr.dedupe(rows.flatMap((row) => Object.keys(row.tokens))), Order.String)
  const scales = families.map((family): Column => ({ family, kinds: TOKEN_KINDS, values: tied(rows, prior, family, TOKEN_KINDS) }))
  const first = fit(rows, scales)
  const scaleOf = (family: string) => Option.getOrElse(Option.map(Option.fromUndefinedOr(first[families.indexOf(family)]), (each) => each.rate), () => 0)
  const candidates = families.flatMap((family) =>
    TOKEN_KINDS.flatMap((kind) =>
      Option.toArray(
        Option.liftPredicate(
          { family, kind, signal: signal(rows, prior, family, kind, scaleOf(family)) },
          (each) => each.signal >= FREE_POINTS && rows.filter((row) => mtok(tokensIn(row, family), kind) > 0).length >= FREE_ROWS,
        ),
      ),
    ),
  )
  const freed = Arr.take(Arr.sort(candidates, Order.flip(Order.mapInput(Order.Number, (each: { readonly signal: number }) => each.signal))), Math.max(FIT_COLUMNS - families.length, 0))
  const freeOf = (family: string) => TOKEN_KINDS.filter((kind) => freed.some((each) => each.family === family && each.kind === kind))
  const columns: ReadonlyArray<Column> = [
    ...families.flatMap((family): ReadonlyArray<Column> => {
      const kinds = TOKEN_KINDS.filter((kind) => !freeOf(family).includes(kind))
      return Option.toArray(Option.liftPredicate({ family, kinds, values: tied(rows, prior, family, kinds) }, (column) => column.kinds.length > 0))
    }),
    ...freed.map((each): Column => ({ family: each.family, kinds: [each.kind], values: rows.map((row) => mtok(tokensIn(row, each.family), each.kind)) })),
  ]
  const second = fit(rows, columns)
  const rateOf = (family: string, kind: TokenKind): KindRate =>
    Option.getOrElse(
      Option.flatMap(Arr.findFirstIndex(columns, (column) => column.family === family && column.kinds.includes(kind)), (at) =>
        Option.map(Option.all([Option.fromUndefinedOr(second[at]), Option.fromUndefinedOr(columns[at])]), ([rate, column]) =>
          rangeOf(rate, Option.getOrElse(Option.liftPredicate(1, () => column.kinds.length === 1 && freeOf(family).includes(kind)), () => prior(family)[kind])),
        ),
      ),
      () => NO_RATE,
    )
  return families.map((family) => ({
    family,
    regime: Option.match(Option.liftPredicate(freeOf(family), (free) => free.length > 0), { onNone: () => "scale" as const, onSome: () => "kinds" as const }),
    free: freeOf(family),
    rows: rows.filter((row) => Object.hasOwn(row.tokens, family)).length,
    rates: { input: rateOf(family, "input"), cacheWrite: rateOf(family, "cacheWrite"), cacheRead: rateOf(family, "cacheRead"), output: rateOf(family, "output") },
  }))
}

/** What the rates say an interval's tokens moved the meter by, in points. */
const explained = (rates: ReadonlyArray<FamilyRate>, tokens: Readonly<Record<string, Tokens>>, bound: "rate" | "low" | "high" = "rate"): number =>
  Object.entries(tokens).reduce(
    (sum, [family, counted]) =>
      sum + Option.match(Arr.findFirst(rates, (each) => each.family === family), { onNone: () => 0, onSome: (found) => TOKEN_KINDS.filter((kind) => counted[kind] > 0).reduce((part, kind) => part + found.rates[kind][bound] * mtok(counted, kind), 0) }),
    0,
  )

const trimmed = (rows: ReadonlyArray<Interval>, prior: Prior, unseen: ReadonlyArray<Interval>): Learned => {
  const rates = fitted(rows, prior)
  const overs = Arr.sort(rows.map((row) => ({ row, over: row.rise - explained(rates, row.tokens) })), Order.flip(Order.mapInput(Order.Number, (each: { readonly over: number }) => each.over)))
  const spread = Math.sqrt(Arr.drop(overs, 1).reduce((sum, each) => sum + each.over ** 2, 0) / Math.max(overs.length - 1, 1))
  return Option.match(Option.filter(Arr.head(overs), (each) => each.over > Math.max(UNSEEN_POINTS, UNSEEN_SPREAD * spread) && rows.length > UNSEEN_ROWS), {
    onNone: () => ({ rates, unseen }),
    onSome: (each) => trimmed(rows.filter((row) => row !== each.row), prior, [...unseen, each.row]),
  })
}


const blinded = (row: Interval, blind: ReadonlyArray<Blind>): boolean => blind.some((span) => span.account === row.account && span.from < row.to && span.to > row.from)

const rowOrder = Order.combine(Order.mapInput(Order.String, (row: Interval) => row.account), Order.mapInput(Order.Number, (row: Interval) => row.from))

const oldLearn = (intervals: ReadonlyArray<Interval>, given: Prior, blind: ReadonlyArray<Blind> = []): Learned => {
  const priors = new Map<string, Readonly<Record<TokenKind, number>>>()
  const prior: Prior = (family) =>
    Option.getOrElse(Option.fromUndefinedOr(priors.get(family)), () => {
      const found = given(family)
      priors.set(family, found)
      return found
    })
  const rows = Arr.sort(intervals, rowOrder)
  const dark = rows.filter((row) => blinded(row, blind))
  const seen = rows.filter((row) => !blinded(row, blind))
  const idle = seen.filter((row) => Object.keys(row.tokens).length === 0 && row.rise > UNSEEN_POINTS)
  return trimmed(seen.filter((row) => Object.keys(row.tokens).length > 0), prior, [...dark, ...idle])
}

// ── The histories ──

const FAMILIES = ["big", "small"] as const
/** What an account's meter counts of each family's tokens at the price row: the small family at a quarter. */
const WEIGHT = { big: 1, small: 0.25 } as const

/** The law's provider with both families priced. */
const PROVIDERS: ReadonlyArray<Provider> = [{ ...WORTH_PROVIDER, models: { ...WORTH_PROVIDER.models!, prices: { ...WORTH_PROVIDER.models!.prices, "law-small-1": [1, 1.25, 0.1, 5] } } }]
const prior: Prior = (family) => priorOf(PROVIDERS, family)

interface History {
  readonly accounts: ReadonlyArray<AccountId>
  readonly records: ReadonlyArray<UsageRecord>
  readonly spends: ReadonlyArray<Spend>
}

/**
 * A provider's history: one account a capacity, each read `readings` times
 * ten minutes apart over twelve-hour periods in whole points, with one or two
 * requests of either family between two readings. An account's meter moves by
 * the price row over its capacity: every capacity 1 is a shared plan; others
 * are accounts of their own sizes, whose intervals the one rate a family fits
 * misses (the busiest the most), and the learning marks them one by one.
 */
const historyOf = (seed: number, capacities: ReadonlyArray<number>, readings: number): History => {
  const next = seeded(seed)
  const between = (low: number, high: number) => Math.round((low + next() * (high - low)) * MTOK)
  const request = (): Tokens => ({ input: between(1, 4), cacheWrite: between(0, 2), cacheRead: between(20, 120), output: between(0.1, 1) })
  const accounts = capacities.map((_, index) => AccountId.make(`law-account-${seed}-${index}`))
  const records: Array<UsageRecord> = []
  const spends: Array<Spend> = []
  capacities.forEach((capacity, index) => {
    const account = accounts[index] ?? AccountId.make("law-account")
    const meter = { points: 0, period: -1 }
    for (const step of Arr.range(0, readings - 1)) {
      const at = T0 + step * STEP
      const period = Math.floor((at - T0) / PERIOD)
      if (period !== meter.period) Object.assign(meter, { points: 0, period })
      records.push({ provider: WORTH_PROVIDER.id, account, window: WORTH_WINDOW, reading: { used: Math.floor(meter.points) / 100, resetsAt: T0 + (period + 1) * PERIOD }, at })
      for (const request_ of Arr.range(1, 1 + Math.floor(next() * 2))) {
        const tokens = request()
        const family = FAMILIES[Math.floor(next() * FAMILIES.length)] ?? "big"
        spends.push({ id: `${account}-${step}-${request_}`, provider: WORTH_PROVIDER.id, account, family, at: at + request_ * 3 * MINUTE, tokens })
        meter.points += (worthOf(PRICED, tokens) * WEIGHT[family]) / capacity
      }
    }
  })
  return { accounts, records, spends }
}

const SHARED = [1, 1, 1]
const OWN = [1, 1.6, 2.5, 0.6]

const rowsOf = (history: History): ReadonlyArray<Interval> =>
  history.accounts.flatMap((account) => intervalsOf(history.records.filter((record) => record.account === account), history.spends))

// ── Worth over counted memory stores ──

interface Counts {
  refits: number
  solves: number
  built: number
  values: number
  /** The (row, column) values worked out more than once. */
  again: number
  spendRows: number
  spendIds: Set<string>
  usageReads: number
  /** Each refit's view of the ticker: how often other work had run by then. */
  seen: Array<number>
  ticks: number
}

const countsOf = (): Counts => ({ refits: 0, solves: 0, built: 0, values: 0, again: 0, spendRows: 0, spendIds: new Set(), usageReads: 0, seen: [], ticks: 0 })

const probeOf = (counts: Counts) => {
  const worked = new Map<Interval, Set<string>>()
  return {
    refit: () => {
      counts.refits += 1
      counts.seen.push(counts.ticks)
    },
    solve: () => void (counts.solves += 1),
    built: () => void (counts.built += 1),
    value: (row: Interval, column: string) => {
      counts.values += 1
      const columns = Option.getOrElse(Option.fromUndefinedOr(worked.get(row)), () => new Set<string>())
      if (columns.has(column)) counts.again += 1
      columns.add(column)
      worked.set(row, columns)
    },
  }
}

/** Memory stores holding `history`, counting what is read of them. */
const storesOf = (history: History, counts: Counts) => {
  const usage = MemoryUsage.empty()
  const kept = MemorySpends.empty()
  const memory = Layer.merge(MemoryUsage.layer(usage), MemorySpends.layer(kept))
  const counting = Layer.merge(
    Layer.effect(
      SpendStore,
      SpendStore.use((inner) => Effect.succeed(
        SpendStore.of({
          ...inner,
          since: (provider, since) =>
            Effect.tap(inner.since(provider, since), (rows) =>
              Effect.sync(() => {
                counts.spendRows += rows.length
                for (const row of rows) counts.spendIds.add(row.id)
              }),
            ),
        })),
      ),
    ),
    Layer.effect(
      UsageStore,
      UsageStore.use((inner) => Effect.succeed(
        UsageStore.of({
          ...inner,
          latest: (provider, account) => Effect.andThen(Effect.sync(() => void (counts.usageReads += 1)), inner.latest(provider, account)),
          history: (key, since) => Effect.andThen(Effect.sync(() => void (counts.usageReads += 1)), inner.history(key, since)),
        })),
      ),
    ),
  ).pipe(Layer.provideMerge(memory))
  return Layer.unwrap(
    Effect.map(
      Effect.provide(
        Effect.all([UsageStore.use((each) => each.record(history.records)), SpendStore.use((each) => each.record(history.spends))]),
        memory,
      ),
      () => counting,
    ),
  )
}

const worthOver = (history: History, counts: Counts) => Layer.provideMerge(WorthLayer.layer(PROVIDERS, () => Effect.succeed([]), probeOf(counts)), storesOf(history, counts))

/** Every account's standing in the window, as the pace and the limits answer ask it. */
const standingsOf = (history: History, now: number) => Worth.use((worth) => worth.standings(WORTH_PROVIDER.id, history.accounts, [WORTH_WINDOW], now))

// ── The laws ──

const NOW = (readings: number) => T0 + readings * STEP + MINUTE
const fittedRows = (learned: Learned) => learned.unseen.filter((row) => Object.keys(row.tokens).length > 0).length

/** One learned call on a fresh Worth over `history`: its answer and what it counted. */
const learnedOnce = (history: History) => {
  const counts = countsOf()
  return Effect.map(Effect.provide(Worth.use((worth) => worth.learned(WORTH_PROVIDER.id, WORTH_WINDOW)), worthOver(history, counts)), (learned) => ({ learned, counts }))
}

describe("a learning refits once a marked interval, each fit cheap", () => {
  for (const [name, capacities, readings] of [["one plan", SHARED, 300], ["own capacities", OWN, 150], ["own capacities, 4x", OWN, 600]] as const)
    it.effect(`${name}, ${readings} readings an account: fits = 1 + intervals marked, normal equations once a solve, a row's column value once`, () =>
      Effect.gen(function* () {
        const { learned, counts } = yield* learnedOnce(historyOf(3, capacities, readings))
        expect(learned).toEqual(oldLearn(rowsOf(historyOf(3, capacities, readings)), prior))
        expect(counts.refits).toBe(1 + fittedRows(learned))
        expect([counts.solves, counts.built]).toEqual([2 * counts.refits, 2 * counts.refits])
        expect(counts.again).toBe(0)
      }), 600_000)
})

/** `body` on a fresh Worth over `history`. */
const over = <A, E>(history: History, counts: Counts, body: Effect.Effect<A, E, Worth | UsageStore | SpendStore>) => Effect.provide(body, worthOver(history, counts))

/** One more reading and request on the first account, after the history. */
const later = (history: History, readings: number) => {
  const account = history.accounts[0] ?? AccountId.make("law-account")
  const at = T0 + readings * STEP
  const spend: Spend = { id: `${account}-later`, provider: WORTH_PROVIDER.id, account, family: "big", at: at - 2 * MINUTE, tokens: { ...NO_TOKENS, input: 4 * MTOK, output: MTOK } }
  const last = Arr.last(history.records.filter((record) => record.account === account))
  const record: UsageRecord = { provider: WORTH_PROVIDER.id, account, window: WORTH_WINDOW, reading: { used: Option.getOrElse(Option.map(last, (each) => each.reading.used), () => 0) + 0.05, resetsAt: T0 + (Math.floor((at - T0) / PERIOD) + 1) * PERIOD }, at }
  return { spend, record, after: { accounts: history.accounts, records: [...history.records, record], spends: [...history.spends, spend] } }
}

describe("a Worth call reads each kept spend once, and nothing again while the stores are unchanged", () => {
  it.effect("at 1x and 4x the spends read are the spends kept, each once; the call after reads and fits nothing; a write is seen at the next call", () =>
    Effect.gen(function* () {
      for (const readings of [100, 400]) {
        const history = historyOf(5, OWN, readings)
        const counts = countsOf()
        const fresh = countsOf()
        const { first, second, changed, cold, after } = yield* over(
          history,
          counts,
          Effect.gen(function* () {
            const first = yield* standingsOf(history, NOW(readings))
            const read = { rows: counts.spendRows, ids: counts.spendIds.size, refits: counts.refits }
            Object.assign(counts, { spendRows: 0, usageReads: 0, refits: 0 })
            const second = yield* standingsOf(history, NOW(readings))
            const quiet = { rows: counts.spendRows, usage: counts.usageReads, refits: counts.refits }
            const more = later(history, readings)
            yield* UsageStore.use((usage) => usage.record([more.record]))
            yield* SpendStore.use((kept) => kept.record([more.spend]))
            const changed = yield* standingsOf(more.after, NOW(readings))
            const cold = yield* over(more.after, fresh, standingsOf(more.after, NOW(readings)))
            return { first, second, changed, cold, after: { read, quiet } }
          }),
        )
        expect(after.read).toEqual({ rows: history.spends.length, ids: history.spends.length, refits: after.read.refits })
        expect(after.quiet).toEqual({ rows: 0, usage: 0, refits: 0 })
        expect(second).toEqual(first)
        expect(changed).toEqual(cold)
        expect(changed).not.toEqual(first)
        expect(counts.refits).toBeGreaterThan(0)
      }
    }), 600_000)

  it.effect("two calls at once compute once, and answer alike", () =>
    Effect.gen(function* () {
      const history = historyOf(7, OWN, 120)
      const alone = countsOf()
      const both = countsOf()
      const one = yield* over(history, alone, standingsOf(history, NOW(120)))
      const [left, right] = yield* over(history, both, Effect.all([standingsOf(history, NOW(120)), standingsOf(history, NOW(120))], { concurrency: "unbounded" }))
      expect([left, right]).toEqual([one, one])
      expect([both.refits, both.spendRows]).toEqual([alone.refits, alone.spendRows])
    }), 600_000)

  it.effect("other work runs between every two fits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const history = historyOf(9, OWN, 150)
        const counts = countsOf()
        const ticker = yield* Effect.forkScoped(tick(counts))
        yield* over(history, counts, Worth.use((worth) => worth.learned(WORTH_PROVIDER.id, WORTH_WINDOW)))
        yield* Fiber.interrupt(ticker)
        expect(counts.seen.length).toBeGreaterThan(10)
        expect(Arr.zip(counts.seen, Arr.drop(counts.seen, 1)).every(([before, next]) => next > before)).toBe(true)
      }),
    ), 600_000)
})

/** Other work: a fiber that counts its turns, one a yield. */
const tick = (counts: Counts): Effect.Effect<never> => Effect.suspend(() => {
  counts.ticks += 1
  return Effect.flatMap(Effect.yieldNow, () => tick(counts))
})

describe("what is learned is the old learning's answer, to the last bit", () => {
  it.effect("on drawn histories, a shared plan or accounts of their own capacities, with and without blind spans", () =>
    Effect.sync(() => {
      for (const seed of Arr.range(1, 30)) {
        const next = seeded(seed * 7919)
        const capacities = Option.match(Option.liftPredicate(next(), (draw) => draw < 0.3), {
          onSome: () => SHARED,
          onNone: () => Arr.makeBy(2 + Math.floor(next() * 3), () => 0.5 + next() * 2.5),
        })
        const history = historyOf(seed, capacities, 20 + Math.floor(next() * 60))
        const rows = rowsOf(history)
        const blind: ReadonlyArray<Blind> = Option.match(Option.liftPredicate(next(), (draw) => draw < 0.3), {
          onNone: () => [],
          onSome: () => [{ account: history.accounts[0] ?? AccountId.make("law-account"), from: T0 + 60 * MINUTE, to: T0 + 120 * MINUTE }],
        })
        expect(learn(rows, prior, blind)).toEqual(oldLearn(rows, prior, blind))
      }
    }))
})
