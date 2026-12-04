// Spending every account's week, as generated pools on a virtual clock: 2 to
// 8 accounts with staggered weekly resets and any starting usage, a steady
// demand the pool can serve, and short holds now and then. Each request is
// admitted by the pace's weekly rule (weekly-pace.ts `weeklyPace`: only an
// account at or under its even line takes it) on accounts not held and under
// the week's hold line (pace.ts `eligibleFor`), and placed by the pool's own
// ranking (accounts.ts `rank`) over the readings and steps the pool keeps.
// No provider is asked: the model's week is the reading, read fresh.
//
// The demand is steady and never below the pool's own weekly rate; it is
// raised until a scheduler serving the soonest reset first could have filled
// every week that resets inside the run (the sum of what each still needs up
// to each reset fits in the demand up to it), so every such week could end at
// the pool's 99%. A week in which its account was held at any time is not
// counted: the hold, not the demand, decided it.
import { describe, expect, test } from "bun:test"
import { Array as Arr, DateTime, Option, Order } from "effect"
import { empty } from "./account-pool.ts"
import { DEFAULT_RULES, rank, type Step } from "./accounts.ts"
import type { Hold } from "./hold.ts"
import type { QuotaReading } from "./quota.ts"
import { lineOf, TARGET, WEEK, weeklyPace } from "./weekly-pace.ts"
import { fromUsage } from "./go/meters.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const START = Date.parse("2026-11-16T12:00:00Z")
const TICK = 30 * MINUTE
const RUN = 3 * WEEK
/** One request's share of its account's week. */
const COST = 0.005
/** A week that resets inside the run ends within this of the pool's 99%: at 97% or more. */
const MARGIN = 0.02
const SEEDS = 60
/** The pools one test runs. */
const GROUP = 3
/**
 * Steps are kept per account and day, so the ranking reads a ledger of the pool's size, not one per request:
 * an account's load in the window is the same sum at any bucket, and with 6-hour ones the ranking (its
 * ledger scans most of it) was 29% of the run, 18% with days (a workbox profile).
 */
const BUCKET = 24 * HOUR

/** A seeded generator: the same seed, the same sequence. */
const generator = (seed: number) => {
  let state = Math.max((seed * 2654435761) >>> 0, 1)
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
}

interface Account {
  readonly name: string
  used: number
  resetAt: number
  heldUntil: number
  /** Whether a hold fell in the week now running. */
  heldThisWeek: boolean
}

interface Reset {
  readonly name: string
  readonly used: number
  readonly held: boolean
}

interface Outcome {
  readonly resets: ReadonlyArray<Reset>
  /** Each placement the pool's own rules would not have allowed, described. */
  readonly breaches: ReadonlyArray<string>
}

/** The pool of `seed`: its accounts in pool order, and its demand per ms in shares of a week. */
const generate = (seed: number) => {
  const random = generator(seed)
  const n = 2 + Math.floor(random() * 7)
  const order = Arr.sort(
    Arr.map(Arr.range(0, n - 1), (slot) => ({ slot, key: random() })),
    Order.mapInput(Order.Number, (entry: { readonly key: number }) => entry.key),
  )
  const accounts: Array<Account> = order.map(({ slot }, index) => ({
    name: `acct-${index}`,
    used: random(),
    resetAt: START + Math.max(HOUR, ((slot + 0.2 + 0.6 * random()) / n) * WEEK),
    heldUntil: 0,
    heldThisWeek: false,
  }))
  const needs = Arr.sort(
    accounts.flatMap((account) =>
      Arr.filter(Arr.range(0, 3), (week) => account.resetAt + week * WEEK <= START + RUN).map((week) => ({
        at: account.resetAt + week * WEEK,
        // The first week still needs what its starting usage leaves; every later one a whole week.
        need: Math.max(0, TARGET - Math.min(1, account.used) * Number(week === 0)),
      })),
    ),
    Order.mapInput(Order.Number, (entry: { readonly at: number }) => entry.at),
  )
  const feasible = needs.reduce(
    (acc, { at, need }) => ({ sum: acc.sum + need, rate: Math.max(acc.rate, (acc.sum + need) / (at - START)) }),
    { sum: 0, rate: (n * TARGET) / WEEK },
  )
  return { accounts, demand: feasible.rate * 1.15, random }
}

/**
 * OpenCode Go's one key: its week resets Monday 00:00 UTC, any starting usage, and its reading is the Go usage
 * endpoint's answer read as the pool reads it (go-meters.ts `fromUsage`), its month far from binding.
 */
const generateGo = (seed: number) => {
  const random = generator(seed)
  const monday = Date.parse("2026-11-23T00:00:00Z")
  const accounts: Array<Account> = [{ name: "cred_go", used: random() * 0.6, resetAt: monday, heldUntil: 0, heldThisWeek: false }]
  return { accounts, demand: ((TARGET * 1.15) / WEEK) * 1.15, random }
}

/** A meter as the endpoint answers it: whole percent used, its reset as an ISO time; past 100% it reads as limited. */
const goMeter = (used: number, resetAt: number) => ({ status: "ok", percent: Math.round(used * 100), resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetAt)) })

/** A Go account's reading as the pool reads it: the endpoint's answer through the Go meters' reading (go-meters.ts). */
const goReading = (account: Account, now: number): QuotaReading =>
  Option.getOrThrow(fromUsage({ usage: {
    rolling: goMeter(0.1, now + 2 * HOUR),
    weekly: goMeter(account.used, account.resetAt),
    monthly: goMeter(0.01, now + 40 * 24 * HOUR),
  } }, now))

const plainReading = (account: Account, now: number): QuotaReading => ({ at: now, windows: [{ name: "7d", utilization: account.used, resetAt: account.resetAt }] })

/** Runs the pool of `seed` for three weeks and answers every reset inside it and every breach of the pool's rules. */
const simulate = (seed: number, pool = generate, read = plainReading): Outcome => {
  const { accounts, demand, random } = pool(seed)
  const resets: Array<Reset> = []
  const breaches: Array<string> = []
  const steps = new Map<string, Step>()
  let backlog = 0
  let sessions = 0
  for (let now = START; now < START + RUN; now += TICK) {
    for (const account of accounts) {
      if (account.resetAt <= now) {
        resets.push({ name: account.name, used: account.used, held: account.heldThisWeek })
        account.used = 0
        account.resetAt += WEEK
        account.heldThisWeek = account.heldUntil > now
      }
      if (random() < 0.004) {
        account.heldUntil = now + HOUR + Math.floor(random() * 2) * HOUR
        account.heldThisWeek = true
      }
    }
    for (const [key, step] of steps) if (now - step.at >= WEEK) steps.delete(key)
    // Work the pool cannot take waits; no more than a tick's and a request's worth of it.
    backlog = Math.min(backlog + demand * TICK, demand * TICK + COST)
    const serve = (): boolean => {
      // No work waiting, no pace to read: the pace (its retry search half of it) is half this run's time.
      if (backlog < COST) return false
      const open = accounts.filter((account) => account.heldUntil <= now && account.used < TARGET)
      const pace = weeklyPace(open.map((account) => ({ credentialID: account.name, used: account.used, resetAt: account.resetAt })), now, COST)
      if (!pace.ordinary) return false
      const readings: Record<string, QuotaReading> = Object.fromEntries(
        accounts.map((account) => [account.name, read(account, now)]),
      )
      const holds: Record<string, Hold> = Object.fromEntries(
        accounts.filter((account) => account.heldUntil > now).map((account) => [account.name, { kind: "rate-limit", until: account.heldUntil, at: now }]),
      )
      sessions += 1
      const session = `run-${sessions}`
      const choice = Arr.head(rank({ ...empty, credentials: accounts.map((account) => account.name), readings, holds, steps: [...steps.values()] }, session, now, DEFAULT_RULES, session, pace.eligible))
      const account = Option.flatMap(choice, (name) => Arr.findFirst(accounts, (each) => each.name === name))
      if (Option.isNone(account)) return false
      const chosen = account.value
      const line = lineOf(chosen.resetAt, now)
      if (chosen.heldUntil > now) breaches.push(`${chosen.name} took a request while held at ${now}`)
      if (!pace.eligible.includes(chosen.name)) breaches.push(`${chosen.name} took a request the pace did not admit on it at ${now}`)
      if (chosen.used > line + 1e-9) breaches.push(`${chosen.name} took a request past its line (${chosen.used} > ${line}) at ${now}`)
      if (chosen.used >= TARGET) breaches.push(`${chosen.name} took a request at its week's hold line at ${now}`)
      chosen.used += COST
      backlog -= COST
      const key = `${chosen.name}/${Math.floor((now - START) / BUCKET)}`
      const step = Option.getOrElse(Option.fromUndefinedOr(steps.get(key)), () => ({ at: now, sessionID: key, credentialID: chosen.name, cost: 0 }))
      steps.set(key, { ...step, cost: step.cost + COST * 100 })
      return true
    }
    while (serve()) continue
  }
  return { resets, breaches }
}

/** The share of the week left unused at each counted reset, summed over the generated pools, and how many resets it is over. */
const unusedAtReset = (outcomes: ReadonlyArray<Outcome>) => {
  const counted = outcomes.flatMap((outcome) => outcome.resets.filter((reset) => !reset.held))
  return { resets: counted.length, unused: counted.reduce((sum, reset) => sum + Math.max(0, TARGET - reset.used), 0) }
}

describe("spending every account's week at an even pace", () => {
  // The pools go GROUP to a test: on the workbox (16 cores, under load) all 60 in one took 19 to 21 s,
  // past bun's 5 s per test. Each group keeps the same law; the resets they count are summed below
  // (bun runs a file's tests in order).
  const counted: Array<number> = []
  for (const seeds of Arr.chunksOf(Arr.range(1, SEEDS), GROUP)) {
    test(`in generated pools of 2 to 8 accounts (seeds ${seeds[0]} to ${seeds[seeds.length - 1]}) with staggered resets and any starting usage, under a steady demand the pool can serve, every week that resets in the run ends within ${MARGIN * 100} points of the pool's 99%, and no request goes to a held account, past its even line or past its week's hold line`, () => {
      const outcomes = Arr.map(seeds, (seed) => ({ seed, outcome: simulate(seed) }))
      expect(outcomes.flatMap(({ seed, outcome }) => outcome.breaches.map((breach) => `seed ${seed}: ${breach}`))).toEqual([])
      const short = outcomes.flatMap(({ seed, outcome }) =>
        outcome.resets.filter((reset) => !reset.held && reset.used < TARGET - MARGIN).map((reset) => `seed ${seed}: ${reset.name} reset at ${(reset.used * 100).toFixed(1)}%`),
      )
      expect(short).toEqual([])
      counted.push(unusedAtReset(outcomes.map(({ outcome }) => outcome)).resets)
    })
  }
  test(`the ${SEEDS} generated pools count more than ${SEEDS * 4} resets`, () => {
    expect(counted.length).toBe(Math.ceil(SEEDS / GROUP))
    expect(counted.reduce((sum, resets) => sum + resets, 0)).toBeGreaterThan(SEEDS * 4)
  })
})

describe("spending OpenCode Go's week at the same even pace", () => {
  test("its one key, read through the Go source, ends every week that resets in the run within 2 points of 99%, never past its line or held", () => {
    const outcomes = Arr.map(Arr.range(1, 6), (seed) => ({ seed, outcome: simulate(seed, generateGo, goReading) }))
    expect(outcomes.flatMap(({ seed, outcome }) => outcome.breaches.map((breach) => `seed ${seed}: ${breach}`))).toEqual([])
    const counted = outcomes.flatMap(({ outcome }) => outcome.resets.filter((reset) => !reset.held))
    expect(counted.length).toBeGreaterThan(6)
    expect(counted.filter((reset) => reset.used < TARGET - MARGIN)).toEqual([])
  })
})
