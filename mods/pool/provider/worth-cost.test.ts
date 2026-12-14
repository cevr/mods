// The pool's worth computation must not grow faster than what it reads: a call
// that learns a window's rates touches each kept reading and spend a bounded
// number of times, and works out a family's prior once, however many intervals
// the store holds (a server that ran for hours held its event loop for half a
// minute a call). Counted, never timed: the samples are counted as they are
// read, and the regular-expression runs that name a model's family.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Layer, Option, Order } from "effect"
import { it } from "effect-bun-test"
import { AccountId, type Provider, type Tokens, type UsageRecord } from "./domain.ts"
import { PRICED, seeded, T0, WORTH_PROVIDER, WORTH_WINDOW, worthOf } from "./laws.ts"
import * as MemorySpends from "./memory/spend-store.ts"
import * as MemoryUsage from "./memory/usage-store.ts"
import { SpendStore, UsageStore, Worth } from "./service.ts"
import { type Interval, intervalsOf, learn, NO_TOKENS, plus, pointsOf, priorOf, RESET_ROUND_MS, FALL_POINTS, type Spend } from "./worth.ts"
import * as WorthLayer from "./worth-layer.ts"

const MINUTE = 60_000
/** What the meter counts of each family's tokens: the small family at half the price row. */
const WEIGHT = { big: 1, small: 0.5 } as const
const PERIOD = 12 * 60 * MINUTE
const STEP = 10 * MINUTE

/** The law's provider with a catalog as long as a real one's: forty price rows over two families. */
const providersOf = (): ReadonlyArray<Provider> => {
  const base = WORTH_PROVIDER.models!
  const prices = Object.fromEntries(Arr.makeBy(40, (index) => [`law-${["big", "small"][index % 2]}-${index}`, [4, 5, 0.4, 20] as const]))
  return [{ ...WORTH_PROVIDER, models: { ...base, prices: { ...base.prices, ...prices } } }]
}

/** Counts every property read of the samples handed to the stores. */
const counter = { reads: 0 }
const counted = <A extends object>(value: A): A =>
  Object.defineProperties(
    { ...value },
    Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        {
          enumerable: true,
          get: () => {
            counter.reads += 1
            return field
          },
        },
      ]),
    ),
  )

/**
 * A provider's kept state: `accounts` accounts, each read `readings` times
 * ten minutes apart across twelve-hour periods (in whole points), with two
 * requests of either family between two readings.
 */
const stateOf = (accounts: number, readings: number) => {
  const next = seeded(7)
  const between = (low: number, high: number) => Math.round((low + next() * (high - low)) * 1_000_000)
  const request = (): Tokens => ({ input: between(1, 4), cacheWrite: between(0, 2), cacheRead: between(20, 120), output: between(0.1, 1) })
  return Arr.makeBy(accounts, (index) => {
    const account = AccountId.make(`law-account-${index}`)
    const spends: Array<Spend> = []
    const records: Array<UsageRecord> = []
    const meter = { points: 0, period: -1 }
    for (const at of Arr.makeBy(readings, (step) => T0 + step * STEP)) {
      const period = Math.floor((at - T0) / PERIOD)
      if (period !== meter.period) Object.assign(meter, { points: 0, period })
      records.push({ provider: WORTH_PROVIDER.id, account, window: WORTH_WINDOW, reading: { used: Math.floor(meter.points) / 100, resetsAt: T0 + (period + 1) * PERIOD }, at })
      for (const [offset, family] of [[3, "big"], [7, "small"]] as const) {
        const tokens = request()
        spends.push({ id: `${account}-${at}-${family}`, provider: WORTH_PROVIDER.id, account, family, at: at + offset * MINUTE, tokens })
        meter.points += worthOf(PRICED, tokens) * WEIGHT[family]
      }
    }
    return { account, spends, records }
  })
}

const regexRuns = { count: 0 }
const exec = RegExp.prototype.exec
/** Runs `body` counting every regular-expression run it makes. */
const countingRegex = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      regexRuns.count = 0
      RegExp.prototype.exec = function (this: RegExp, text: string) {
        regexRuns.count += 1
        return exec.call(this, text)
      }
    }),
    () => body,
    () => Effect.sync(() => { RegExp.prototype.exec = exec }),
  )

const storesFor = (providers: ReadonlyArray<Provider>) => Layer.provideMerge(WorthLayer.layer(providers), Layer.merge(MemoryUsage.layer(MemoryUsage.empty()), MemorySpends.layer(MemorySpends.empty())))

/** One pool decision's worth call (every account's standing in the window) over a state of this size: what it read. */
const costOf = (accounts: number, readings: number) => {
  const state = stateOf(accounts, readings)
  const now = T0 + readings * STEP
  return Effect.provide(
    Effect.gen(function* () {
      yield* UsageStore.use((usage) => usage.record(state.flatMap((each) => each.records.map(counted))))
      yield* SpendStore.use((kept) => kept.record(state.flatMap((each) => each.spends.map(counted))))
      counter.reads = 0
      const standings = yield* countingRegex(Worth.use((worth) => worth.standings(WORTH_PROVIDER.id, state.map((each) => each.account), [WORTH_WINDOW], now)))
      return { reads: counter.reads, regex: regexRuns.count, standings }
    }),
    storesFor(providersOf()),
  )
}

describe("the worth a pool decision asks grows with what it reads, no faster", () => {
  it.effect("four times the readings and spends cost at most about four times the sample reads, and the families' priors cost the same", () =>
    Effect.gen(function* () {
      const small = yield* costOf(4, 300)
      const large = yield* costOf(4, 1_200)
      expect(Object.keys(large.standings)).toHaveLength(4)
      expect(large.reads / small.reads).toBeLessThanOrEqual(5)
      expect(large.regex).toBeLessThanOrEqual(small.regex)
    }), 120_000)
})

// ── The old computation, kept as the oracle: what the pool computed before it was made to scale ──

const oldSpendOrder = Order.combine(Order.mapInput(Order.Number, (spend: Spend) => spend.at), Order.mapInput(Order.String, (spend: Spend) => spend.id))
const oldSumByFamily = (spends: ReadonlyArray<Spend>): Readonly<Record<string, Tokens>> => {
  const sorted = Arr.sort(spends, oldSpendOrder)
  return Object.fromEntries(Arr.dedupe(sorted.map((spend) => spend.family)).map((family) => [family, sorted.filter((spend) => spend.family === family).reduce((sum, spend) => plus(sum, spend.tokens), NO_TOKENS)]))
}
const oldSamePeriod = (left: UsageRecord, right: UsageRecord): boolean =>
  Option.exists(Option.all([Option.fromUndefinedOr(left.reading.resetsAt), Option.fromUndefinedOr(right.reading.resetsAt)]), ([first, second]) => Math.abs(first - second) <= RESET_ROUND_MS)
const oldIntervalsOf = (readings: ReadonlyArray<UsageRecord>, spends: ReadonlyArray<Spend>): ReadonlyArray<Interval> => {
  const sorted = Arr.dedupeWith(Arr.sort(readings, Order.mapInput(Order.Number, (each: UsageRecord) => each.at)), (left: UsageRecord, right: UsageRecord) => left.at === right.at)
  return Arr.zip(sorted, Arr.drop(sorted, 1)).flatMap(([first, second]) =>
    Option.toArray(
      Option.map(Option.liftPredicate(pointsOf(second) - pointsOf(first), (rise) => oldSamePeriod(first, second) && rise > -FALL_POINTS), (rise) => ({
        account: first.account,
        from: first.at,
        to: second.at,
        rise: Math.max(rise, 0),
        tokens: oldSumByFamily(spends.filter((each) => each.account === first.account && each.at > first.at && each.at <= second.at)),
      })),
    ),
  )
}

/** Drawn readings and spends: times that collide, readings kept twice, meters that fall, periods that turn, spends on the readings' own times and of other accounts, in any order. */
const drawn = (seed: number) => {
  const next = seeded(seed)
  const pick = <A>(items: ReadonlyArray<A>): A => items[Math.floor(next() * items.length)]!
  const accounts = [AccountId.make("law-account-a"), AccountId.make("law-account-b")]
  const times = Arr.makeBy(3 + Math.floor(next() * 30), () => T0 + Math.floor(next() * 40) * 15 * MINUTE)
  const readings = times.map((at, index): UsageRecord => ({
    provider: WORTH_PROVIDER.id,
    account: pick(accounts),
    window: WORTH_WINDOW,
    reading: Option.match(Option.liftPredicate(next(), (draw) => draw < 0.1), {
      onSome: () => ({ used: Math.floor(next() * 60) / 100 }),
      onNone: () => ({ used: Math.floor(next() * 60) / 100, resetsAt: T0 + (1 + Number(at - T0 >= 5 * 60 * MINUTE)) * PERIOD + Math.floor(next() * 3) * MINUTE * (index % 2) }),
    }),
    at,
  }))
  const tokens = (): Tokens => ({ input: Math.floor(next() * 3e6), cacheWrite: Math.floor(next() * 1e6), cacheRead: Math.floor(next() * 9e7) + next(), output: Math.floor(next() * 1e6) })
  const spends = Arr.makeBy(Math.floor(next() * 60), (index): Spend => ({
    id: `spend-${Math.floor(next() * 50)}-${index % 3}`,
    provider: WORTH_PROVIDER.id,
    account: pick(accounts),
    family: pick(["big", "small", "other"]),
    at: Option.match(Option.liftPredicate(next(), (draw) => draw < 0.3), { onSome: () => pick(times), onNone: () => T0 + Math.floor(next() * 600 * MINUTE) }),
    tokens: tokens(),
  }))
  const shuffle = <A>(items: ReadonlyArray<A>) => Arr.sort(items.map((item) => ({ item, key: next() })), Order.mapInput(Order.Number, (each: { readonly key: number }) => each.key)).map((each) => each.item)
  return { readings: shuffle([...readings, ...readings.filter(() => next() < 0.2)]), spends: shuffle(spends) }
}

/** What Worth learns of the law's window over fresh stores holding `state`. */
const learnedOver = (providers: ReadonlyArray<Provider>, state: ReturnType<typeof stateOf>) =>
  Effect.provide(
    Effect.gen(function* () {
      yield* UsageStore.use((usage) => usage.record(state.flatMap((each) => each.records)))
      yield* SpendStore.use((kept) => kept.record(state.flatMap((each) => each.spends)))
      return yield* Worth.use((worth) => worth.learned(WORTH_PROVIDER.id, WORTH_WINDOW))
    }),
    storesFor(providers),
  )

describe("the scaled computation is the old one", () => {
  it.effect("on drawn readings and spends the intervals are exactly the old ones, sums to the last bit", () =>
    Effect.sync(() => {
    for (const seed of Arr.range(1, 400)) {
      const { readings, spends } = drawn(seed)
      for (const account of ["law-account-a", "law-account-b"]) {
        const own = readings.filter((reading) => reading.account === account)
        expect(intervalsOf(own, spends)).toEqual(oldIntervalsOf(own, spends))
      }
      expect(intervalsOf(readings, spends)).toEqual(oldIntervalsOf(readings, spends))
    }
  }))

  it.effect("what Worth learns over the stores is the old intervals learned at the old prior, and the prior is asked once a family", () =>
    Effect.forEach(Arr.range(1, 40), (seed) =>
      Effect.gen(function* () {
        const providers = providersOf()
        const state = stateOf(2, 20 + seed * 3)
        const learned = yield* learnedOver(providers, state)
        const asked: Array<string> = []
        const old = learn(state.flatMap((each) => oldIntervalsOf(each.records, each.spends)), (family) => {
          asked.push(family)
          return priorOf(providers, family)
        })
        expect(learned).toEqual(old)
        expect(asked.toSorted()).toEqual(Arr.dedupe(asked).toSorted())
      }), { discard: true }), 120_000)
})
