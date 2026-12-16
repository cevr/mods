// What a token is worth: the pool's one model of usage between readings, for
// every provider. A provider's meter is read now and then, in whole points;
// between two readings the pool counts the tokens it sent, by kind. A rate
// (points of one account's window per million tokens, per model family and
// token kind) is learned from the intervals between consecutive readings, and
// the usage now is the last reading plus rate × tokens since. Pure: the kept
// readings (UsageStore) and the kept tokens (SpendStore) are its only inputs,
// both sets, so nothing here depends on the order anything arrived in.
import { Array as Arr, Data, Match, Option, Order, Schema } from "effect"
import { nnls } from "../limits.ts"
import { type AccountId, type Price, type Provider, type Span, type Spend, TOKEN_KINDS, type TokenKind, type Tokens, type UsageRecord, counted, familyOf, modelId, priceOf } from "./domain.ts"

// The spend and what a provider reports of a request's tokens are the domain's (domain.ts): a file at the pool's root reads them there.
export { kindsOf, reported, Spend } from "./domain.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const MTOK = 1_000_000

/** A meter reads in whole points: a reading is off by up to half of one, a rise between two by up to one. */
export const QUANTUM = 1
/** One period's reset time as read moves a little between readings: resets this close are one period. */
export const RESET_ROUND_MS = 10 * MINUTE
/** A fall of more than this (points) under one reset is a reset inside the interval (a claimed reset): the interval is dropped. */
export const FALL_POINTS = 1.5
/** A kind is freed from its family's prior only with tokens in at least this many intervals. */
export const FREE_ROWS = 6
/** …and only when the part of its tokens the family's other tokens cannot stand for would move the meter by this many points at the prior's rate. */
export const FREE_POINTS = 3 * QUANTUM
/** A fit has at most this many columns (a scale per family, then one per freed kind, largest first). */
export const FIT_COLUMNS = 8
/** A rise this far (points) above what the tokens explain is spend the pool did not see: the interval is marked and left out of the fit. Only once this many intervals are clean. */
export const UNSEEN_POINTS = 3 * QUANTUM
export const UNSEEN_ROWS = 6
/** …and only when it stands this many times above the spread of the other intervals' misses: a prior that is wrong misses every row alike, and marks none. */
export const UNSEEN_SPREAD = 3
/** An estimate wider than this (points, low to high) is no evidence: the account is held for a reading. */
export const WIDE_POINTS = 25

export const NO_TOKENS: Tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }
export const plus = (left: Tokens, right: Tokens): Tokens => ({ input: left.input + right.input, cacheWrite: left.cacheWrite + right.cacheWrite, cacheRead: left.cacheRead + right.cacheRead, output: left.output + right.output })

/** A stored session message, as a backfill reads it from the owner's own database: never a secret. */
export interface StoredMessage {
  readonly id: string
  readonly at: number
  /** The integration it was sent on. */
  readonly integration: string
  readonly model: string
  readonly tokens: Tokens
  /** The login it went out on, when the message records one. */
  readonly login: Option.Option<string>
}

/**
 * A stored message as a spend: of the provider bound to its integration, on
 * the account `accountOf` names (a provider's Layer says how; none when the
 * message does not tell, and then it is nobody's spend: never guessed), with
 * only the kinds the provider reports. The id is the message's, so a message
 * the live tally already kept, or a backfill run before, adds nothing.
 */
export const spendOf = (providers: ReadonlyArray<Provider>, provider: Provider, accountOf: (message: StoredMessage) => Option.Option<AccountId>, message: StoredMessage): Option.Option<Spend> =>
  Option.map(accountOf(message), (account) => ({
    id: message.id,
    provider: provider.id,
    account,
    family: familyOf(providers, message.model),
    at: message.at,
    tokens: counted(provider, message.model, message.tokens),
  }))

// ── Rows: the intervals between consecutive readings ──

/** A reading's use in points. */
export const pointsOf = (record: UsageRecord): number => record.reading.used * 100

/** One learning row: two consecutive readings of one account's window in one period, and the tokens the pool sent on the account after the first, up to the second. */
export interface Interval {
  readonly account: AccountId
  readonly from: number
  readonly to: number
  /** The meter's rise in points, off by up to QUANTUM whatever the interval's length. */
  readonly rise: number
  /** Tokens by family. */
  readonly tokens: Readonly<Record<string, Tokens>>
}

const byAt = Order.mapInput(Order.Number, (each: { readonly at: number }) => each.at)

/** One spend as the rows read it: each field read once, so ordering and cutting them reads no spend again. */
interface Kept {
  readonly at: number
  readonly id: string
  readonly family: string
  readonly tokens: Tokens
}

const keptOrder = Order.combine(Order.mapInput(Order.Number, (spend: Kept) => spend.at), Order.mapInput(Order.String, (spend: Kept) => spend.id))

/** Each account's spends in one order (by time, then id), whatever order they were kept or given in, so a sum of them is the same number every time. */
const keptByAccount = (spends: ReadonlyArray<Spend>): ReadonlyMap<string, ReadonlyArray<Kept>> => {
  const byAccount = new Map<string, Array<Kept>>()
  for (const spend of spends) {
    const kept: Kept = { at: spend.at, id: spend.id, family: spend.family, tokens: spend.tokens }
    const account = spend.account
    Option.match(Option.fromUndefinedOr(byAccount.get(account)), { onNone: () => byAccount.set(account, [kept]), onSome: (each) => each.push(kept) })
  }
  return new Map(Array.from(byAccount, ([account, each]) => [account, Arr.sort(each, keptOrder)] as const))
}

/** The first index of `sorted` (by time) whose spend is after `at`. */
const firstAfter = (sorted: ReadonlyArray<Kept>, at: number): number => {
  const range = { low: 0, high: sorted.length }
  while (range.low < range.high) {
    const middle = (range.low + range.high) >>> 1
    if (Option.exists(Option.fromUndefinedOr(sorted[middle]), (spend) => spend.at <= at)) range.low = middle + 1
    else range.high = middle
  }
  return range.low
}

/** Tokens by family, of spends already in their one order: each family's summed in that order. */
const sumByFamily = (spends: ReadonlyArray<Kept>): Readonly<Record<string, Tokens>> => {
  const sums = new Map<string, Tokens>()
  for (const spend of spends) sums.set(spend.family, plus(Option.getOrElse(Option.fromUndefinedOr(sums.get(spend.family)), () => NO_TOKENS), spend.tokens))
  return Object.fromEntries(sums)
}

const samePeriod = (left: UsageRecord, right: UsageRecord): boolean =>
  Option.exists(Option.all([Option.fromUndefinedOr(left.reading.resetsAt), Option.fromUndefinedOr(right.reading.resetsAt)]), ([first, second]) => Math.abs(first - second) <= RESET_ROUND_MS)

/**
 * The intervals of one account's window: each pair of consecutive readings
 * (by their own times; a reading kept twice is one) of one period whose meter
 * did not fall. A pair across a reset is dropped, not split: nobody read the
 * meter at the reset, and the period's first reading after it starts the next
 * interval. So a period's rises sum to its last reading less its first, and a
 * reading that arrives late re-cuts only the interval it falls in.
 */
export const intervalsOf = (readings: ReadonlyArray<UsageRecord>, spends: ReadonlyArray<Spend>): ReadonlyArray<Interval> => {
  // A reading kept twice is one: the first of each time, as sorted (stably) by time.
  const sorted = Arr.sort(readings, byAt).filter((reading, index, all) => index === 0 || Option.exists(Option.fromUndefinedOr(all[index - 1]), (before) => before.at !== reading.at))
  const kept = keptByAccount(spends)
  const between = (account: string, from: number, to: number): ReadonlyArray<Kept> =>
    Option.match(Option.fromUndefinedOr(kept.get(account)), { onNone: () => [], onSome: (each) => each.slice(firstAfter(each, from), firstAfter(each, to)) })
  return Arr.zip(sorted, Arr.drop(sorted, 1)).flatMap(([first, second]) =>
    Option.toArray(
      Option.map(Option.liftPredicate(pointsOf(second) - pointsOf(first), (rise) => samePeriod(first, second) && rise > -FALL_POINTS), (rise) => ({
        account: first.account,
        from: first.at,
        to: second.at,
        rise: Math.max(rise, 0),
        tokens: sumByFamily(between(first.account, first.at, second.at)),
      })),
    ),
  )
}

// ── The rate, and how it is learned ──

/** One kind's rate: points per million tokens, with its range (the fit's 95% interval; 0 to infinity while the rows give none). */
export interface KindRate {
  readonly rate: number
  readonly low: number
  readonly high: number
}

/**
 * A family's rate on one window, by token kind, and how it is known:
 * `declared` from the provider's allowance alone; `scale` when the rows fitted
 * one scale for the family and the kinds keep the prior's ratios (the
 * provider's API price ratios); `kinds` when the rows identified the kinds in
 * `free`, each then with a rate of its own while the rest keep the ratios.
 */
export interface FamilyRate {
  readonly family: string
  readonly regime: "declared" | "scale" | "kinds"
  readonly free: ReadonlyArray<TokenKind>
  /** The intervals the family had tokens in. */
  readonly rows: number
  readonly rates: Readonly<Record<TokenKind, KindRate>>
}

/** What learning gives: each family's rate, and the intervals whose rise the tokens could not explain. */
export interface Learned {
  readonly rates: ReadonlyArray<FamilyRate>
  readonly unseen: ReadonlyArray<Interval>
}

/** The prior: each kind's price over the input price (input is 1). A family with no price row weighs every kind as input. */
export const ratiosOf = (price: Option.Option<Price>): Readonly<Record<TokenKind, number>> =>
  Option.match(Option.filter(price, (row) => row[0] > 0), {
    onNone: () => ({ input: 1, cacheWrite: 1, cacheRead: 1, output: 1 }),
    onSome: (row) => ({ input: 1, cacheWrite: row[1] / row[0], cacheRead: row[2] / row[0], output: row[3] / row[0] }),
  })

/** The prior of a family among providers: the ratios of the first price row of that family. */
export const priorOf = (providers: ReadonlyArray<Provider>, family: string): Readonly<Record<TokenKind, number>> =>
  ratiosOf(Option.flatMap(Arr.findFirst(providers.flatMap((provider) => Option.toArray(Option.fromUndefinedOr(provider.models)).flatMap((models) => Object.keys(models.prices))), (id) => familyOf(providers, id) === family), (id) => priceOf(providers, modelId(id))))

const mtok = (tokens: Tokens, kind: TokenKind): number => tokens[kind] / MTOK
const tokensIn = (row: Interval, family: string): Tokens => Option.getOrElse(Option.fromUndefinedOr(row.tokens[family]), () => NO_TOKENS)
const dot = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): number => left.reduce((sum, value, index) => sum + value * Option.getOrElse(Option.fromUndefinedOr(right[index]), () => 0), 0)

interface Column {
  readonly family: string
  /** The kinds the column stands for: one freed kind, or every kind of the family still tied to the prior. */
  readonly kinds: ReadonlyArray<TokenKind>
  readonly values: ReadonlyArray<number>
}

type Prior = (family: string) => Readonly<Record<TokenKind, number>>

/**
 * What a learning counts of its own work, for its laws: each fit of the rows
 * left (`refit`, one a step), each least-squares solve (two a fit: the
 * families' scales, then with the freed kinds), each time a solve builds its
 * normal equations, and each row's value in a column (a family and the kinds
 * it stands for) as it is worked out.
 */
export interface FitProbe {
  readonly refit: () => void
  readonly solve: () => void
  readonly built: () => void
  readonly value: (row: Interval, column: string) => void
}

export const NO_PROBE: FitProbe = { refit: () => {}, solve: () => {}, built: () => {}, value: () => {} }

/** One learning's prior and column values: each worked out once, however many times the rows are refitted. */
interface Context {
  readonly prior: Prior
  readonly probe: FitProbe
  /** The rows' values in the column of `family`'s `kinds` at the prior's ratios. */
  readonly column: (rows: ReadonlyArray<Interval>, family: string, kinds: ReadonlyArray<TokenKind>) => ReadonlyArray<number>
}

const contextOf = (given: Prior, probe: FitProbe): Context => {
  const priors = new Map<string, Readonly<Record<TokenKind, number>>>()
  const prior: Prior = (family) =>
    Option.getOrElse(Option.fromUndefinedOr(priors.get(family)), () => {
      const found = given(family)
      priors.set(family, found)
      return found
    })
  const columns = new Map<string, Map<Interval, number>>()
  const column = (rows: ReadonlyArray<Interval>, family: string, kinds: ReadonlyArray<TokenKind>): ReadonlyArray<number> => {
    const key = `${family}\u0000${kinds.join(",")}`
    const known = Option.getOrElse(Option.fromUndefinedOr(columns.get(key)), () => {
      const made = new Map<Interval, number>()
      columns.set(key, made)
      return made
    })
    const weights = prior(family)
    const work = (row: Interval): number => {
      probe.value(row, key)
      const found = kinds.reduce((sum, kind) => sum + weights[kind] * mtok(tokensIn(row, family), kind), 0)
      known.set(row, found)
      return found
    }
    // Read once a row each fit, so no Option is made for it.
    return rows.map((row) => known.get(row) ?? work(row))
  }
  return { prior, probe, column }
}

const tied = (rows: ReadonlyArray<Interval>, context: Context, family: string, kinds: ReadonlyArray<TokenKind>): ReadonlyArray<number> => context.column(rows, family, kinds)

/** How many points the part of a kind's tokens that the family's other tokens cannot stand for would move the meter, at the scale the rows fitted. */
const signal = (rows: ReadonlyArray<Interval>, context: Context, family: string, kind: TokenKind, scale: number): number => {
  const own = tied(rows, context, family, [kind])
  const rest = tied(rows, context, family, TOKEN_KINDS.filter((each) => each !== kind))
  const [ownSquare, restSquare] = [dot(own, own), dot(rest, rest)]
  const apart = Option.match(Option.liftPredicate(restSquare, (square) => square > 0), { onNone: () => ownSquare, onSome: (square) => ownSquare - dot(own, rest) ** 2 / square })
  return scale * Math.sqrt(Math.max(apart, 0))
}

const fit = (rows: ReadonlyArray<Interval>, columns: ReadonlyArray<Column>, probe: FitProbe) => {
  probe.solve()
  return nnls(rows.map((row, at) => ({ y: row.rise, x: columns.map((column) => Option.getOrElse(Option.fromUndefinedOr(column.values[at]), () => 0)) })), columns.length, probe.built)
}

const rangeOf = (fitted: { readonly rate: number; readonly low?: number; readonly high?: number }, weight: number): KindRate => ({
  rate: fitted.rate * weight,
  low: Option.getOrElse(Option.fromUndefinedOr(fitted.low), () => 0) * weight,
  high: Option.getOrElse(Option.fromUndefinedOr(fitted.high), () => Number.POSITIVE_INFINITY) * weight,
})

const NO_RATE: KindRate = { rate: 0, low: 0, high: 0 }

const fitted = (rows: ReadonlyArray<Interval>, context: Context): ReadonlyArray<FamilyRate> => {
  const prior = context.prior
  const families = Arr.sort(Arr.dedupe(rows.flatMap((row) => Object.keys(row.tokens))), Order.String)
  const scales = families.map((family): Column => ({ family, kinds: TOKEN_KINDS, values: tied(rows, context, family, TOKEN_KINDS) }))
  const first = fit(rows, scales, context.probe)
  const scaleOf = (family: string) => Option.getOrElse(Option.map(Option.fromUndefinedOr(first[families.indexOf(family)]), (each) => each.rate), () => 0)
  const candidates = families.flatMap((family) =>
    TOKEN_KINDS.flatMap((kind) =>
      Option.toArray(
        Option.liftPredicate(
          { family, kind, signal: signal(rows, context, family, kind, scaleOf(family)) },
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
      return Option.toArray(Option.liftPredicate({ family, kinds, values: tied(rows, context, family, kinds) }, (column) => column.kinds.length > 0))
    }),
    ...freed.map((each): Column => ({ family: each.family, kinds: [each.kind], values: rows.map((row) => mtok(tokensIn(row, each.family), each.kind)) })),
  ]
  const second = fit(rows, columns, context.probe)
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
export const explained = (rates: ReadonlyArray<FamilyRate>, tokens: Readonly<Record<string, Tokens>>, bound: "rate" | "low" | "high" = "rate"): number =>
  Object.entries(tokens).reduce(
    (sum, [family, counted]) =>
      sum + Option.match(Arr.findFirst(rates, (each) => each.family === family), { onNone: () => 0, onSome: (found) => TOKEN_KINDS.filter((kind) => counted[kind] > 0).reduce((part, kind) => part + found.rates[kind][bound] * mtok(counted, kind), 0) }),
    0,
  )

/** A learning under way: the rows still fitted, and the intervals marked so far, in the order they were marked. */
export interface Trimming {
  readonly rows: ReadonlyArray<Interval>
  readonly unseen: ReadonlyArray<Interval>
}

/** One step of a learning: what the rows learn, or, when the worst row holds unseen spend, the rows without it, to fit again. */
export type Step = Data.TaggedEnum<{ Learned: { readonly learned: Learned }; Again: { readonly trimming: Trimming } }>
export const Step = Data.taggedEnum<Step>()

/** A learning: where it starts, and its one step. */
export interface Learning {
  readonly start: Trimming
  readonly step: (state: Trimming) => Step
}

const trim = (state: Trimming, context: Context): Step => {
  context.probe.refit()
  const rates = fitted(state.rows, context)
  const overs = Arr.sort(state.rows.map((row) => ({ row, over: row.rise - explained(rates, row.tokens) })), Order.flip(Order.mapInput(Order.Number, (each: { readonly over: number }) => each.over)))
  const spread = Math.sqrt(Arr.drop(overs, 1).reduce((sum, each) => sum + each.over ** 2, 0) / Math.max(overs.length - 1, 1))
  return Option.match(Option.filter(Arr.head(overs), (each) => each.over > Math.max(UNSEEN_POINTS, UNSEEN_SPREAD * spread) && state.rows.length > UNSEEN_ROWS), {
    onNone: () => Step.Learned({ learned: { rates, unseen: state.unseen } }),
    onSome: (each) => Step.Again({ trimming: { rows: state.rows.filter((row) => row !== each.row), unseen: [...state.unseen, each.row] } }),
  })
}

/**
 * A span of an account's time in which another host sent on it without
 * telling its tokens by kind (a peer whose report has only its sums: an older
 * version, or one not yet updated). What was spent in it cannot be counted.
 */
export interface Blind {
  readonly account: AccountId
  readonly from: number
  readonly to: number
}

const blinded = (row: Interval, blind: ReadonlyArray<Blind>): boolean => blind.some((span) => span.account === row.account && span.from < row.to && span.to > row.from)

const rowOrder = Order.combine(Order.mapInput(Order.String, (row: Interval) => row.account), Order.mapInput(Order.Number, (row: Interval) => row.from))

/**
 * Learn a window's rates from its intervals, of every account of a provider.
 *
 * Every rise carries the same error (two whole-point readings: up to QUANTUM),
 * whatever the interval's length, so the rows are weighed equally in points
 * and a reading more only splits a row in two that sum to it. Four kinds are
 * four unknowns a family, more than a few rows can tell: while a kind is not
 * identified, the family's kinds keep the prior's ratios and the rows fit one
 * scale (`scale`); a kind is freed, largest first, when it has tokens in
 * FREE_ROWS intervals and the part of them the family's other tokens cannot
 * stand for would move the meter by FREE_POINTS (`kinds`). So a wrong prior
 * only matters while rows are few, and never for the traffic's own mix.
 *
 * An interval whose rise is UNSEEN_POINTS above what its tokens explain, and
 * UNSEEN_SPREAD times the other intervals' misses, holds spend the pool did
 * not see (another harness on the account): it is marked and left out, worst
 * first, so it never moves a rate. Rows with no tokens of
 * any family and a rise are such intervals too, and so is every interval that
 * touches a `blind` span, whatever its rise: marked, never fitted. The answer
 * depends on the set of intervals alone, never on their order.
 */
export const learn = (intervals: ReadonlyArray<Interval>, given: Prior, blind: ReadonlyArray<Blind> = [], probe: FitProbe = NO_PROBE): Learned => {
  const { start, step } = learning(intervals, given, blind, probe)
  const at = { step: step(start) }
  while (at.step._tag === "Again") at.step = step(at.step.trimming)
  return at.step.learned
}

/**
 * `learn` one fit at a time, for a caller that lets other work run between
 * two fits: `start`, then `step` until it has `Learned`. Each step is one
 * fit of the rows left (and its refit with the freed kinds); a family's prior
 * and a row's column values are worked out once for the whole learning.
 */
export const learning = (intervals: ReadonlyArray<Interval>, given: Prior, blind: ReadonlyArray<Blind> = [], probe: FitProbe = NO_PROBE): Learning => {
  const context = contextOf(given, probe)
  const rows = Arr.sort(intervals, rowOrder)
  const dark = rows.filter((row) => blinded(row, blind))
  const seen = rows.filter((row) => !blinded(row, blind))
  const idle = seen.filter((row) => Object.keys(row.tokens).length === 0 && row.rise > UNSEEN_POINTS)
  return { start: { rows: seen.filter((row) => Object.keys(row.tokens).length > 0), unseen: [...dark, ...idle] }, step: (state) => trim(state, context) }
}

/** A family's rate from a declared allowance alone: the window's 100 points over its millions of input-equivalent tokens, each kind by the prior's ratio. Exact by declaration. */
export const declared = (family: string, mtokAllowed: number, prior: Readonly<Record<TokenKind, number>>): FamilyRate => {
  const of = (kind: TokenKind): KindRate => ({ rate: (100 / mtokAllowed) * prior[kind], low: (100 / mtokAllowed) * prior[kind], high: (100 / mtokAllowed) * prior[kind] })
  return { family, regime: "declared", free: [], rows: 0, rates: { input: of("input"), cacheWrite: of("cacheWrite"), cacheRead: of("cacheRead"), output: of("output") } }
}

// ── The estimate ──

/** How old a window's last reading may be before its estimate is no evidence: a seventh of the window, a quarter hour at least, a day when the provider states no length. */
export const maxAgeOf = (span: Span): number =>
  Match.valueTags(span, {
    Rolling: ({ minutes }) => Math.max(15 * MINUTE, (minutes * MINUTE) / 7),
    Month: () => 4 * 24 * HOUR,
    Unstated: () => 24 * HOUR,
  })

/** Why an account's window has no usable estimate. */
export const HeldWhy = Schema.Literals(["unread", "stale", "wide", "no-rate"])
export type HeldWhy = typeof HeldWhy.Type

const Points = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * Where an account's window stands now. `Paced`: the estimate, in points: the
 * last reading plus what the tokens since are worth, with its range, the
 * reading's age and how the rate is known. `Held`: there is no usable
 * estimate, and `way` says what ends the hold. A window is never unpaced, and
 * an unread or stale one is never read as empty.
 */
export const Standing = Schema.TaggedUnion({
  Paced: { used: Points, low: Points, high: Points, age: Points, tokens: Points, regime: Schema.Literals(["measured", "declared", "scale", "kinds"]) },
  Held: { why: HeldWhy, way: Schema.NonEmptyString, low: Schema.optionalKey(Points) },
})
export type Standing = typeof Standing.Type

const minutes = (ms: number) => `${Math.round(ms / MINUTE)} min`

/**
 * An account's window now.
 *
 * With a meter (`last` is its newest reading, none when it was never read):
 * the reading, plus the worth of the spends after it. A reading replaces the
 * estimate: only spends after its own time count. Once the window's reset has
 * passed, the window was empty at the reset and the spends after that count.
 * It is never below the reading within the reading's period.
 *
 * With no meter (`metered` false: a declared allowance): the worth of the
 * spends of the last `span`, from nothing.
 *
 * Held when it was never read, when the reading is older than `maxAgeOf`,
 * when a family was sent with no rate, or when the range is wider than
 * WIDE_POINTS; each names the way out, which is always a usage read the pool
 * makes itself (and a sign-in when the read says so) or a declared allowance.
 */
export const standing = (input: {
  readonly span: Span
  readonly metered: boolean
  readonly last: Option.Option<UsageRecord>
  /** The account's spends, any order; those outside what counts are ignored. */
  readonly spends: ReadonlyArray<Spend>
  readonly rates: ReadonlyArray<FamilyRate>
  readonly now: number
}): Standing => {
  const held = (why: HeldWhy, way: string, low?: number): Standing => Standing.cases.Held.make({ why, way, ...Option.match(Option.fromUndefinedOr(low), { onNone: () => ({}), onSome: (floor) => ({ low: floor }) }) })
  const rollingFrom = Match.valueTags(input.span, { Rolling: ({ minutes: length }) => input.now - length * MINUTE, Month: () => input.now - 30 * 24 * HOUR, Unstated: () => Number.NEGATIVE_INFINITY })
  const base = Option.match(Option.liftPredicate(input.last, () => input.metered), {
    onNone: () => Option.liftPredicate({ points: 0, at: rollingFrom, measured: false }, () => !input.metered),
    onSome: (last) =>
      Option.map(last, (reading) =>
        Option.match(Option.filter(Option.fromUndefinedOr(reading.reading.resetsAt), (resetsAt) => input.now >= resetsAt), {
          onNone: () => ({ points: pointsOf(reading), at: reading.at, measured: true }),
          onSome: (resetsAt) => ({ points: 0, at: resetsAt, measured: true }),
        }),
      ),
  })
  if (Option.isNone(base)) return held("unread", "its usage was never read: the pool reads it at its next usage read, and says so if the account must sign in first")
  const since = input.spends.filter((spend) => spend.at > base.value.at && spend.at <= input.now)
  const tokens = sumByFamily(since)
  const age = Option.getOrElse(Option.liftPredicate(input.now - base.value.at, () => base.value.measured), () => 0)
  const unrated = Object.keys(tokens).filter((family) => !input.rates.some((rate) => rate.family === family))
  const low = base.value.points + explained(input.rates, tokens, "low")
  if (age > maxAgeOf(input.span)) return held("stale", `its last usage reading is ${minutes(age)} old (more than ${minutes(maxAgeOf(input.span))}): the pool reads it again at its next usage read`, low)
  if (unrated.length > 0) return held("no-rate", `no rate is known for ${unrated.join(", ")} yet: the next usage read gives its first row, or declare its allowance`, low)
  const [used, high] = [base.value.points + explained(input.rates, tokens), base.value.points + explained(input.rates, tokens, "high")]
  if (!(high - low <= WIDE_POINTS)) return held("wide", `its usage is only known to lie above ${Math.round(low)} points: the pool reads it again at its next usage read`, low)
  const count = since.reduce((sum, spend) => sum + TOKEN_KINDS.reduce((part, kind) => part + spend.tokens[kind], 0), 0)
  const regimes = Object.keys(tokens).flatMap((family) => Option.toArray(Option.map(Arr.findFirst(input.rates, (rate) => rate.family === family), (rate) => rate.regime)))
  const regime = Option.getOrElse(Arr.findFirst(["declared", "scale", "kinds"] as const, (each) => regimes.includes(each)), () => "measured" as const)
  return Standing.cases.Paced.make({ used, low, high, age, tokens: count, regime })
}

/** What one start of `tokens` is worth in points, at the rates' upper bound: none while a family has no rate or its bound is not yet finite. */
export const startOf = (rates: ReadonlyArray<FamilyRate>, tokens: Readonly<Record<string, Tokens>>): Option.Option<number> =>
  Option.filter(
    Option.liftPredicate(explained(rates, tokens, "high"), () => Object.keys(tokens).every((family) => rates.some((rate) => rate.family === family))),
    (points) => Number.isFinite(points) && points > 0,
  )

/**
 * How many starts an account's window admits now: a function of where it
 * stands, the pace line (the points it may have used by now) and what one
 * start is worth (`startOf`). A held window admits none; a paced one as many
 * as fit under the line above the estimate's upper bound.
 *
 * While a start's worth is not known there is nothing to divide by. The
 * owner's ruling for that whole time (q341: "allows up to 4 before we have
 * the rate") is a count, declared in the provider's data
 * (`Admission.unrated`) and read here and nowhere else: under its line the
 * window admits that many at once, and it goes on admitting them between
 * reads, when the tokens of the first starts have it held for want of a rate
 * or for a range too wide to pace by, as long as its floor (what it is known
 * to have used at least) is under the line. That overrides "no pace with no
 * bound" for that time alone, and the bound is the count: at most that many
 * run at once, and only until the first rate gives a start a worth. Where the
 * data says nothing, or no provider is given: one at a time when paced, none
 * when held, as it was.
 *
 * The count reaches nothing else: a window never read or stale admits none,
 * so does one at or over its line, and a known worth gives what fits.
 */
export const widthOf = (stands: Standing, line: number, start: Option.Option<number>, provider: Option.Option<Provider> = Option.none()): number => {
  const unrated = Option.flatMap(provider, (data) => Option.fromUndefinedOr(data.admission.unrated))
  return Match.valueTags(stands, {
    Held: ({ why, low }) =>
      Option.getOrElse(
        Option.filter(unrated, () => Option.isNone(start) && (why === "no-rate" || why === "wide") && Option.exists(Option.fromUndefinedOr(low), (floor) => floor < line)),
        () => 0,
      ),
    Paced: ({ high }) =>
      Option.match(start, {
        onNone: () => Option.match(Option.liftPredicate(high, (used) => used < line), { onNone: () => 0, onSome: () => Option.getOrElse(unrated, () => 1) }),
        onSome: (cost) => Math.max(Math.floor((line - high) / cost), 0),
      }),
  })
}

// ── One account's window from the two stores ──

/** The window's declared allowance, in millions of input-equivalent tokens, when the provider's data states one. */
export const allowanceOf = (provider: Provider, window: string): Option.Option<number> =>
  Option.map(
    Arr.findFirst(Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(provider.models), (models) => Option.fromUndefinedOr(models.allowance)), () => []), (each) => each.window === window),
    (each) => each.mtok,
  )

/**
 * The rates a provider's window is estimated by: each family's learned rate,
 * and for a family the rows have none for, the declared one when the
 * provider's data states the window's allowance. A window the provider gives
 * no meter for has only declared rates.
 */
export const ratesOf = (providers: ReadonlyArray<Provider>, provider: Provider, window: string, learned: Learned, families: ReadonlyArray<string>): ReadonlyArray<FamilyRate> => {
  const metered = provider.windows.some((key) => key === window)
  const kept = learned.rates.filter(() => metered)
  return [
    ...kept,
    ...Arr.dedupe(families)
      .filter((family) => !kept.some((rate) => rate.family === family))
      .flatMap((family) => Option.toArray(Option.map(allowanceOf(provider, window), (allowed) => declared(family, allowed, priorOf(providers, family))))),
  ]
}
