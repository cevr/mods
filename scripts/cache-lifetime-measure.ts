// What Anthropic subagent sessions would have paid for their prompt cache on
// a 5-minute against an hour's lifetime, with and without keep-warm pings,
// from the cache mod's ledgers (one per host). Read-only; prints aggregates
// only: no session, login, email or id.
//
//   bun scripts/cache-lifetime-measure.ts [--days 7] --file <ledger.jsonl> [--file <ledger.jsonl>]
//
// Each pair of consecutive primary requests of a subagent session (agent
// implementor, verifier, worker or any other but the main session's) is one
// gap, with the prefix the cache held after the first (its reads and writes)
// and the new prompt the second added. Its cost over a read of the prefix:
// - no ping: a read within the lifetime, else the prefix written again;
// - keep-warm (mods/cache/keep-warm.ts, with no known resume): pings every
//   lifetime less its margin while they stay within one rewrite, then lapse;
// - and the new prompt written at the lifetime's rate (5m 1.25x, 1h 2x input).
// This unit's rule pings only a session that is idle and waits on running work;
// the ledger cannot tell a gap inside a turn (a tool call running) from one
// between turns, so keep-warm's figure is an upper bound: every gap pingable.
import { Array as Arr, Console, Effect, FileSystem, Option, Order, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { parse } from "../mods/cache/filestore/request-log.ts"
import { marginOf, pingCostUsd, pingsUntil, type Prices, rewriteCostUsd } from "../mods/cache/keep-warm.ts"
import type { LedgerLine } from "../mods/cache/request-log.ts"

const MINUTE = 60_000
const FIVE = 5 * MINUTE
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** The main session's agents; every other agent's session is a subagent's. */
const MAIN = new Set(["build", "orchestrator", "plan"])

/** USD per million tokens by model family: input and output (a read is a tenth of input, a write 1.25x or 2x). */
const RATES: ReadonlyArray<{ readonly match: RegExp; readonly input: number; readonly output: number }> = [
  { match: /opus/, input: 5, output: 25 },
  { match: /sonnet/, input: 3, output: 15 },
  { match: /haiku/, input: 1, output: 5 },
  { match: /fable|mythos/, input: 5, output: 25 },
]
const pricesOf = (model: string, lifetimeMs: number): Option.Option<Prices> =>
  Option.map(Arr.findFirst(RATES, (each) => each.match.test(model)), (rate) => ({
    input: rate.input,
    cacheRead: rate.input / 10,
    cacheWrite: rate.input * Math.max(1.25, 2 * Number(lifetimeMs >= HOUR)),
    output: rate.output,
  }))

export interface Gap {
  readonly gapMs: number
  readonly cached: number
  readonly added: number
  readonly model: string
}

/** One gap's cost, USD, on a lifetime, with keep-warm or not: the prefix read or written again, and the new prompt written. */
export const gapCost = (gap: Gap, lifetimeMs: number, keepWarm: boolean): number =>
  Option.match(pricesOf(gap.model, lifetimeMs), {
    onNone: () => 0,
    onSome: (prices) => {
      const added = (gap.added * prices.cacheWrite) / 1_000_000
      const read = (gap.cached * prices.cacheRead) / 1_000_000
      if (gap.gapMs < lifetimeMs) return read + added
      const rewrite = rewriteCostUsd(gap.cached, prices) + read
      if (!keepWarm) return rewrite + added
      // Keep-warm with no known resume: pings while they stay within one rewrite, then the lapse.
      const ping = pingCostUsd(gap.cached, prices)
      const allowed = Math.floor(rewriteCostUsd(gap.cached, prices) / ping)
      const needed = pingsUntil(0, lifetimeMs, gap.gapMs)
      if (needed <= allowed) return needed * ping + read + added
      return allowed * ping + rewrite + added
    },
  })

const BUCKETS: ReadonlyArray<readonly [string, number]> = [
  ["<1m", MINUTE], ["1-5m", FIVE], ["5-10m", 10 * MINUTE], ["10-30m", 30 * MINUTE], ["30-60m", HOUR], ["1-2h", 2 * HOUR], [">=2h", Number.POSITIVE_INFINITY],
]

const subagentPrimary = (since: number) => (line: LedgerLine): boolean =>
  line.at >= since && line.kind === "primary" && line.model.startsWith("anthropic/") && !MAIN.has(line.agent)

/** The gaps between consecutive primary requests of each Anthropic subagent session in `lines` from `since`. */
export const gapsOf = (lines: ReadonlyArray<LedgerLine>, since: number): ReadonlyArray<Gap> => {
  const bySession = Arr.groupBy(lines.filter(subagentPrimary(since)), (line) => `${line.host}\u0000${line.sessionID}`)
  return Object.values(bySession).flatMap((list) => {
    const sorted = Arr.sort(list, Order.mapInput(Order.Number, (line: LedgerLine) => line.at))
    return Arr.zip(sorted, Arr.drop(sorted, 1)).map(([before, next]) => {
      const cached = before.read + before.write
      return { gapMs: next.at - before.at, cached, added: Math.max(0, next.prompt - cached), model: next.model }
    })
  })
}

const Report = Schema.fromJsonString(Schema.Unknown)

const measure = (days: number, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lines = (yield* Effect.forEach(files, (file) => fs.readFileString(file))).flatMap(parse)
    const newest = lines.reduce((most, line) => Math.max(most, line.at), 0)
    const gaps = gapsOf(lines, newest - days * DAY)
    const sorted = Arr.sort(gaps.map((gap) => gap.gapMs), Order.Number)
    const quantile = (q: number) => Option.getOrElse(Arr.get(sorted, Math.floor(q * (sorted.length - 1))), () => 0)
    const sum = (lifetime: number, warm: boolean) => Math.round(gaps.reduce((total, gap) => total + gapCost(gap, lifetime, warm), 0))
    const report = {
      days,
      gaps: gaps.length,
      quantilesMinutes: Object.fromEntries([0.5, 0.75, 0.9, 0.95, 0.99].map((q) => [`p${q * 100}`, Math.round(quantile(q) / 600) / 100])),
      buckets: BUCKETS.map(([name, upper], index) => {
        const lower = Option.getOrElse(Option.map(Arr.get(BUCKETS, index - 1), ([, bound]) => bound), () => 0)
        return { gap: name, requests: gaps.filter((gap) => gap.gapMs >= lower && gap.gapMs < upper).length }
      }),
      costUsd: { "5m": sum(FIVE, false), "5m+keepWarm(upper bound)": sum(FIVE, true), "1h": sum(HOUR, false), "1h+keepWarm(upper bound)": sum(HOUR, true) },
      marginsSeconds: { "5m": marginOf(FIVE) / 1000, "1h": marginOf(HOUR) / 1000 },
    }
    yield* Console.log(yield* Schema.encodeEffect(Report)(report))
  })

const command = Command.make(
  "cache-lifetime-measure",
  {
    days: Flag.Int("days").pipe(Flag.withDescription("How many days back from the newest line"), Flag.withDefault(7)),
    file: Flag.String("file").pipe(Flag.withDescription("A copy of a host's cache ledger (ledger.jsonl)"), Flag.atLeast(1)),
  },
  ({ days, file }) => measure(days, file),
)

if (import.meta.main) BunRuntime.runMain(Command.run(command, { version: "1.0.0" }).pipe(Effect.provide(BunServices.layer)))
