// What a token is worth, as pure laws: the rows are the intervals between
// consecutive readings, the rate is learned from them by token kind, and an
// account's window is the last reading plus what the tokens since are worth,
// or a hold that names its way out. The Layer's laws (laws.ts worthLaws) run
// the same model through the stores in every arrival order.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { AccountId, type Provider, ProviderId, rolling, TOKEN_KINDS, type TokenKind, type Tokens, type UsageRecord } from "./domain.ts"
import { CHEAP_READS, PRICED, shuffled, T0, UNMETERED, worldOf, WORTH_FAMILY, WORTH_PROVIDER, WORTH_SPAN, WORTH_WINDOW, worthOf } from "./laws.ts"
import { allowanceOf, declared, explained, type FamilyRate, FREE_ROWS, type Interval, intervalsOf, kindsOf, learn, maxAgeOf, NO_TOKENS, plus, pointsOf, priorOf, ratesOf, ratiosOf, reported, type Spend, spendOf, standing, startOf, UNSEEN_ROWS, WIDE_POINTS, widthOf } from "./worth.ts"

const HOUR = 3_600_000
const PERIOD = 12 * HOUR
const prior = (family: string) => priorOf([WORTH_PROVIDER], family)
const sum = (rows: ReadonlyArray<Interval>): Tokens => rows.reduce((total, row) => plus(total, Option.getOrElse(Option.fromUndefinedOr(row.tokens[WORTH_FAMILY]), () => NO_TOKENS)), NO_TOKENS)
const rise = (rows: ReadonlyArray<Interval>) => rows.reduce((total, row) => total + row.rise, 0)
const micro = (value: number) => Math.round(value * 1e6)
const exact = worldOf({ seed: 7, periods: 2, truth: PRICED, whole: false })
const whole = worldOf({ seed: 11, periods: 3, truth: PRICED, whole: true })
const at = <T>(items: ReadonlyArray<T>, index: number): T => Option.getOrThrow(Arr.get(items, index))
/** Rates known without error: what the meter truly moves by. */
const sure = (truth: Readonly<{ [K in TokenKind]: number }>): ReadonlyArray<FamilyRate> => {
  const of = (kind: TokenKind) => ({ rate: truth[kind], low: truth[kind], high: truth[kind] })
  return [{ family: WORTH_FAMILY, regime: "kinds", free: TOKEN_KINDS, rows: 99, rates: { input: of("input"), cacheWrite: of("cacheWrite"), cacheRead: of("cacheRead"), output: of("output") } }]
}
const A = at(exact.readings, 0).account
const spend = (id: string, when: number, tokens: Partial<Tokens>, family = WORTH_FAMILY): Spend => ({ id, provider: ProviderId.make("law-provider"), account: A, family, at: when, tokens: { ...NO_TOKENS, ...tokens } })
const lastOf = (readings: ReadonlyArray<UsageRecord>) => Arr.last(readings)
const stands = (input: Partial<Parameters<typeof standing>[0]>) => standing({ span: WORTH_SPAN, metered: true, last: lastOf(exact.readings), spends: [...exact.spends, exact.tail], rates: sure(PRICED), now: exact.now, ...input })
const paced = (input: Partial<Parameters<typeof standing>[0]>) => Option.getOrThrow(Option.liftPredicate(stands(input), (each) => each._tag === "Paced"))
const held = (input: Partial<Parameters<typeof standing>[0]>) => Option.getOrThrow(Option.liftPredicate(stands(input), (each) => each._tag === "Held"))

describe("the rows are the intervals between consecutive readings", () => {
  const rows = intervalsOf(exact.readings, exact.spends)
  const first = rows.filter((row) => row.to <= T0 + PERIOD)

  test("telescoping: a period's rises sum to its last reading less its first, and its tokens to every spend between them", () => {
    expect([rows.length, first.length]).toEqual([16, 8])
    expect(micro(rise(first))).toBe(micro(pointsOf(at(exact.readings, 8)) - pointsOf(at(exact.readings, 0))))
    expect(sum(first)).toEqual(exact.spends.slice(0, 8).reduce((total, each) => plus(total, each.tokens), NO_TOKENS))
  })

  test("refinement: a reading more splits one interval in two that sum to it, and a late one re-cuts only the interval it falls in", () => {
    const late = at(exact.readings, 4)
    const before = intervalsOf(exact.readings.filter((reading) => reading !== late), exact.spends)
    const merged = Option.getOrThrow(Arr.findFirst(before, (row) => row.from < late.at && row.to > late.at))
    const halves = rows.filter((row) => row.to === late.at || row.from === late.at)
    expect([before.length, halves.length]).toEqual([15, 2])
    expect([micro(rise(halves)), sum(halves)]).toEqual([micro(merged.rise), sum([merged])])
    expect(rows.filter((row) => !halves.includes(row))).toEqual(before.filter((row) => row !== merged))
  })

  test("a pair of readings across a reset is dropped, never split: no interval spans two periods", () => {
    expect(rows.filter((row) => row.from < T0 + PERIOD && row.to >= T0 + PERIOD)).toEqual([])
    expect(rows.map((row) => row.from)).not.toContain(at(exact.readings, 8).at)
    const low = { ...at(exact.readings, 8), reading: { ...at(exact.readings, 8).reading, used: 0.1 } }
    const high = { ...at(exact.readings, 9), reading: { ...at(exact.readings, 9).reading, used: 0.3 } }
    expect(intervalsOf([low, high], exact.spends)).toEqual([])
  })

  test("a meter that fell inside a period was reset there: that pair is dropped, and the next interval starts at the fallen reading", () => {
    const fallen = exact.readings.map((reading, index): UsageRecord => Option.match(Option.liftPredicate(reading, () => index === 4), { onNone: () => reading, onSome: (each) => ({ ...each, reading: { ...each.reading, used: at(exact.readings, 3).reading.used - 0.05 } }) }))
    const cut = intervalsOf(fallen, exact.spends)
    expect([cut.length, cut.some((row) => row.to === at(fallen, 4).at), cut.some((row) => row.from === at(fallen, 4).at)]).toEqual([15, false, true])
    expect(cut.every((row) => row.rise >= 0)).toBe(true)
  })

  test("the rows depend on the readings and spends kept, never on their order, and a reading kept twice is one", () => {
    expect(intervalsOf(shuffled([...exact.readings, ...exact.readings], 5), shuffled(exact.spends, 6))).toEqual(rows)
  })

  test("a spend counts in the interval that ends at or after it, once: at a reading's own time it is before that reading", () => {
    const edge = { ...at(exact.spends, 0), at: at(exact.readings, 1).at }
    const cut = intervalsOf(exact.readings, [edge])
    expect(cut.map((row) => Object.keys(row.tokens).length).slice(0, 3)).toEqual([1, 0, 0])
  })
})

describe("the rate is learned by token kind", () => {
  const rows = intervalsOf(whole.readings, whole.spends)

  test("the prior is the provider's price ratios: a cache read weighs its price over the input price, and a family with no price row weighs every kind alike", () => {
    expect(prior(WORTH_FAMILY)).toEqual({ input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 })
    expect([prior("unpriced"), ratiosOf(Option.none())]).toEqual([{ input: 1, cacheWrite: 1, cacheRead: 1, output: 1 }, { input: 1, cacheWrite: 1, cacheRead: 1, output: 1 }])
  })

  test("exact readings give the exact rate of every kind, and explain every row", () => {
    const clean = intervalsOf(exact.readings, exact.spends)
    const learned = learn(clean, prior)
    const rate = at(learned.rates, 0)
    expect(TOKEN_KINDS.map((kind) => micro(rate.rates[kind].rate))).toEqual(TOKEN_KINDS.map((kind) => micro(PRICED[kind])))
    expect(clean.map((row) => micro(explained(learned.rates, row.tokens)))).toEqual(clean.map((row) => micro(row.rise)))
    expect(learned.unseen).toEqual([])
  })

  test("while rows are few the family has one scale and its kinds keep the prior's ratios; no kind is freed before it has rows enough", () => {
    const few = learn(Arr.take(rows, FREE_ROWS - 1), prior)
    const rate = at(few.rates, 0)
    expect([rate.regime, rate.free, rate.rows]).toEqual(["scale", [], FREE_ROWS - 1])
    expect(TOKEN_KINDS.map((kind) => micro(rate.rates[kind].rate / rate.rates.input.rate))).toEqual([1, 1.25, 0.1, 5].map(micro))
  })

  test("a mix that never changes identifies no kind, and needs none: the scale alone is right for that mix", () => {
    const steady = Arr.makeBy(12, (index): Interval => ({ account: A, from: index, to: index + 1, rise: worthOf(CHEAP_READS, { input: 1e6 * (index + 1), cacheWrite: 0, cacheRead: 90e6 * (index + 1), output: 0 }), tokens: { [WORTH_FAMILY]: { input: 1e6 * (index + 1), cacheWrite: 0, cacheRead: 90e6 * (index + 1), output: 0 } } }))
    const learned = learn(steady, prior)
    expect(learned.rates.map((rate) => [rate.regime, rate.free])).toEqual([["scale", []]])
    expect(micro(explained(learned.rates, { [WORTH_FAMILY]: { input: 2e6, cacheWrite: 0, cacheRead: 180e6, output: 0 } }))).toBe(micro(worthOf(CHEAP_READS, { input: 2e6, cacheWrite: 0, cacheRead: 180e6, output: 0 })))
  })

  test("cache reads are most of the tokens, so they are the kind freed first: with a prior wrong about them, their rate is found and its range holds the truth", () => {
    const cheap = worldOf({ seed: 23, periods: 4, truth: CHEAP_READS, whole: true })
    const rate = at(learn(intervalsOf(cheap.readings, cheap.spends), prior).rates, 0)
    expect([rate.regime, rate.free.includes("cacheRead")]).toEqual(["kinds", true])
    expect(Math.abs(rate.rates.cacheRead.rate - CHEAP_READS.cacheRead) / CHEAP_READS.cacheRead).toBeLessThan(0.3)
    expect(rate.rates.cacheRead.low <= CHEAP_READS.cacheRead && CHEAP_READS.cacheRead <= rate.rates.cacheRead.high).toBe(true)
  })

  test("learning is order-free", () => {
    expect([learn(shuffled(rows, 8), prior), learn([...rows].reverse(), prior)]).toEqual([learn(rows, prior), learn(rows, prior)])
  })

  test("an interval with spend the pool did not see is marked and left out: the rates are those of the clean rows, never lower", () => {
    const dirty = { ...at(rows, 5), rise: at(rows, 5).rise + 20 }
    const idle: Interval = { account: A, from: T0 - 2 * HOUR, to: T0 - HOUR, rise: 9, tokens: {} }
    const clean = rows.filter((row) => row !== at(rows, 5))
    const learned = learn([...Arr.take(rows, 5), dirty, ...Arr.drop(rows, 6), idle], prior)
    expect(learned.unseen).toEqual([idle, dirty])
    expect(learned.rates).toEqual(learn(clean, prior).rates)
    expect(rows.length).toBeGreaterThan(UNSEEN_ROWS)
  })

  test("an interval another host sent in without telling its tokens by kind is marked and never fitted, whatever its rise; the others learn as if it were not there", () => {
    const dark = at(rows, 3)
    const learned = learn(rows, prior, [{ account: dark.account, from: dark.from + 1, to: dark.from + 2 }, { account: AccountId.make("law-account-other"), from: 0, to: Number.MAX_SAFE_INTEGER }])
    expect(learned.unseen).toEqual([dark])
    expect(learned.rates).toEqual(learn(rows.filter((row) => row !== dark), prior).rates)
  })

  test("a declared allowance is a rate with no rows: the window's 100 points over its millions of input-equivalent tokens, each kind by the prior", () => {
    const rate = declared(WORTH_FAMILY, 1_000, prior(WORTH_FAMILY))
    expect([rate.regime, rate.rows, TOKEN_KINDS.map((kind) => micro(rate.rates[kind].rate)), rate.rates.cacheRead.low === rate.rates.cacheRead.high]).toEqual(["declared", 0, [0.1, 0.125, 0.01, 0.5].map(micro), true])
    expect([allowanceOf(WORTH_PROVIDER, UNMETERED), allowanceOf(WORTH_PROVIDER, WORTH_WINDOW)]).toEqual([Option.some(1_000), Option.none()])
    expect(ratesOf([WORTH_PROVIDER], WORTH_PROVIDER, UNMETERED, learn(rows, prior), [WORTH_FAMILY]).map((each) => each.regime)).toEqual(["declared"])
    expect(ratesOf([WORTH_PROVIDER], WORTH_PROVIDER, WORTH_WINDOW, learn(rows, prior), [WORTH_FAMILY, "unrated"]).map((each) => each.family)).toEqual([WORTH_FAMILY])
  })
})

describe("where an account's window stands", () => {
  test("with a rate that has no error and every token seen, it is the true meter", () => {
    expect([micro(paced({}).used), micro(paced({}).low), micro(paced({}).high)]).toEqual([micro(exact.meter), micro(exact.meter), micro(exact.meter)])
    expect([paced({}).age, paced({}).regime]).toEqual([(3 * HOUR) / 4, "kinds"])
  })

  test("a reading replaces the estimate: only the tokens after its own time count, so nothing is counted twice", () => {
    expect(stands({ spends: [exact.tail] })).toEqual(stands({}))
    const next = { ...at(exact.readings, 17), at: exact.now, reading: { ...at(exact.readings, 17).reading, used: 0.9 } }
    expect([paced({ last: Option.some(next) }).used, paced({ last: Option.some(next) }).regime]).toEqual([90, "measured"])
  })

  test("it is never below the last reading within the reading's period, whatever the rates", () => {
    const reading = pointsOf(Option.getOrThrow(lastOf(exact.readings)))
    for (const rates of [sure(PRICED), sure(CHEAP_READS), sure({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })])
      expect([paced({ rates }).used >= reading, paced({ rates }).low >= reading]).toEqual([true, true])
  })

  test("a tally of cache reads alone moves it by the cache-read rate, and by nothing else", () => {
    const more = spend("law-reads", exact.now - 1, { cacheRead: 40e6 })
    expect(micro(paced({ spends: [exact.tail, more] }).used - paced({}).used)).toBe(micro(40 * PRICED.cacheRead))
    expect(micro(paced({ spends: [exact.tail, more], rates: sure(CHEAP_READS) }).used - paced({ rates: sure(CHEAP_READS) }).used)).toBe(micro(40 * CHEAP_READS.cacheRead))
  })

  test("once the window's reset has passed it was empty at the reset: only the tokens since then count", () => {
    const reset = Option.getOrThrow(Option.fromUndefinedOr(Option.getOrThrow(lastOf(exact.readings)).reading.resetsAt))
    const after = spend("law-after", reset + HOUR / 2, { input: 2e6 })
    expect([micro(paced({ now: reset + HOUR, spends: [exact.tail, after] }).used), paced({ now: reset + HOUR, spends: [exact.tail, after] }).age]).toEqual([micro(2 * PRICED.input), HOUR])
    expect(held({ now: reset + 2 * HOUR, spends: [exact.tail, after] }).why).toBe("stale")
  })

  test("never read: held, and told the way out; never paced, never empty", () => {
    expect([held({ last: Option.none() }).why, held({ last: Option.none() }).way.includes("usage read"), held({ last: Option.none(), spends: [] }).why]).toEqual(["unread", true, "unread"])
  })

  test("a reading older than a seventh of its window is held for the next read, with the least the window can stand at", () => {
    const old = exact.now + maxAgeOf(WORTH_SPAN)
    expect([held({ now: old }).why, held({ now: old }).way.includes("usage read"), micro(Option.getOrElse(Option.fromUndefinedOr(held({ now: old }).low), () => 0))]).toEqual(["stale", true, micro(exact.meter)])
    expect([maxAgeOf(rolling(300)), maxAgeOf(rolling(10_080)), maxAgeOf(rolling(60))]).toEqual([(300 * 60_000) / 7, 24 * HOUR, 15 * 60_000])
  })

  test("tokens of a family with no rate, or a range too wide to be evidence, are a hold that names the way out; a fresh reading with nothing sent since needs no rate", () => {
    const loose = sure(PRICED).map((rate): FamilyRate => ({ ...rate, rates: { ...rate.rates, cacheRead: { rate: 0.05, low: 0, high: 0.05 + (2 * WIDE_POINTS) / 50 } } }))
    const unknown = sure(PRICED).map((rate): FamilyRate => ({ ...rate, rates: { ...rate.rates, cacheRead: { rate: 0.05, low: 0, high: Number.POSITIVE_INFINITY } } }))
    expect([held({ rates: [] }).why, held({ rates: [] }).way.includes("declare"), held({ rates: loose }).why, held({ rates: unknown }).why, held({ rates: unknown }).way.includes("usage read")]).toEqual(["no-rate", true, "wide", "wide", true])
    expect([paced({ rates: [], spends: [] }).regime, micro(paced({ rates: [], spends: [] }).used)]).toEqual(["measured", micro(pointsOf(Option.getOrThrow(lastOf(exact.readings))))])
  })

  test("a window with no meter is the worth of its span's tokens by the declared rate, from nothing", () => {
    const rates = [declared(WORTH_FAMILY, 1_000, prior(WORTH_FAMILY))]
    const spends = [spend("law-old", exact.now - PERIOD - 1, { input: 500e6 }), spend("law-new", exact.now - HOUR, { input: 30e6, cacheRead: 100e6 })]
    const now = standing({ span: WORTH_SPAN, metered: false, last: Option.none(), spends, rates, now: exact.now })
    expect(Option.map(Option.liftPredicate(now, (each) => each._tag === "Paced"), (each) => [micro(each.used), each.regime, each.age])).toEqual(Option.some([micro(4), "declared", 0]))
  })
})

describe("how many starts a window admits", () => {
  const line = 60
  const cost = Option.some(4)

  test("is a function of where it stands and the pace line alone: as many as fit under the line above the estimate's upper bound", () => {
    const here = paced({})
    expect(widthOf(here, line, cost)).toBe(Math.floor((line - here.high) / 4))
    expect([widthOf({ ...here, high: 59 }, line, cost), widthOf({ ...here, high: 60 }, line, cost), widthOf({ ...here, high: 99 }, line, cost), widthOf({ ...here, high: 0 }, line, cost)]).toEqual([0, 0, 0, 15])
  })

  test("a held window admits none, whatever the line", () => {
    expect([widthOf(stands({ last: Option.none() }), 100, cost), widthOf(stands({ now: exact.now + PERIOD }), 100, Option.none())]).toEqual([0, 0])
  })

  test("while a start's worth is not known, one at a time under the line: the first rows are learned from it", () => {
    const here = paced({})
    expect([widthOf({ ...here, high: 10 }, line, Option.none()), widthOf({ ...here, high: 60 }, line, Option.none()), widthOf({ ...here, high: 59.5 }, line, Option.none())]).toEqual([1, 0, 1])
    expect([startOf(sure(PRICED), { [WORTH_FAMILY]: { ...NO_TOKENS, cacheRead: 80e6 } }), startOf(sure(PRICED), { unrated: { ...NO_TOKENS, input: 1 } }), startOf([], {})]).toEqual([Option.some(4), Option.none(), Option.none()])
  })
})

describe("how many starts a window admits before a start's worth is known (the owner's ruling q341)", () => {
  const line = 60
  const cost = Option.some(4)
  const four: Option.Option<Provider> = Option.some({ ...WORTH_PROVIDER, admission: { ...WORTH_PROVIDER.admission, unrated: 4 } })
  const here = paced({})

  test("under its line, what its provider's data says for that case: four where it says four, one where it says nothing or no provider is given; at or over the line, none", () => {
    expect([10, 59.5, 60, 99, 100].map((high) => widthOf({ ...here, high }, line, Option.none(), four))).toEqual([4, 4, 0, 0, 0])
    expect([10, 59.5, 60, 99, 100].map((high) => widthOf({ ...here, high }, line, Option.none(), Option.some(WORTH_PROVIDER)))).toEqual([1, 1, 0, 0, 0])
    expect([10, 59.5, 60, 99, 100].map((high) => widthOf({ ...here, high }, line, Option.none()))).toEqual([1, 1, 0, 0, 0])
    expect(widthOf({ ...here, high: 100 }, 100, Option.none(), four)).toBe(0)
  })

  test("the room it leaves is that less what runs: with three running one more, with four none, never fewer than none", () => {
    const width = widthOf({ ...here, high: 10 }, line, Option.none(), four)
    expect([0, 3, 4, 7].map((running) => Math.max(width - running, 0))).toEqual([4, 1, 0, 0])
  })

  const unbounded = sure(PRICED).map((rate): FamilyRate => ({ ...rate, rates: { ...rate.rates, cacheRead: { rate: 0.05, low: 0, high: Number.POSITIVE_INFINITY } } }))
  const whyOf = (each: ReturnType<typeof stands>) => Option.getOrElse(Option.map(Option.liftPredicate(each, (found) => found._tag === "Held"), (found) => found.why), () => "paced")

  test("between reads it stays open: a window the first starts' tokens have held for want of a rate, or for a range too wide to pace by, still admits that many while its floor is under the line, less what runs", () => {
    const [noRate, wide] = [held({ rates: [] }), held({ rates: unbounded })]
    const floorOf = (each: typeof noRate) => Option.getOrThrow(Option.fromUndefinedOr(each.low))
    expect([noRate.why, wide.why, startOf([], { [WORTH_FAMILY]: { ...NO_TOKENS, input: 1 } }), startOf(unbounded, { [WORTH_FAMILY]: { ...NO_TOKENS, cacheRead: 1 } })]).toEqual(["no-rate", "wide", Option.none(), Option.none()])
    expect([noRate, wide].map((each) => widthOf(each, floorOf(each) + 0.5, Option.none(), four))).toEqual([4, 4])
    expect([0, 3, 4].map((running) => Math.max(widthOf(noRate, floorOf(noRate) + 0.5, Option.none(), four) - running, 0))).toEqual([4, 1, 0])
    expect([noRate, wide].flatMap((each) => [widthOf(each, floorOf(each), Option.none(), four), widthOf(each, floorOf(each) - 1, Option.none(), four)])).toEqual([0, 0, 0, 0])
  })

  test("every other hold stays a hold: a window never read or stale admits none, whatever the data says; and one held with a start's worth known admits none, as it did", () => {
    const holds = [stands({ last: Option.none() }), stands({ now: exact.now + PERIOD }), stands({ now: exact.now + PERIOD, rates: [] })]
    expect(holds.map(whyOf)).toEqual(["unread", "stale", "stale"])
    expect(holds.flatMap((each) => [widthOf(each, 100, Option.none(), four), widthOf(each, 100, cost, four)])).toEqual([0, 0, 0, 0, 0, 0])
    expect([held({ rates: [] }), held({ rates: unbounded })].map((each) => widthOf(each, 100, cost, four))).toEqual([0, 0])
  })

  test("a provider that says nothing is as it was: one at a time when paced, none on any hold", () => {
    const holds = [stands({ last: Option.none() }), stands({ now: exact.now + PERIOD }), held({ rates: [] }), held({ rates: unbounded })]
    expect(holds.flatMap((each) => [widthOf(each, 100, Option.none(), Option.some(WORTH_PROVIDER)), widthOf(each, 100, Option.none()), widthOf(each, 100, cost, Option.some(WORTH_PROVIDER))])).toEqual(holds.flatMap(() => [0, 0, 0]))
  })

  test("it bounds nothing once a start's worth is known: what fits, the same with and without it", () => {
    const fits = [0, 10, 44, 59, 60, 99].map((high) => widthOf({ ...here, high }, line, cost))
    expect([0, 10, 44, 59, 60, 99].map((high) => widthOf({ ...here, high }, line, cost, four))).toEqual(fits)
    expect(fits).toEqual([15, 12, 4, 0, 0, 0])
  })
})

describe("a stored message as a spend", () => {
  const three: Provider = { ...WORTH_PROVIDER, models: { family: { pattern: "^law-([a-z]+)", capital: false }, prices: {}, kinds: ["input", "cacheRead", "output"] } }
  const message = at(exact.messages, 0)
  const accountOf = (stored: typeof message) => Option.map(stored.login, AccountId.make)

  test("is the spend the live tally keeps of it: same id, account, family, time and tokens", () => {
    expect(spendOf([WORTH_PROVIDER], WORTH_PROVIDER, accountOf, message)).toEqual(Option.some({ id: message.id, provider: WORTH_PROVIDER.id, account: A, family: WORTH_FAMILY, at: message.at, tokens: message.tokens }))
    expect(at(exact.spends, 0).id).toBe(message.id)
  })

  test("a kind the provider does not report is 0, never guessed; a message that does not tell its account is nobody's", () => {
    expect([kindsOf(WORTH_PROVIDER), kindsOf(three)]).toEqual([TOKEN_KINDS, ["input", "cacheRead", "output"]])
    expect(reported(three, { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 })).toEqual({ input: 1, cacheWrite: 0, cacheRead: 3, output: 4 })
    expect(Option.map(spendOf([three], three, accountOf, message), (each) => each.tokens.cacheWrite)).toEqual(Option.some(0))
    expect(spendOf([WORTH_PROVIDER], WORTH_PROVIDER, () => Option.none(), message)).toEqual(Option.none())
  })
})
